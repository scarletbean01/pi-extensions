/**
 * Factory settlement observations: four separate facts about a run (cancellation intent, resource closure, execution
 * settlement, capacity release), never inferred from one another. Pure over durable run status, so inspection stays read-only.
 */
import type { RunState } from "./outcomes.ts";

export interface LocalExecutionObservation {
	label: string;
	state: "empty" | "live" | "unknown";
	/** True only when a delegate runner is alive and has not yet created its execution handle. Does not relax settlement or clearance checks. */
	pending_start?: true;
}

export function localExecutionRisks(observations: readonly LocalExecutionObservation[]): string[] {
	return observations.flatMap(({ label, state }) => state === "empty" ? [] : [state === "live"
		? `${label} has surviving local execution processes`
		: `${label} local execution descendants cannot be verified stopped`]);
}

export interface SettlementInput {
	localExecution?: readonly LocalExecutionObservation[];
	manifestStatus: string;
	sessionDirRemoved: boolean;
	cancel: { record?: { reason: string; requested_at: string }; error?: string };
	agents: ReadonlyArray<{ node_id: string; resource: string; execution: string; state: string; cancelling?: boolean; cancel_inferred?: boolean; ownership_status?: string; detached_without_outcome?: boolean; parked?: boolean; finalized?: boolean; process_state?: "alive" | "exited" | "unknown"; recent_working_heartbeat?: boolean }>;
	outcome: { state: RunState; terminal: boolean };
	pending: readonly string[];
	workerErrors: readonly string[];
	deliveryErrors: readonly string[];
}

export interface SettlementObservations {
	/** True when the run's status could not be read at all, so these observations are only what could be recovered. */
	evidence_unreadable?: true;
	/** True when execution_settlement is "unknown" solely because local command/delegate execution is live or pending start under a live runner. */
	local_execution_active_only?: true;
	cancellation: { intent: "none" | "requested" | "unknown"; reason?: string; requested_at?: string; error?: string };
	resource_closure: { state: "closed" | "unknown"; recorded_closed: string[]; not_recorded_closed: string[] };
	/** `settled` only on reliable evidence that no attempt, revision or in-flight tool can still act; never from tabs, heartbeat or cancellation alone. */
	execution_settlement: { state: "settled" | "unsettled" | "unknown"; reason: string };
	/** Capacity release is observed from the holds by the factory; here it is always the evidence-side verdict only. */
	outcome: RunState;
	/** Conflicting work may still act or resume, including a local execution scope whose descendants cannot be verified stopped. Operator clearance cannot override these risks. */
	resume_risk: string[];
	/** Outstanding attention a failed or unresolved run leaves behind. */
	attention: string[];
}

