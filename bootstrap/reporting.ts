import { relative } from "node:path";
import { extensionShortName } from "./bootstrap-utils.ts";
import { attemptNumber } from "./review-plan.ts";
import type { NodeAttemptCount } from "./contracts.ts";
import { formatLearnedConstraintsSummary, type LearnedConstraintsSummary } from "./constraints.ts";
import { formatFactoryKnowledgeSummary, type FactoryKnowledgeSummary } from "./knowledge.ts";
import { formatRiskLaneSummary } from "./lanes.ts";
import { formatWriteScopeSummary } from "./write-scope.ts";
import { aggregateRun, executionFromResult, type CauseRef, type ExecutionState, type RunOutcome } from "./outcomes.ts";
import { renderGraph } from "./graph-view.ts";
import type { NonConvergenceSuspicion } from "./non-convergence.ts";
import { projectRunnerFailure } from "../factory/failure-summary.ts";
import { collectArtifactPathTokens, sanitizeOperatorText } from "../factory/viewer/sanitize.ts";
import { nodeIdentity, nodeLabel, type BootstrapManifest, type CommandEvidence, type ReportEntry, type ReportEscalationSummary } from "./session-store.ts";
import type { AgentState, CancelResult, PlanPreview, SteeringProjection } from "./lifecycle.ts";
import type { HandoffView } from "./handoff.ts";
import type { RecoveryReport } from "./recovery.ts";
import type { AutoReportResult } from "./repair-cleanup.ts";
import { delegateAuthLabel, type DelegateEvidence } from "./delegate-evidence.ts";
import { modelFailureLabel } from "./model-failure.ts";
import { skippedLadderRungs, type ReportLadderHistory, type SkippedLadderRung } from "./model-ladder.ts";
import type { CompletionUsageState } from "./usage.ts";

function formatSkippedLadderRungs(skipped: readonly SkippedLadderRung[] | undefined, verbose = false): string {
	if (!skipped?.length) return "";
	return skipped
		.map(item => verbose
			? `rung ${item.rung} (${item.model})${item.cause ? ` — ${modelFailureLabel(item.cause)}` : ""}`
			: `rung ${item.rung} (${item.model}${item.cause ? `: ${item.cause}` : ""})`)
		.join(", ");
}

/** Working agents with no model/tool activity for this long are flagged; nothing is killed automatically. */
export const STALL_MS = 10 * 60_000;

// Tool `details` only feed the UI. Everything the dispatcher model must act on goes in these texts.
const clip = (text: string, max = 240) => (text = text.replace(/\s+/g, " ").trim()).length > max ? `${text.slice(0, max - 1)}…` : text;

/** A report entry's node (and its persona when that is a different name). */
const resultLabel = (result: ReportEntry) => result.node_id
	? nodeLabel({ node_id: result.node_id, persona_name: result.agent_name, ...(result.kind === "command" || result.command_evidence ? { kind: "command" as const } : {}) })
	: result.agent_name;

/** "n1 (failed)", or for evidence "n1 (succeeded; check tests stale)": the nodes, and the evidence, that stopped later work. */
const causeText = (cause: CauseRef) => `${cause.node_id} (${cause.check ? `${cause.state}; check ${cause.check.name} ${cause.check.evidence}` : cause.state})`;
function entryState(entry: ReportEntry): ExecutionState {
	if (entry.status === "blocked" || entry.status === "skipped" || entry.status === "cancelled" || entry.status === "needs_attention") return entry.status;
	return entry.execution_state ?? executionFromResult(entry.status).state;
}
const reportStatus = (entry: ReportEntry) => {
	const state = entryState(entry);
	return state === "succeeded" ? "success" : state === "failed" ? "failure" : state;
};
const commandLabel = (runner: { commandError?: string; stderr?: string } | undefined) =>
	`${runner?.commandError ? ` — Command error: ${clip(runner.commandError)}` : ""}${runner?.stderr ? ` — Stderr: ${clip(runner.stderr)}` : ""}`;
const traceLabel = (entry: { last_response?: string; provider_error?: string }) =>
	`${entry.provider_error ? ` — Provider error: ${clip(entry.provider_error)}` : ""}${entry.last_response ? ` — Last response: ${clip(entry.last_response)}` : ""}`;
const reportReason = (entry: ReportEntry) => "execution_reason" in entry ? entry.execution_reason : undefined;

const isNotExecutedEntry = (entry: ReportEntry): entry is Extract<ReportEntry, { status: "blocked" | "skipped" | "cancelled" }> =>
	entry.status === "blocked" || entry.status === "skipped" || entry.status === "cancelled";

function tally(entries: ReportEntry[]) {
	const counts = aggregateRun(entries.map(entryState));
	const { succeeded: success, partial, failed: failure, needs_attention } = counts.counts;
	const notExecutedEntries = entries.filter(isNotExecutedEntry);
	const notExecutedCounts = { blocked: 0, skipped: 0, cancelled: 0 };
	for (const entry of notExecutedEntries) notExecutedCounts[entry.status as keyof typeof notExecutedCounts]++;
	const names = Object.entries(notExecutedCounts).filter(([, count]) => count).map(([name, count]) => `${count} ${name}`);
	const cancelledAfterCompleted = entries.filter(entry => !isNotExecutedEntry(entry) && entryState(entry) === "cancelled").length;
	return {
		counts: { success, partial, failure }, notExecuted: notExecutedEntries.length, names, cancelledAfterCompleted, outcome: counts.state,
		attention: needs_attention ? `, ${needs_attention} needs attention` : "",
	};
}

/** One line per launched agent with the identifiers needed for status checks and subset cleanup. */
export function formatLaunch(manifest: BootstrapManifest): string {
	return manifest.pane_manifest.map(entry => `- ${entry.instance_id} (${nodeIdentity(entry)})${entry.step ? ` step ${entry.step}` : ""}: ${entry.status}` +
		`${entry.tab_id ? `, tab ${entry.tab_id}` : ""}, ${entry.kind === "command" ? `command ${entry.command}` : `model ${entry.expected_model}`}${entry.error ? ` — error: ${clip(entry.error)}` : ""}`).join("\n");
}

/**
 * Handoff delivery, acceptance and rejection, said apart: queued only means Coms acknowledged a notification. A refused handoff says what to do, because
 * nothing was accepted or run for it and nothing retries it on its own.
 */
function handoffText(direction: "in" | "out", view: HandoffView, showDestination = false, nodeErrored = false): string {
	const id = view.handoff_id ?? "(receipt without an ID)";
	const resent = view.recovery ? `; dispatcher re-sent it ${view.recovery.attempts} time${view.recovery.attempts === 1 ? "" : "s"} (last ${view.recovery.last_transport === "acknowledged" ? "Coms acknowledged" : view.recovery.last_transport === "pane_fallback" ? "pane fallback sent" : view.recovery.last_transport === "in_progress" ? "pane fallback in progress" : view.recovery.last_transport === "skipped" ? "pane fallback skipped" : view.recovery.last_transport === "failed" ? "send failed" : "send not confirmed"})` : "";
	const peer = direction === "in" ? view.source : view.destination;
	const target = direction === "out" && showDestination ? ` -> ${view.destination}` : "";
	if (direction === "out" && view.not_delivered_reason && view.state !== "accepted" && view.state !== "queued") {
		return ` [handoff out${target}${view.handoff_id ? ` ${view.handoff_id}` : ""}: not delivered (${clip(view.not_delivered_reason, 120)})]`;
	}
	const rejection = view.rejections.at(-1);
	switch (view.state) {
		case "accepted": {
			const healthy = view.problems.length === 0 && view.rejections.length === 0 && !view.not_delivered_reason && !nodeErrored;
			return ` [handoff ${direction}${target}${healthy ? "" : ` ${id}`} accepted${view.legacy ? " (previous release's receipt)" : view.delivered_by === "dispatcher" ? " (re-sent by the dispatcher)" : ""}]`;
		}
		case "rejected": return ` [handoff ${direction}${target} ${id} rejected: ${clip(rejection?.reason ?? "no reason recorded", 160)}; nothing ran for this handoff; inspect ${view.source}'s saved result, then bootstrap_cleanup and relaunch with a new request_id (no automatic retry)]`;
		case "queued": return ` [handoff ${direction}${target} ${id} queued: not accepted yet${direction === "in" ? ` (${peer} sent it and ${view.transport === "pane_fallback" ? "pane fallback delivered the wake-up" : "Coms acknowledged the message"}; acceptance is recorded only by this node)` : view.transport === "pane_fallback" ? " (via pane fallback)" : ""}${rejection ? `; last notification refused: ${clip(rejection.reason, 100)}` : ""}${resent}]`;
		case "offered": return ` [handoff ${direction}${target} ${id} offered: not delivered yet${view.transport === "skipped" ? ` (pane fallback skipped: ${clip(view.transport_reason ?? "skipped", 120)})` : view.transport === "failed" ? ` (${clip(view.transport_reason ?? "delivery failed", 120)})` : ""}${resent}]`;
		default: return rejection
			? ` [handoff ${direction}${target}: no offer on record; last notification refused: ${clip(rejection.reason, 100)}]`
			: (direction === "out" && showDestination ? ` [handoff ${direction}${target}: not offered]` : "");
	}
}

const exitSummary = (ev: CommandEvidence) => ev.spawn_error
	? `spawn_error=${clip(ev.spawn_error, 80)}`
	: ev.signal !== null
	? `signal=${ev.signal}`
	: `exit=${ev.exit_code}`;

/** Command evidence whose error texts are safe to print: bounded, and without the result's artifact paths. */
function printableEvidence(ev: CommandEvidence, artifactTokens: readonly string[] = []): CommandEvidence {
	const safe = (text: string) => sanitizeOperatorText(text, 1024, [], artifactTokens);
	return {
		...ev,
		...(ev.spawn_error ? { spawn_error: safe(ev.spawn_error) } : {}),
		...(ev.termination_error ? { termination_error: safe(ev.termination_error) } : {}),
	};
}

function commandEvidenceBadge(saved?: CommandEvidence, cmd?: string, wd?: string, artifactTokens: readonly string[] = []): string {
	const ev = saved && printableEvidence(saved, artifactTokens);
	if (!ev && !cmd) return "";
	if (!ev) return ` [command=${clip(cmd!, 80)}${wd ? `; wd=${clip(wd, 80)}` : ""}]`;
	const extras = [
		`command=${clip(ev.command, 80)}`,
		exitSummary(ev),
		`duration=${ev.duration_ms}ms`,
		`stdout=${ev.stdout_bytes}B`,
		`stderr=${ev.stderr_bytes}B`,
		ev.process_group_id !== undefined ? `pgid=${ev.process_group_id}${ev.process_group_killed ? " killed" : ""}` : "",
		ev.termination_error ? `termination_error=${clip(ev.termination_error, 80)}` : "",
	].filter(Boolean);
	return ` [${extras.join("; ")}]`;
}

function isBypassDelegate(ev: DelegateEvidence): boolean {
	return ev.permission_posture === "bypass" || ev.unbounded_external_effects === true;
}

function formatDelegateCacheHit(usage: DelegateEvidence["usage"]): string | undefined {
	if (usage.input_tokens === null || usage.cached_input_tokens === null) return undefined;
	const total = usage.input_tokens + usage.cached_input_tokens;
	if (total <= 0) return undefined;
	return `${Math.round((usage.cached_input_tokens / total) * 100)}%`;
}

const clipSingleLine = (text: string, max = 120) => clip(text.replace(/[\u0000-\u001f\u007f]+/g, " "), max);

function formatDelegateUsage(usage: DelegateEvidence["usage"]): string {
	const count = (value: number | null) => value === null ? "unavailable" : String(value);
	const model = usage.model === null
		? "unavailable"
		: `${clipSingleLine(usage.model, 120)}${usage.model_source ? ` (${usage.model_source})` : ""}`;
	const cacheHit = formatDelegateCacheHit(usage);
	return [
		`input=${count(usage.input_tokens)}`,
		`cached_input=${count(usage.cached_input_tokens)}`,
		`cache_write=${count(usage.cache_write_tokens)}`,
		`output=${count(usage.output_tokens)}`,
		`model=${model}`,
		...(cacheHit ? [`cache_hit=${cacheHit}`] : []),
	].join(", ");
}

function authBadgeParts(ev: DelegateEvidence): string[] {
	const label = delegateAuthLabel(ev);
	return label === undefined ? [] : [`auth=${label}`];
}

function delegateEvidenceBadge(ev: DelegateEvidence): string {
	const cliVersion = ev.cli_version === null ? "unavailable" : clipSingleLine(ev.cli_version, 80);
	const extras = [
		`delegate=${ev.harness}`,
		`cli_version=${cliVersion}`,
		`posture=${ev.permission_posture}${isBypassDelegate(ev) ? " (unbounded external effects)" : ""}`,
		...authBadgeParts(ev),
		`error_class=${ev.error_class ?? "none"}`,
		...(ev.session_id ? [`session_id=${clipSingleLine(ev.session_id, 80)}`] : []),
		`transcript=${clipSingleLine(ev.transcript_path, 120)} (sha256=${ev.transcript_sha256})`,
		`usage: ${formatDelegateUsage(ev.usage)}`,
	];
	return ` [${extras.join("; ")}]`;
}

function formatDelegateEvidenceLines(ev: DelegateEvidence): string[] {
	const bypassNote = isBypassDelegate(ev) ? " — unbounded external effects" : "";
	const cliVersion = ev.cli_version === null ? "unavailable" : clipSingleLine(ev.cli_version, 80);
	const sessionId = ev.session_id ? `; session_id=${clipSingleLine(ev.session_id, 80)}` : "";
	return [
		`Delegate: harness=${ev.harness}; cli_version=${cliVersion}; posture=${ev.permission_posture}${bypassNote}${authBadgeParts(ev).map(part => `; ${part}`).join("")}${sessionId}; error_class=${ev.error_class ?? "none"}`,
		`Transcript: ${clipSingleLine(ev.transcript_path, 120)} (sha256=${ev.transcript_sha256})`,
		`Usage: ${formatDelegateUsage(ev.usage)}`,
	];
}

function ownershipHolderText(holder: NonNullable<AgentState["ownership_waiting_on"]>[number], uncertain: boolean): string {
	if (holder.human_wait_node_id) {
		const reason = holder.human_wait_node_id === holder.node_id
			? "waiting for a person"
			: `loop waiting for a person at ${holder.human_wait_node_id}`;
		return `${holder.node_id} (${reason})`;
	}
	return uncertain ? `${holder.node_id} (uncertain: ${clip(holder.reason, 80)})` : holder.node_id;
}