export function observeSettlement(input: SettlementInput): SettlementObservations {
	const cancellation: SettlementObservations["cancellation"] = input.cancel.error
		? { intent: "unknown", error: input.cancel.error }
		: input.cancel.record ? { intent: "requested", reason: input.cancel.record.reason, requested_at: input.cancel.record.requested_at } : { intent: "none" };
	const notRecordedClosed = input.agents.filter(agent => agent.resource !== "closed" && agent.resource !== "planned").map(agent => agent.node_id);
	const recordedClosed = input.agents.filter(agent => agent.resource === "closed").map(agent => agent.node_id);
	// Factory inspection never queries Herdr, so a tab closed from outside is not seen: "closed" is claimed only when the run's own record says every node's resource was closed.
	const resource_closure: SettlementObservations["resource_closure"] = {
		state: input.agents.length === 0 ? "unknown" : notRecordedClosed.length === 0 ? "closed" : "unknown",
		recorded_closed: recordedClosed, not_recorded_closed: notRecordedClosed,
	};
	const blockers: string[] = [];
	const unknown: string[] = [];
	// A known local execution boundary must be verified empty; an exited runner is not proof.
	const localObs = input.localExecution ?? [];
	const risk = localExecutionRisks(localObs);
	const activeLocalCount = localObs.filter(obs => obs.state === "live" || (obs.state === "unknown" && obs.pending_start === true)).length;
	unknown.push(...risk);
	if (cancellation.intent === "unknown") unknown.push(`cancellation record is unreadable (${cancellation.error})`);
	if (input.sessionDirRemoved) unknown.push("run session evidence is no longer present");
	if (input.manifestStatus !== "applied") unknown.push(`run is "${input.manifestStatus}", not an applied run`);
	if (input.agents.length === 0) unknown.push("run reports no nodes");
	if (input.workerErrors.length) unknown.push(`worker errors: ${input.workerErrors.join("; ")}`);
	if (input.deliveryErrors.length) unknown.push(`delivery errors: ${input.deliveryErrors.join("; ")}`);
	if (input.pending.length) blockers.push(`pending nodes: ${input.pending.join(", ")}`);
	if (!input.outcome.terminal) blockers.push(`run outcome is "${input.outcome.state}", not terminal`);
	for (const agent of input.agents) {
		if (agent.cancelling) { const reason = `${agent.node_id} is still cancelling; in-flight tools may act`; blockers.push(reason); risk.push(reason); }
		const unfinished = agent.cancel_inferred || ["running", "needs_attention", "pending", "waiting"].includes(agent.execution) || agent.state === "working";
		if (unfinished && !agent.cancelling) {
			if (agent.process_state === "alive") risk.push(`${agent.node_id} has a live worker process and no recorded outcome (a closed pane or unreadable heartbeat does not stop it)`);
			else if (agent.process_state !== "exited" && agent.recent_working_heartbeat) risk.push(`${agent.node_id} reported working recently and its process is not known to have exited`);
			else if (agent.process_state === "unknown") {
				// Neither a readable ready record nor a heartbeat: silence is neither evidence of exit nor of life. It is surfaced as missing evidence for the human to verify, never as resume risk, because nothing could ever record the pane closed and the hold would be stuck.
				unknown.push(`${agent.node_id} liveness cannot be determined (no readable ready or heartbeat record); verify that its process is not running before clearing`);
			}
		}
		if (agent.execution === "running" || agent.execution === "needs_attention" || agent.execution === "pending" || agent.execution === "waiting") blockers.push(`${agent.node_id} execution is ${agent.execution}`);
		if (agent.detached_without_outcome) {
			const reason = `${agent.node_id} detached from its session without recording an outcome; suspected detached work must be stopped or isolated first`;
			unknown.push(reason);
			risk.push(reason);
		}
		if (agent.ownership_status === "admitted" || agent.ownership_status === "held_uncertain") { const reason = `${agent.node_id} still holds write ownership (${agent.ownership_status})`; blockers.push(reason); risk.push(reason); }
		if (agent.cancel_inferred) unknown.push(`${agent.node_id} reads as cancelled only from a cancel record; no worker disposition proves it stopped`);
		if (agent.parked && !agent.finalized) { const reason = `${agent.node_id} is parked awaiting a possible revision`; blockers.push(reason); risk.push(reason); }
		if (agent.state === "working") blockers.push(`${agent.node_id} is still working`);
	}
	const execution_settlement: SettlementObservations["execution_settlement"] = unknown.length
		? { state: "unknown", reason: unknown.join("; ") }
		: blockers.length ? { state: "unsettled", reason: blockers.join("; ") }
		: { state: "settled", reason: "every node is terminal; nothing is cancelling, parked, working or pending" };
	const local_execution_active_only = unknown.length > 0 && unknown.length === activeLocalCount ? true : undefined;
	const attention = ["failed", "needs_attention", "blocked", "partial"].includes(input.outcome.state) ? [`run outcome is ${input.outcome.state}`] : [];
	return { ...(local_execution_active_only ? { local_execution_active_only } : {}), cancellation, resource_closure, execution_settlement, outcome: input.outcome.state, resume_risk: [...new Set(risk)], attention };
}