/** Per-agent progress for bootstrap_status, ordered as planned. */
export function formatAgentStates(agents: AgentState[], topology?: BootstrapManifest["topology"]): string {
	const isGraph = topology === "graph";
	const byInstance = new Map(agents.map(agent => [agent.instance_id, agent]));
	const unknownWriteScopeKey = (ws: NonNullable<AgentState["write_scope"]>) => `${ws.mode}\0${ws.reason ?? "incomplete evidence"}`;
	const unknownWriteScopeGroups = new Map<string, { nodeIds: string[]; summary: string }>();
	for (const agent of agents) {
		if (agent.write_scope?.status === "unknown") {
			const key = unknownWriteScopeKey(agent.write_scope);
			const existing = unknownWriteScopeGroups.get(key);
			if (existing) existing.nodeIds.push(agent.node_id);
			else unknownWriteScopeGroups.set(key, { nodeIds: [agent.node_id], summary: formatWriteScopeSummary(agent.write_scope) });
		}
	}
	const lines = agents.map(agent => {
		const live = agent.state !== "done" && agent.state !== "closed";
		const seconds = (ms: number) => `${Math.round(ms / 1000)}s`;
		const signs = [
			live && agent.heartbeat_age_ms !== undefined ? `heartbeat ${seconds(agent.heartbeat_age_ms)} ago` : "",
			live && agent.state === "working" && agent.wait_reason !== "human" && agent.activity_age_ms !== undefined ? `last activity ${seconds(agent.activity_age_ms)} ago${agent.activity_age_ms > STALL_MS ? " — possibly stalled" : ""}` : "",
		].filter(Boolean);
		const heartbeat = signs.length ? ` (${signs.join(", ")})` : "";
		const liveness = live && agent.liveness && agent.liveness !== "healthy" ? ` [liveness: ${agent.liveness}]` : "";
		const wait = agent.wait_reason === "human" ? " [waiting for a person]"
			: agent.wait_reason === "upstream_human" ? " [waiting behind a human request]"
			: agent.wait_reason === "dependency" ? " [waiting on dependency progress]" : "";
		const duration = live && agent.task_timeout_ms !== undefined && agent.elapsed_ms !== undefined
			? ` [elapsed ${seconds(agent.elapsed_ms)}/${seconds(agent.task_timeout_ms)}${agent.deadline_exceeded ? " — deadline exceeded" : ""}]`
			: "";
		const cancelling = agent.cancelling
			? ` [cancelling${agent.force_close_allowed ? " — force_close available" : (agent.grace_remaining_ms ?? 0) === 0 ? " — grace elapsed; waiting for the worker to acknowledge" : ` — grace ${agent.grace_remaining_ms}ms remaining`}]`
			: "";
		const outcome = agent.result_status ? ` ${agent.result_status}: ${clip(agent.summary ?? "")}` : "";
		const delivery = agent.delivery === "failed" || agent.delivery === "pending" ? ` [handoff ${agent.delivery}]` : "";
		const selfErrored = Boolean(agent.error || agent.execution === "needs_attention");
		const outErroredFor = (view: HandoffView): boolean => {
			const dest = byInstance.get(view.destination);
			return selfErrored || agent.delivery === "failed" || Boolean(dest && (dest.error || dest.execution === "needs_attention"));
		};
		const handoffsOut = agent.handoffs_out
			? Object.values(agent.handoffs_out).map(view => handoffText("out", view, true, outErroredFor(view))).join("")
			: (agent.handoff_out ? handoffText("out", agent.handoff_out, false, outErroredFor(agent.handoff_out)) : "");
		const inboundViews = agent.handoffs_in
			? Object.values(agent.handoffs_in)
			: (agent.handoff ? [agent.handoff] : []);
		const handoffsIn = agent.handoffs_in
			? Object.values(agent.handoffs_in).map(view => handoffText("in", view, true, selfErrored)).join("")
			: (agent.handoff ? handoffText("in", agent.handoff, false, selfErrored) : "");
		const handoffs = handoffsIn + handoffsOut;
		const edgeEntries = agent.edge_states ? Object.entries(agent.edge_states) : [];
		const allEdgesFired = edgeEntries.every(([, s]) => s === "fired");
		const hasUnsettledOrErroredInbound = selfErrored
			|| agent.execution_causes.length > 0
			|| inboundViews.some(view => view.state !== "accepted" || view.problems.length > 0 || view.rejections.length > 0 || Boolean(view.not_delivered_reason));
		const edgeStates = isGraph && edgeEntries.length && (!allEdgesFired || hasUnsettledOrErroredInbound)
			? ` [edges: ${edgeEntries.map(([src, s]) => `${src}=${s}`).join(", ")}]`
			: "";
		const pendingEdges = edgeEntries.filter(([, s]) => s === "pending").map(([src]) => src);
		const deadEdges = edgeEntries.filter(([, s]) => s === "dead").map(([src]) => src);
		const joinSummary = edgeEntries.length > 1
			? ` [join: ${agent.join_policy ?? "all_success"}${pendingEdges.length ? `; pending: ${pendingEdges.join(", ")}` : ""}${deadEdges.length ? `; dead: ${deadEdges.join(", ")}` : ""}]`
			: "";
		const checks = agent.verification?.length ? ` [checks: ${agent.verification.map(v => `${v.check_id}=${v.result}/${v.applicability}`).join(", ")}]` : "";
		// Execution state is separate from the legacy state word above: it says whether the node ran, was blocked, or needs attention, and why.
		const why = agent.execution_causes.length ? `; caused by ${agent.execution_causes.map(causeText).join(", ")}` : "";
		const exhaustedFailure = agent.finalized && agent.execution === "failed" && agent.result_status === "success";
		const attentionReason = agent.attempt_limit && agent.execution === "needs_attention" && !agent.error;
		const reason = agent.execution === "blocked" || agent.execution === "skipped" || agent.execution === "cancelled" || exhaustedFailure || attentionReason ? ` — ${clip(agent.execution_reason ?? "")}` : "";
		const evidence = agent.evidence?.length ? ` [evidence: ${agent.evidence.map(item => `${item.check} ${item.status}`).join(", ")}]` : "";
		const ownership = agent.ownership_status === "held_uncertain" && agent.ownership_waiting_on?.length
			? ` [ownership: held by ${agent.ownership_waiting_on.map(w => ownershipHolderText(w, w.status === "uncertain")).join(", ")}]`
			: agent.ownership_status === "waiting" && agent.ownership_waiting_on?.length
			? ` [ownership: waiting on ${agent.ownership_waiting_on.map(w => ownershipHolderText(w, false)).join(", ")}]`
			: "";
		const attempt = agent.attempt_limit ? ` [attempt ${attemptNumber(agent.attempt_id)}/${agent.attempt_limit}${agent.parked ? ", parked" : agent.finalized ? ", finalized" : ""}]` : "";
		const unreviewed = agent.unreviewed_attempts?.length
			? ` [unreviewed later result${agent.unreviewed_attempts.length > 1 ? "s" : ""}: ${agent.unreviewed_attempts.map(u => `${u.attempt_id} (${u.state}: ${clip(u.summary, 80)}, ${u.result_path})`).join("; ")}]`
			: "";
		const artifactTokens = collectArtifactPathTokens(agent.artifact_paths?.map(path => ({ path })));
		const cmdBadge = agent.kind === "command" || agent.command_evidence
			? commandEvidenceBadge(agent.command_evidence, agent.command, agent.working_directory, artifactTokens)
			: "";
		const delegateBadge = agent.delegate_evidence ? delegateEvidenceBadge(agent.delegate_evidence) : "";
		const laneBadge = agent.risk_lane ? ` [lane: ${formatRiskLaneSummary(agent.risk_lane)}]` : "";
		const writeScopeBadge = agent.write_scope
			? (agent.write_scope.status === "unknown" && (unknownWriteScopeGroups.get(unknownWriteScopeKey(agent.write_scope))?.nodeIds.length ?? 0) > 1
				? ` [write_scope: unknown; mode=${agent.write_scope.mode}]`
				: ` [write_scope: ${formatWriteScopeSummary(agent.write_scope)}]`)
			: "";
		const steeringBadge = agent.pending_steering || agent.consumed_steering
			? ` [steering: ${agent.pending_steering ?? 0} pending, ${agent.consumed_steering ?? 0} consumed]`
			: "";
		const skippedRungsNote = formatSkippedLadderRungs(skippedLadderRungs(agent.ladder_attempts));
		const ladderBadge = agent.current_model && agent.ladder_total_rungs
			? ` [model: ${agent.current_model} ${agent.ladder_try ?? 1}/${agent.ladder_rung_tries ?? 1} · rung ${agent.ladder_rung ?? 1}/${agent.ladder_total_rungs}${agent.waiting_for_next_agent ? ", waiting for next agent" : ""}${skippedRungsNote ? `; skipped as unavailable: ${skippedRungsNote}` : ""}]`
			: "";
		const checkoutWaitText = (() => {
			if (!agent.checkout_wait_reason || agent.state === "done" || agent.state === "closed") return "";
			const holderIdx = agent.checkout_wait_reason.indexOf("holder: ");
			const detail = holderIdx >= 0 ? agent.checkout_wait_reason.slice(holderIdx).split("; registry:")[0]! : agent.checkout_wait_reason;
			return ` [checkout wait: ${clip(detail, 240)}]`;
		})();
		const runnerFailure = ["failed", "partial", "blocked", "needs_attention"].includes(agent.execution)
			? projectRunnerFailure(agent.command_evidence, agent.delegate_evidence, [], artifactTokens) : undefined;
		return `- ${agent.instance_id} (${nodeIdentity(agent)}): ${agent.state}${heartbeat}${liveness}${wait}${duration}${cancelling}${outcome}${delivery}${handoffs}${edgeStates}${joinSummary}${checks}${agent.error ? ` — ${clip(agent.error)}` : ""}${traceLabel({ ...runnerFailure, ...agent })}${commandLabel(runnerFailure)}${reason} [execution ${agent.execution}${why}]${cmdBadge}${delegateBadge}${ladderBadge}${evidence}${ownership}${attempt}${unreviewed}${agent.last_verdict ? ` [last verdict: ${clip(agent.last_verdict)}]` : ""}${laneBadge}${writeScopeBadge}${checkoutWaitText}${steeringBadge}`;
	});
	const sharedWriteScopeNotes = [...unknownWriteScopeGroups.values()]
		.filter(entry => entry.nodeIds.length > 1)
		.map(entry => `Write scope (${entry.nodeIds.length} nodes: ${entry.nodeIds.join(", ")}): ${entry.summary}`);
	return [...lines, ...sharedWriteScopeNotes].join("\n");
}

function formatFallbackRungs(rungs: NonNullable<ReportEscalationSummary["fallback_model_ladder"]>): string {
	return rungs.map((rung, idx) => `${idx + 1}. ${rung.model}${rung.thinking ? `:${rung.thinking}` : ""} x${rung.tries}`).join(", ");
}

/** Render escalation state separately from Verdict and Run outcome, distinguishing reserved/committed capacity from started attempts. */
export function formatEscalationStatus(escalation?: ReportEscalationSummary): string | undefined {
	if (!escalation) return undefined;
	const capacity = `${escalation.started_attempts} started (capacity: ${escalation.committed_attempts} committed, ${escalation.reserved_attempts} reserved${escalation.released_attempts ? `, ${escalation.released_attempts} released` : ""})`;
	const modelText = escalation.fallback_model_ladder?.length
		? `, ladder [${formatFallbackRungs(escalation.fallback_model_ladder)}]${escalation.fallback_current_model && escalation.fallback_ladder_total_rungs ? `; active ${escalation.fallback_current_model} ${escalation.fallback_ladder_try ?? 1}/${escalation.fallback_ladder_rung_tries ?? 1} · rung ${escalation.fallback_ladder_rung ?? 1}/${escalation.fallback_ladder_total_rungs}` : ""}${escalation.fallback_skipped_rungs?.length ? `; skipped as unavailable: ${formatSkippedLadderRungs(escalation.fallback_skipped_rungs as SkippedLadderRung[])}` : ""}`
		: escalation.fallback_model ? `, model ${escalation.fallback_model}` : "";
	const admittedText = escalation.admitted === undefined ? "" : `; admitted=${escalation.admitted ? "yes" : "no"}`;
	const triggerText = escalation.trigger ? `; trigger=${escalation.trigger}` : "";
	const errorText = escalation.error ? `; error=${clip(escalation.error, 160)}` : "";
	return `Escalation (${escalation.target_node_id} → ${escalation.reviewer_node_id}): phase=${escalation.phase}; fallback=${escalation.fallback_instance_id} (persona ${escalation.fallback_persona}${modelText})${admittedText}; attempts=${capacity}${triggerText}${errorText}`;
}

/** A report-only suspicion with the evidence behind it. It is not a Verdict, route, stop or charge, and it is not the liveness `stalled` status. */
export function formatNonConvergenceSuspicion(suspicion: NonConvergenceSuspicion): string {
	const state = suspicion.state_relation === "identical"
		? `repository state identical to attempt ${suspicion.matches_attempt}`
		: `repository state returned to attempt ${suspicion.matches_attempt}`;
	const checks = suspicion.check_outcomes.map(check => `${check.check_id} ${check.before} → ${check.after}`).join(", ");
	return `Non-convergence suspected (report-only suspicion, not a Verdict; the Run is unchanged): review attempts ${suspicion.from_attempt}→${suspicion.to_attempt}; Blocker area recurs in ${suspicion.blocker_files.join(", ")}; ${state} (digest ${suspicion.state_digest} over the after-snapshots of checks ${suspicion.compared_checks.join(", ")}); no check improved (outcomes: ${checks}).`;
}

function formatAttemptUsage(usage: CompletionUsageState | undefined): string {
	if (!usage) return "";
	if (usage.status === "recorded") {
		const u = usage.usage;
		return `tokens: in=${u.input}, cache_read=${u.cache_read}, cache_write=${u.cache_write}, out=${u.output}`;
	}
	if (usage.status === "unavailable") {
		return `tokens: unavailable (${usage.reason})`;
	}
	return "";
}

function formatLadderHistory(result: ReportEntry): string[] {
	const history: ReportLadderHistory | undefined = result.ladder_history;
	if (!history) return [];
	if (history.version !== 1) return [`Unsupported ladder history version ${history.version}`];
	const lines: string[] = [];
	for (const att of history.attempts) {
		const outcomeText = att.outcome === "unreachable"
			? `unavailable (skipped as unreachable${att.model_failure_cause ? `: ${att.model_failure_cause}` : ""})`
			: att.outcome === "rejected"
				? "rejected"
				: att.outcome === "stopped_for_attention"
					? "stopped_for_attention"
					: att.status ?? att.outcome;
		const personaPrefix = att.fallback_persona ? `fallback ${att.fallback_persona}, ` : "";
		const thinkingText = `thinking ${att.thinking ?? "(default)"}`;
		const reasonText = att.reason ? ` — ${clip(att.reason, 200)}` : "";
		const usageText = formatAttemptUsage(att.usage);
		const usageBadge = usageText ? ` [${usageText}]` : "";
		const nextText = att.next_reason ? ` → ${clip(att.next_reason, 200)}` : "";
		lines.push(`  - Attempt ${att.attempt} (${personaPrefix}${att.model}, ${thinkingText}, rung ${att.rung}/${att.total_rungs}, try ${att.try_in_rung}/${att.rung_tries}): ${outcomeText}${reasonText}${usageBadge}${nextText}`);
	}
	if (history.usage_by_model.length > 0 || history.usage_unavailable_count > 0) {
		lines.push("  Token usage by model:");
		for (const m of history.usage_by_model) {
			lines.push(`    - ${m.model}: input=${m.input}, cache_read=${m.cache_read}, cache_write=${m.cache_write}, output=${m.output} (${m.attempts} attempt${m.attempts === 1 ? "" : "s"})`);
		}
		if (history.usage_unavailable_count > 0) {
			const reasons = Object.entries(history.usage_unavailable_by_reason)
				.map(([r, c]) => `${r}=${c}`)
				.join(", ");
			lines.push(`    - unavailable: ${history.usage_unavailable_count} attempt${history.usage_unavailable_count === 1 ? "" : "s"}${reasons ? ` (${reasons})` : ""}`);
		}
	}
	return lines;
}

function formatReviewHistory(result: ReportEntry): string[] {
	const history = result.review_history;
	if (!history) return [];
	if (history.version !== 1) return [`Unsupported review history version ${history.version}`];
	const counter = (attempt: NonNullable<ReportEntry["review_history"]>["attempts"][number]) =>
		attempt.escalation || attempt.number > history.attempt_limit
			? `fallback ${attempt.number}${attempt.persona_name ? ` (${attempt.persona_name})` : ""}`
			: `${attempt.number}/${history.attempt_limit}`;
	const verdicts = history.attempts.flatMap(attempt => attempt.verdict ? [`${counter(attempt)} ${clip(attempt.verdict)}`] : []);
	const lines: string[] = [];
	for (const attempt of history.attempts) {
		let findingsBadge = "";
		if (attempt.findings !== undefined) {
			const blockers = attempt.findings.filter(f => f.severity === "blocker").length;
			const advisories = attempt.findings.filter(f => f.severity === "advisory").length;
			findingsBadge = ` [findings: ${blockers} blocker${blockers === 1 ? "" : "s"}, ${advisories} ${advisories === 1 ? "advisory" : "advisories"}]`;
		}
		lines.push(`  - Attempt ${counter(attempt)}${attempt.unreviewed ? " (unreviewed)" : ""}: ${attempt.state} — ${clip(attempt.summary)}${findingsBadge}${attempt.risk_lane ? ` [lane: ${formatRiskLaneSummary(attempt.risk_lane)}]` : ""}${attempt.write_scope ? ` [write_scope: ${formatWriteScopeSummary(attempt.write_scope)}]` : ""}`);
		for (const finding of attempt.findings ?? []) {
			const loc = finding.file ? ` (${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""})` : "";
			lines.push(`      - [${finding.severity}] ${clip(finding.summary, 160)}${loc}`);
		}
	}
	if (verdicts.length) lines.push(`  Verdict history: ${verdicts.join(" → ")}`);
	for (const suspicion of history.non_convergence ?? []) lines.push(`  ${formatNonConvergenceSuspicion(suspicion)}`);
	if (history.ended) lines.push(`  Loop ended: ${clip(history.ended)}`);
	return lines;
}

export function formatSteeringProjection(steering?: SteeringProjection): string {
	if (!steering) return "";
	if (!steering.available) return steering.unavailable_reason === "session_dir_removed"
		? "Steering notes unavailable: the session directory was removed or is unavailable; note history cannot be read."
		: `Steering notes unavailable: run evidence could not be read; note history is unavailable. ${steering.error}`;
	const countLine = `Steering notes: ${steering.pending_count} pending, ${steering.consumed_count} consumed, ${steering.cancelled_count} cancelled, ${steering.unconsumed_count} unconsumed.`;
	const nodeCounts = steering.nodes
		.filter(node => node.pending > 0 || node.consumed > 0)
		.map(node => `${node.node_id} (${node.pending} pending, ${node.consumed} consumed)`);
	const visibleNotes = steering.notes.slice(-10);
	const notes = visibleNotes.map(note => {
		const metadata = [note.state, note.attempt_id ? `attempt ${note.attempt_id}` : "", `created ${note.created_at}`,
			note.claimed_at ? `claimed ${note.claimed_at}` : "", note.cancelled_at ? `cancelled ${note.cancelled_at}` : ""].filter(Boolean).join("; ");
		return `- ${note.note_id} (${note.node_id}; ${metadata}): ${note.text}`;
	});
	const omitted = Math.max(0, steering.total_notes - visibleNotes.length);
	if (omitted) notes.push(`- ${omitted} additional note(s) omitted from this bounded view.`);
	return [countLine, ...(nodeCounts.length ? [`Per-node counts: ${nodeCounts.join("; ")}.`] : []), ...notes].join("\n");
}

export function formatNodeAttemptCounts(nodeCounts: NodeAttemptCount[]): string {
	return nodeCounts
		.map(item => `${item.node_id} (${item.attempts} attempt${item.attempts === 1 ? "" : "s"}, ${item.rollbacks} rollback${item.rollbacks === 1 ? "" : "s"})`)
		.join("; ");
}

function extractAuditOutputs(result: ReportEntry): {
	covered?: string[];
	uncovered?: string[];
	weakTests?: string[];
} | undefined {
	if (!("outputs" in result) || !result.outputs || typeof result.outputs !== "object") return undefined;
	const outputs = result.outputs;
	const toItems = (val: unknown): string[] | undefined => Array.isArray(val)
		? val.map(item => typeof item === "string" ? item : JSON.stringify(item))
		: undefined;
	const covered = toItems(outputs.covered_criteria);
	const uncovered = toItems(outputs.uncovered_criteria);
	const weakTests = toItems(outputs.tautological_or_weak_tests);
	if (!covered && !uncovered && !weakTests) return undefined;
	return { covered, uncovered, weakTests };
}

function formatAuditBadge(result: ReportEntry): string {
	const audit = extractAuditOutputs(result);
	if (!audit) return "";
	const parts: string[] = [];
	if (audit.covered) parts.push(`covered=${audit.covered.length}`);
	if (audit.uncovered) {
		parts.push(`uncovered=${audit.uncovered.length}${audit.uncovered.length ? ` (${clip(audit.uncovered.join("; "), 160)})` : ""}`);
	}
	if (audit.weakTests) {
		parts.push(`weak_tests=${audit.weakTests.length}${audit.weakTests.length ? ` (${clip(audit.weakTests.join("; "), 160)})` : ""}`);
	}
	return parts.length ? ` [audit: ${parts.join("; ")}]` : "";
}

/** True when every report entry matches a distinct corresponding agent state (skipping generated summary text for not-executed entries). */
export function reportResultsMatchAgents(results: ReportEntry[], agents: AgentState[]): boolean {
	if (results.length !== agents.length) return false;
	const byNode = new Map(agents.map(agent => [agent.node_id, agent]));
	const seen = new Set<string>();
	const norm = (value?: string) => (value ?? "").replace(/\s+/g, " ").trim();
	return results.every(result => {
		if (!result.node_id || seen.has(result.node_id)) return false;
		seen.add(result.node_id);
		const agent = byNode.get(result.node_id);
		if (!agent) return false;
		if (agent.execution !== entryState(result)) return false;
		if (isNotExecutedEntry(result)) return true;
		return norm(agent.summary) === norm(result.summary);
	});
}

/** Compact report digest so the dispatcher need not re-read report.json to answer the user. */
export function formatReportDigest(results: ReportEntry[], options: { runOutcome?: string; escalation?: ReportEscalationSummary; nodeCounts?: NodeAttemptCount[]; nodeCountsError?: string; learnedConstraints?: LearnedConstraintsSummary; factoryKnowledge?: FactoryKnowledgeSummary; steering?: SteeringProjection; omitResults?: boolean } = {}): string {
	const { counts, notExecuted, names, cancelledAfterCompleted, outcome, attention } = tally(results);
	const escalation = options.escalation ?? results.find(result => result.review_history?.escalation)?.review_history?.escalation;
	const escalationLine = formatEscalationStatus(escalation);
	const includeEscalationLine = Boolean(escalationLine && (!options.runOutcome || !options.runOutcome.includes(escalationLine)));
	return [`${counts.success} success, ${counts.partial} partial, ${counts.failure} failure${attention}.${notExecuted ? ` Not executed: ${names.join(", ")}.` : ""}${cancelledAfterCompleted ? ` Cancelled after completing: ${cancelledAfterCompleted}.` : ""}`,
		// A caller holding the run's own outcome supplies it: the tally of these entries cannot see nodes that have no entry.
		...(options.omitResults ? [] : [options.runOutcome ?? `Run outcome: ${outcome}.`]),
		...(includeEscalationLine && !options.omitResults ? [escalationLine!] : []),
		...(options.learnedConstraints ? [`Learned constraints: ${formatLearnedConstraintsSummary(options.learnedConstraints)}`] : []),
		...(options.factoryKnowledge ? [`Factory knowledge: ${formatFactoryKnowledgeSummary(options.factoryKnowledge)}`] : []),
		...(options.steering ? [formatSteeringProjection(options.steering)] : []),
		...results.flatMap(result => {
			const undelivered = result.undelivered_edges?.length ? ` [undelivered: ${result.undelivered_edges.map(edge => `${edge.destination} — ${clip(edge.reason, 120)}`).join("; ")}]` : "";
			const next = "next_steps" in result && result.next_steps?.length ? ` (next: ${clip(result.next_steps.join("; "), 160)})` : "";
			const auditBadge = formatAuditBadge(result);
			if (options.omitResults) {
				const extras = `${undelivered}${next}${auditBadge}`;
				return extras ? [`- ${resultLabel(result)}:${extras}`] : [];
			}
			const reason = reportReason(result);
			const causes = result.causes?.length ? ` (caused by ${result.causes.map(cause => `${cause.node_id} ${cause.state}`).join(", ")})` : "";
			const artifactTokens = collectArtifactPathTokens("artifacts" in result ? result.artifacts : undefined);
			const cmdBadge = result.command_evidence ? commandEvidenceBadge(result.command_evidence, undefined, undefined, artifactTokens) : "";
			const delegateBadge = result.delegate_evidence ? delegateEvidenceBadge(result.delegate_evidence) : "";
			const laneBadge = result.risk_lane ? ` [lane: ${formatRiskLaneSummary(result.risk_lane)}]` : "";
			const writeScopeBadge = result.write_scope ? ` [write_scope: ${formatWriteScopeSummary(result.write_scope)}]` : "";
			const skippedLadderNote = formatSkippedLadderRungs(result.skipped_ladder_rungs, true);
			const skippedLadderBadge = skippedLadderNote ? ` [skipped as unavailable: ${skippedLadderNote}]` : "";
			const runner = result.status !== "success" ? projectRunnerFailure(result.command_evidence, result.delegate_evidence,
				[], artifactTokens) : undefined;
			return [`- ${resultLabel(result)}: ${reportStatus(result)} — ${clip(result.summary)}${traceLabel({ ...runner, ...result })}${commandLabel(runner)}${reason ? ` — ${clip(reason)}` : ""}${causes}${cmdBadge}${delegateBadge}${skippedLadderBadge}${undelivered}${next}${laneBadge}${writeScopeBadge}${auditBadge}`];
		}),
		...results.filter(result => result.review_history).flatMap(result => [
			`Attempts for ${resultLabel(result)}:`, ...formatReviewHistory(result),
		]),
		...results.filter(result => result.ladder_history).flatMap(result => [
			`Ladder attempts for ${resultLabel(result)}:`, ...formatLadderHistory(result),
		]),
		...(options.nodeCounts?.length ? [`Node counts (upstream-index.json, report-only): ${formatNodeAttemptCounts(options.nodeCounts)}`] : []),
		...(options.nodeCountsError ? [`Node counts unavailable: ${options.nodeCountsError}`] : []),
	].join("\n");
}

export function buildMarkdownReport(results: ReportEntry[], nodeCounts?: NodeAttemptCount[], nodeCountsError?: string, learnedConstraints?: LearnedConstraintsSummary, steering?: SteeringProjection, factoryKnowledge?: FactoryKnowledgeSummary): string {
	const lines = ["# Bootstrap Results", ""];
	const escalationLine = formatEscalationStatus(results.find(result => result.review_history?.escalation)?.review_history?.escalation);
	if (escalationLine) {
		lines.push(escalationLine, "");
	}
	if (learnedConstraints) {
		lines.push(`Learned constraints: ${formatLearnedConstraintsSummary(learnedConstraints)}`, "");
	}
	if (factoryKnowledge) {
		lines.push(`Factory knowledge: ${formatFactoryKnowledgeSummary(factoryKnowledge)}`, "");
	}
	if (steering) lines.push("## Steering notes", "", formatSteeringProjection(steering), "");
	const { counts, notExecuted, cancelledAfterCompleted, outcome, attention } = tally(results);
	let warnings = 0;
	for (const result of results) {
		if (isNotExecutedEntry(result)) {
			lines.push(`### ${result.status === "cancelled" ? "🛑" : result.status === "skipped" ? "⏭️" : "⛔"} ${resultLabel(result)}`, `Status: ${result.status} (not executed)`, `Summary: ${result.summary}`);
			if (result.risk_lane) lines.push(`Risk lane: ${formatRiskLaneSummary(result.risk_lane)}`);
			if (result.write_scope) lines.push(`Write scope: ${formatWriteScopeSummary(result.write_scope)}`);
			if (result.command_evidence) {
				const ev = printableEvidence(result.command_evidence);
				lines.push(`Command: ${ev.command}${ev.args.length ? ` ${JSON.stringify(ev.args)}` : ""}`, `Working directory: ${ev.working_directory}`, `Exit result: ${exitSummary(ev)} (duration=${ev.duration_ms}ms, stdout=${ev.stdout_bytes}B, stderr=${ev.stderr_bytes}B${ev.process_group_killed ? `, pgid=${ev.process_group_id} killed` : ""}${ev.termination_error ? `, termination_error=${ev.termination_error}` : ""})`);
			}
			if (result.delegate_evidence) lines.push(...formatDelegateEvidenceLines(result.delegate_evidence));
			const skippedLadderNote = formatSkippedLadderRungs(result.skipped_ladder_rungs, true);
			if (skippedLadderNote) lines.push(`Skipped rungs (model unavailable): ${skippedLadderNote}`);
			if (result.causes.length) lines.push("Caused by:", ...result.causes.map(cause => `  - ${causeText(cause)}: ${cause.reason}`));
			if (result.ladder_history) lines.push("Ladder attempts:", ...formatLadderHistory(result));
			lines.push(...formatReviewHistory(result), "");
			continue;
		}
		const status = reportStatus(result);
		const icon = status === "success" ? "✅" : status === "partial" || status === "needs_attention" ? "⚠️" : "❌";
		lines.push(`### ${icon} ${resultLabel(result)}`, `Status: ${status}`, `Summary: ${result.summary}`);
		if (result.status === "needs_attention") {
			if (result.write_scope) lines.push(`Write scope: ${formatWriteScopeSummary(result.write_scope)}`);
			const skippedLadderNote = formatSkippedLadderRungs(result.skipped_ladder_rungs, true);
			if (skippedLadderNote) lines.push(`Skipped rungs (model unavailable): ${skippedLadderNote}`);
			if (result.causes.length) lines.push("Caused by:", ...result.causes.map(cause => `  - ${causeText(cause)}: ${cause.reason}`));
			if (result.ladder_history) lines.push("Ladder attempts:", ...formatLadderHistory(result));
			lines.push(...formatReviewHistory(result), "");
			continue;
		}
		if (result.risk_lane) lines.push(`Risk lane: ${formatRiskLaneSummary(result.risk_lane)}`);
		if (result.write_scope) lines.push(`Write scope: ${formatWriteScopeSummary(result.write_scope)}`);
		if (result.command_evidence) {
			const ev = printableEvidence(result.command_evidence, collectArtifactPathTokens("artifacts" in result ? result.artifacts : undefined));
			lines.push(`Command: ${ev.command}${ev.args.length ? ` ${JSON.stringify(ev.args)}` : ""}`, `Working directory: ${ev.working_directory}`, `Exit result: ${exitSummary(ev)} (duration=${ev.duration_ms}ms, stdout=${ev.stdout_bytes}B, stderr=${ev.stderr_bytes}B${ev.process_group_killed ? `, pgid=${ev.process_group_id} killed` : ""}${ev.termination_error ? `, termination_error=${ev.termination_error}` : ""})`);
		}
		if (result.delegate_evidence) lines.push(...formatDelegateEvidenceLines(result.delegate_evidence));
		const reason = reportReason(result);
		if (reason) lines.push(`Execution reason: ${reason}`);
		const skippedLadderNote = formatSkippedLadderRungs(result.skipped_ladder_rungs, true);
		if (skippedLadderNote) lines.push(`Skipped rungs (model unavailable): ${skippedLadderNote}`);
		if (result.causes?.length) lines.push("Caused by:", ...result.causes.map(cause => `  - ${causeText(cause)}: ${cause.reason}`));
		if (result.metrics) lines.push(`Metrics: ${Object.entries(result.metrics).map(([key, value]) => `${key}=${value}`).join(", ")}`);
		if (result.detail) lines.push(`Detail: ${result.detail}`);
		const runner = result.status !== "success" ? projectRunnerFailure(result.command_evidence, result.delegate_evidence,
			[], collectArtifactPathTokens("artifacts" in result ? result.artifacts : undefined)) : undefined;
		const trace = { ...runner, ...result };
		if (runner?.commandError) lines.push(`Command error: ${runner.commandError}`);
		// The Detail line above usually carries stderr already.
		if (runner?.stderr && !result.detail?.includes(result.command_evidence!.stderr_excerpt!)) lines.push(`Stderr: ${runner.stderr}`);
		if (trace.provider_error) lines.push(`Provider error: ${trace.provider_error}`);
		if (trace.last_response) lines.push(`Last response: ${trace.last_response}`);
		if (result.outputs && Object.keys(result.outputs).length) lines.push(`Outputs: ${JSON.stringify(result.outputs)}`);
		const audit = extractAuditOutputs(result);
		if (audit) {
			lines.push("Acceptance audit:");
			if (audit.covered) lines.push(`  - Covered criteria (${audit.covered.length}): ${audit.covered.join("; ") || "none"}`);
			if (audit.uncovered) lines.push(`  - Uncovered criteria (${audit.uncovered.length}): ${audit.uncovered.join("; ") || "none"}`);
			if (audit.weakTests) lines.push(`  - Tautological or weak tests (${audit.weakTests.length}): ${audit.weakTests.join("; ") || "none"}`);
		}
		if (result.verification?.length) {
			lines.push("Verification:");
			for (const check of result.verification) lines.push(`  - ${check.check_id}: ${check.result} (${check.applicability}, attempt ${check.attempt_id})${check.reason ? ` — ${check.reason}` : ""}`);
		}
		if (result.artifacts?.length) {
			lines.push("Artifacts:");
			for (const artifact of result.artifacts) {
				const prov = artifact.producer_node_id ? ` [producer ${artifact.producer_node_id}@${artifact.producer_attempt_id ?? "?"}${artifact.sha256 ? `, sha256=${artifact.sha256.slice(0, 12)}…` : ""}]` : "";
				lines.push(`  - [${artifact.type}]${artifact.path ? ` ${artifact.path}` : ""}${artifact.action ? ` (${artifact.action})` : ""}${prov} — ${artifact.description ?? ""}`);
			}
		}
		if (result.warnings?.length) {
			warnings += result.warnings.length;
			lines.push("Warnings:", ...result.warnings.map(warning => `  - ${warning}`));
		}
		if (result.next_steps?.length) lines.push("Next steps:", ...result.next_steps.map(step => `  - ${step}`));
		if (result.undelivered_edges?.length) {
			lines.push("Undelivered edges:", ...result.undelivered_edges.map(edge => `  - to ${edge.destination}: ${edge.reason}`));
		}
		if (result.ladder_history) lines.push("Ladder attempts:", ...formatLadderHistory(result));
		lines.push(...formatReviewHistory(result), "");
	}
	if (nodeCounts?.length) {
		lines.push("## Node attempt and rollback counts", "", ...nodeCounts.map(item => `- ${item.node_id}: ${item.attempts} attempt${item.attempts === 1 ? "" : "s"}, ${item.rollbacks} rollback${item.rollbacks === 1 ? "" : "s"}`), "");
	}
	if (nodeCountsError) lines.push(`Node counts unavailable: ${nodeCountsError}`, "");
	lines.push("---", `Overall: ${counts.success} success, ${counts.partial} partial, ${counts.failure} failure${attention}${notExecuted ? `, ${notExecuted} not executed` : ""}${cancelledAfterCompleted ? `, ${cancelledAfterCompleted} cancelled after completing` : ""} | ${warnings} warnings | run outcome: ${outcome}`);
	return lines.join("\n") + "\n";
}

/** The run's aggregate outcome and any nodes that never executed (they have no results), for bootstrap_status. */
export function formatRunOutcome(outcome: RunOutcome, agents: AgentState[], escalation?: ReportEscalationSummary): string {
	const counts = (Object.entries(outcome.counts) as Array<[ExecutionState, number]>).filter(([, count]) => count > 0).map(([state, count]) => `${count} ${state}`);
	const notExecuted = agents.filter(agent => !agent.result_status && (agent.execution === "blocked" || agent.execution === "skipped" || agent.execution === "cancelled"));
	const cancelledAfter = agents.filter(agent => Boolean(agent.result_status) && agent.execution === "cancelled");
	const escLine = formatEscalationStatus(escalation);
	return `Run outcome: ${outcome.state}${counts.length ? ` (${counts.join(", ")})` : ""}.` +
		(notExecuted.length ? ` Did not execute: ${notExecuted.map(agent => `${agent.node_id} (${agent.execution})`).join(", ")}. They have no results; the report lists them from their records.` : "") +
		(cancelledAfter.length ? ` Cancelled after completing: ${cancelledAfter.map(agent => agent.node_id).join(", ")}.` : "") +
		(escLine ? `\n${escLine}` : "");
}

function formatExtensionNames(extensions: string[], projectCwd: string): string {
	const counts = new Map<string, number>();
	for (const ext of extensions) {
		const name = extensionShortName(ext);
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return extensions.map(ext => {
		const name = extensionShortName(ext);
		if ((counts.get(name) ?? 0) <= 1) return name;
		return relative(projectCwd, ext) || ext;
	}).join(", ");
}

/** Dry-run preview: everything that would be launched, so mistakes surface before tabs exist. */
export function formatPlan(plan: PlanPreview, width = 100): string {
	const collabNote = plan.collaboration_mode === "legacy"
		? "legacy (retains existing peer messaging; migrate to persona/node_id for independent mode or set collaboration_mode explicitly)"
		: plan.collaboration_mode;
	const deadlines = [
		plan.task_timeout_ms !== undefined ? `task timeout ${plan.task_timeout_ms}ms` : "",
		plan.dependency_wait_timeout_ms !== undefined ? `dependency wait ${plan.dependency_wait_timeout_ms}ms` : "",
		plan.liveness_timeout_ms !== undefined ? `liveness ${plan.liveness_timeout_ms}ms` : "",
		plan.cancel_grace_ms !== undefined ? `cancel grace ${plan.cancel_grace_ms}ms` : "",
	].filter(Boolean);
	const nodeIdByInstance = new Map(plan.agents.map(agent => [agent.instance_id, agent.node_id]));
	const loopLimits = new Map(plan.agents.flatMap(({ decision }) => decision
		? decision.loop_body.map(id => [id, decision.max_revisions + 1] as const)
		: []));
	const fallbackDecision = plan.agents.find(agent => agent.decision?.fallback)?.decision?.fallback;
	const fallbackSummary = fallbackDecision
		? `fallback ${fallbackDecision.persona}${fallbackDecision.model_ladder?.length ? ` (${fallbackDecision.model_ladder.map(r => `${r.model}${r.thinking ? `:${r.thinking}` : ""} x${r.tries}`).join(", ")})` : fallbackDecision.model ? ` (${fallbackDecision.model}${fallbackDecision.thinking ? `:${fallbackDecision.thinking}` : ""})` : ""}`
		: undefined;
	const graph = renderGraph({
		mode: "plan",
		topology: plan.topology,
		...(fallbackSummary ? { fallbackSummary } : {}),
		nodes: plan.agents.map(agent => {
			const inbound = (agent as { inbound_edges?: string[] }).inbound_edges;
			const maxAttempts = loopLimits.get(agent.node_id);
			return {
				id: agent.node_id,
				inboundEdges: inbound
					? inbound.map(src => nodeIdByInstance.get(src) ?? src)
					: agent.predecessor
						? [nodeIdByInstance.get(agent.predecessor) ?? agent.predecessor]
						: [],
				...(maxAttempts !== undefined ? { loop: { attempt: 1, maxAttempts } } : {}),
			};
		}),
	}, width);
	const inboundNodesById = new Map<string, string[]>();
	for (const agent of plan.agents) {
		const inbound = (agent as { inbound_edges?: string[] }).inbound_edges;
		const parents = inbound
			? inbound.map(src => nodeIdByInstance.get(src) ?? src)
			: agent.predecessor
				? [nodeIdByInstance.get(agent.predecessor) ?? agent.predecessor]
				: [];
		inboundNodesById.set(agent.node_id, parents);
	}
	const ancestorsByNode = new Map<string, Set<string>>();
	const ancestorsOf = (id: string): Set<string> => {
		const cached = ancestorsByNode.get(id);
		if (cached) return cached;
		const visited = new Set<string>();
		const queue = [...(inboundNodesById.get(id) ?? [])];
		while (queue.length > 0) {
			const cur = queue.shift()!;
			if (visited.has(cur)) continue;
			visited.add(cur);
			queue.push(...(inboundNodesById.get(cur) ?? []));
		}
		ancestorsByNode.set(id, visited);
		return visited;
	};
	const loopLabelByNode = new Map<string, string>();
	for (const agent of plan.agents) {
		if (!agent.decision) continue;
		const label = `${agent.decision.on_reject} → ${agent.node_id}`;
		for (const id of agent.decision.loop_body) loopLabelByNode.set(id, label);
	}
	const formatConflict = (c: typeof plan.ownership_conflicts[number]) => {
		const nodeLoop = loopLabelByNode.get(c.node_id);
		const waitLoop = loopLabelByNode.get(c.waits_for_node_id);
		const base = `${c.node_id} waits for ${c.waits_for_node_id} (${c.overlapping_paths.join(", ")})`;
		if (ancestorsOf(c.node_id).has(c.waits_for_node_id) || ancestorsOf(c.waits_for_node_id).has(c.node_id)) return base;
		if (nodeLoop && waitLoop && nodeLoop !== waitLoop) return `whole loop (${nodeLoop}) serializes with whole loop (${waitLoop}): ${base}`;
		if (nodeLoop && nodeLoop !== waitLoop) return `whole loop (${nodeLoop}) serializes with ${c.waits_for_node_id}: ${base}`;
		if (waitLoop && nodeLoop !== waitLoop) return `whole loop (${waitLoop}) serializes with ${c.node_id}: ${base}`;
		return base;
	};
	const header = [
		`${plan.topology} in ${plan.project_cwd} (workspace: ${plan.workspace_strategy}; readiness timeout ${plan.ready_timeout_ms}ms${deadlines.length ? `; ${deadlines.join("; ")}` : ""})`,
		`  collaboration: ${collabNote}; failure_policy: ${plan.failure_policy}`,
		...(plan.goal ? [`  goal: ${clip(plan.goal, 200)}`] : []),
		...(plan.acceptance_criteria?.length ? [`  acceptance_criteria: ${clip(plan.acceptance_criteria.join("; "), 200)}`] : []),
		...(plan.constraints?.length ? [`  constraints: ${clip(plan.constraints.join("; "), 200)}`] : []),
		...(plan.learned_constraints ? [`  learned_constraints: ${formatLearnedConstraintsSummary(plan.learned_constraints)}`] : []),
		...(plan.factory_knowledge ? [`  factory_knowledge: ${formatFactoryKnowledgeSummary(plan.factory_knowledge)}`] : []),
		...(plan.ownership_conflicts.length ? [`  ownership_conflicts: ${plan.ownership_conflicts.map(formatConflict).join("; ")}`] : []),
		...(plan.cleanup ? [`  cleanup: ${plan.cleanup}${plan.cleanup === "on_success" ? ` (settle window ${plan.cleanup_settle_ms}ms)` : ""}`] : []),
		...(plan.max_total_attempts !== undefined ? [`  max_total_attempts: ${plan.max_total_attempts} (${plan.max_total_attempts_source})`] : []),
		...(plan.worst_case_attempts !== undefined ? [`  worst_case_attempts: ${plan.worst_case_attempts}`] : []),
		...(plan.lanes && (plan.lanes.contained.length || plan.lanes.closed.length) ? [`  risk_lanes: contained=[${plan.lanes.contained.join(", ") || "none"}], closed=[${plan.lanes.closed.join(", ") || "none"}], unmatched=wide`] : []),
		...(plan.write_scope_mode ? [`  write_scope: ${plan.write_scope_mode} (${plan.write_scope_mode_source})`] : []),
		...(plan.common_extensions ? [`  common_extensions: ${formatExtensionNames(plan.common_extensions, plan.project_cwd)}`] : []),
		...(plan.warnings?.length ? plan.warnings.map(warning => `  warning: ${warning}`) : []),
		...graph.split("\n"),
	];
	return [...header,
		...plan.agents.map(agent => (agent.kind === "command"
			? `- ${agent.instance_id}${agent.step ? ` (step ${agent.step})` : ""}: node ${agent.node_id}, command ${JSON.stringify(agent.command)}${agent.args?.length ? ` args ${JSON.stringify(agent.args)}` : ""}` +
				`\n  working_directory ${agent.working_directory}`
			: `- ${agent.instance_id}${agent.step ? ` (step ${agent.step})` : ""}: ${agent.node_id.toLowerCase() === (agent.persona_name ?? agent.node_id).toLowerCase() ? "" : `node ${agent.node_id}, `}persona ${agent.persona_name}${agent.persona_source ? ` [${agent.persona_source}]` : ""}` +
				`\n  model ${agent.model}; thinking ${agent.thinking ?? "(default)"}; tools ${(agent.tools ?? []).join(", ") || "(unrestricted)"}${agent.extensions?.length ? `; extensions ${formatExtensionNames(agent.extensions, plan.project_cwd)}` : ""}` +
				`; allowed skills: ${agent.allowed_skills === undefined ? "all" : agent.allowed_skills.join(", ") || "none"}` +
				`${agent.inherit_extensions || agent.inherit_mcp || agent.inherit_skills ? `; inherit: ${[agent.inherit_extensions ? "extensions" : "", agent.inherit_mcp ? "mcp" : "", agent.inherit_skills ? "skills" : ""].filter(Boolean).join(", ")}` : ""}` +
				`${agent.context_files === false ? "; context_files: disabled" : ""}` +
				`${agent.model_ladder?.length ? `\n  model_ladder (${agent.max_attempts ?? agent.model_ladder.reduce((sum, rung) => sum + rung.tries, 0)} tries max):\n${agent.model_ladder.map((rung, idx) => `    ${idx + 1}. ${rung.model} (thinking ${rung.thinking ?? "(default)"}) x${rung.tries}`).join("\n")}` : ""}`) +
			`${agent.role ? `\n  role: ${clip(agent.role, 160)}` : ""}` +
			`${agent.ownership?.length ? `\n  ownership: ${clip(agent.ownership.join(", "), 160)}` : ""}` +
			`${agent.read_paths?.length ? `\n  read_paths: ${clip(agent.read_paths.join(", "), 160)}` : ""}` +
			`${agent.write_paths?.length ? `\n  write_paths: ${clip(agent.write_paths.join(", "), 160)}` : ""}` +
			`${agent.ownership_wait_for.length ? `\n  ownership_wait_for: ${agent.ownership_wait_for.join(", ")}` : ""}` +
			`${agent.output_contract ? `\n  output_contract: ${clip(JSON.stringify(agent.output_contract), 160)}` : ""}` +
			`${agent.decision ? `\n  decision: ${agent.decision.field} approves on ${JSON.stringify(agent.decision.approve)}, rejects on ${JSON.stringify(agent.decision.reject)}${agent.decision.reject_exit_codes ? ` (reject_exit_codes: ${agent.decision.reject_exit_codes.join(", ")})` : ""}${agent.decision.structured_review ? "; structured_review: true" : ""}\n  on_reject: ${agent.decision.on_reject}; loop body: ${agent.decision.loop_body.join(", ")}\n  max_revisions: ${agent.decision.max_revisions} (${agent.decision.max_revisions_source}); on_exhausted: ${agent.decision.on_exhausted}${agent.decision.fallback ? `\n  fallback: persona ${agent.decision.fallback.persona}${agent.decision.fallback.model_ladder?.length ? ` (model_ladder: ${agent.decision.fallback.model_ladder.map((r, idx) => `${idx + 1}. ${r.model} (thinking ${r.thinking ?? "(default)"}) x${r.tries}`).join(", ")})` : agent.decision.fallback.model ? ` (model ${agent.decision.fallback.model}${agent.decision.fallback.thinking ? `; thinking ${agent.decision.fallback.thinking}` : ""})` : ""}` : ""}` : ""}` +
			`${agent.required_checks?.length ? `\n  required_checks: ${agent.required_checks.join(", ")}` : ""}` +
			`${agent.dependency_policy ? `\n  dependency: ${agent.dependency_policy}` : ""}` +
			`${agent.join_policy ? `\n  join_policy: ${agent.join_policy}` : ""}` +
			`${agent.task_timeout_ms !== undefined || agent.dependency_wait_timeout_ms !== undefined ? `\n  deadlines: ${[agent.task_timeout_ms !== undefined ? `task timeout ${agent.task_timeout_ms}ms` : "", agent.dependency_wait_timeout_ms !== undefined ? `dependency wait ${agent.dependency_wait_timeout_ms}ms` : ""].filter(Boolean).join("; ")}` : ""}` +
			`\n  task: ${clip(agent.sub_task, 160)}`)].join("\n");
}

/** Human- and model-facing summary of a cancellation request, including preserved work, running limits, and downstream blockers. */
export function formatCancelResult(result: CancelResult): string {
	const lines = [`Cancellation (${result.scope}) for run ${result.task_id}: ${result.reason}.`];
	if (result.cancelled.length) lines.push(`Cancelled: ${result.cancelled.join(", ")}.`);
	if (result.cancelling.length) {
		lines.push(`Cancelling (in-flight work): ${result.cancelling.map(c => `${c.node_id} (${c.force_close_allowed ? "grace elapsed; force_close=true available" : c.grace_remaining_ms === 0 ? "grace elapsed; waiting for the worker to acknowledge" : `grace ${c.grace_remaining_ms}ms remaining`})`).join(", ")}.`);
	}
	if (result.already_completed.length) lines.push(`Already completed (preserved): ${result.already_completed.join(", ")}.`);
	if (result.already_settled.length) lines.push(`Already settled: ${result.already_settled.join(", ")}.`);
	if (result.force_closed.length) lines.push(`Force-closed owned resources: ${result.force_closed.join(", ")}.`);
	if (result.blocked_dependents.length) {
		lines.push(`Will not run (downstream blockers): ${result.blocked_dependents.map(d => `${d.node_id} (blocked by ${d.blocked_by})`).join(", ")}.`);
	}
	if (result.record_errors?.length) lines.push(`Record errors: ${result.record_errors.join("; ")}.`);
	if (result.cleanup_errors.length) lines.push(`Force-close errors: ${result.cleanup_errors.join("; ")}.`);
	if (result.cleanup_notes.length) lines.push(`Notes: ${result.cleanup_notes.join("; ")}.`);
	lines.push(`Limits: ${result.limitations}`);
	return lines.join("\n");
}

/** One line per recorded run, newest first. */
export function formatRunList(runs: BootstrapManifest[]): string {
	return runs.map(run => `- ${run.task_id} [${run.status}/${run.phase}] ${run.topology}, ${run.pane_manifest.length} agent(s), updated ${run.updated_at}`).join("\n");
}

/** The recovery report as text for the dispatcher model: what the records show, what was done (if anything), and what to do next. */
export function formatRecovery(report: RecoveryReport): string {
	const lines = [`Recovery ${report.action} for run ${report.task_id}${report.closed ? ` — closed: ${report.closed}` : ""}.`];
	if (!report.assessments.length) lines.push("No chain handoff matches (a team has none, and the first step has no inbound handoff).");
	for (const problem of report.record_errors ?? []) lines.push(`Record error: ${clip(problem, 300)}`);
	for (const item of report.assessments) {
		lines.push(`- ${item.source.node_id} → ${item.destination.node_id}${item.handoff_id ? ` (${item.handoff_id})` : ""}: ${item.stage} [${item.verdict}] — ${clip(item.reason, 300)}`);
		for (const evidence of item.evidence) lines.push(`    evidence: ${clip(evidence, 240)}`);
		for (const problem of item.problems) lines.push(`    problem: ${clip(problem, 240)}`);
	}
	if (report.delivery) {
		const deliveryText = report.delivery.transport === "acknowledged" ? "Coms acknowledged the message (that is delivery, not acceptance)"
			: report.delivery.transport === "pane_fallback" ? "pane fallback sent the wake-up (that is delivery, not acceptance)"
			: report.delivery.transport === "skipped" ? `Coms failed and pane fallback was skipped (${clip(report.delivery.error ?? "no reason recorded", 200)})`
			: report.delivery.fallback_attempted
				? `Coms and pane fallback could not deliver it (${clip(report.delivery.error ?? "unknown error", 200)})`
				: `Coms could not send it (${clip(report.delivery.error ?? "unknown error", 200)}); this error did not allow pane fallback`;
		lines.push(`Re-sent handoff ${report.delivery.handoff_id} (attempt ${report.delivery.attempt}): ${deliveryText}${report.delivery.offer === "recorded_by_dispatcher" ? "; the source had exited before recording its offer, so the dispatcher recorded the same offer from the saved result" : ""}.`);
	}
	if (report.refused) lines.push(`Not retried: ${clip(report.refused, 400)}`);
	for (const step of report.next_steps) lines.push(`Next: ${step}`);
	return lines.join("\n");
}

export function formatAutomaticCleanup(
	manifest: BootstrapManifest,
	autoReport?: AutoReportResult,
): string | undefined {
	if (manifest.cleanup_trigger !== "auto") return;
	if (manifest.cleanup_errors?.length) {
		return `Cleanup incomplete. Retry with bootstrap_cleanup:\n${manifest.cleanup_errors.map(error => `- ${error}`).join("\n")}`;
	}
	if (manifest.status === "cleaned") {
		if (autoReport && !autoReport.report_error && autoReport.report_json) {
			if (autoReport.already_existed) {
				if (autoReport.existing_report_fresh === true) {
					return "Run succeeded and was cleaned up automatically; existing report preserved. No bootstrap_report call needed.";
				}
				const refreshCall = autoReport.existing_report_md === true
					? "Call bootstrap_report without results and with write_markdown: true to refresh it."
					: "Call bootstrap_report without results to refresh it.";
				return `Run succeeded and was cleaned up automatically; existing report preserved, but freshness could not be confirmed or it differs from current results. ${refreshCall}`;
			}
			return "Run succeeded and was cleaned up automatically; report saved automatically. No bootstrap_report call needed.";
		}
		return "Run succeeded and was cleaned up automatically. Use bootstrap_report to read the retained results.";
	}
}
