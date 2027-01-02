import {
	type GraphEdgeState,
	type GraphNodeState,
	type GraphViewModel,
	type GraphViewNode,
} from "../bootstrap/graph-view.ts";
import { readCancelRecordSafe, readRunCancelRecordSafe } from "../bootstrap/cancellation.ts";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import {
	resolveFactoryStatePath,
	type DaemonAdvanceError,
	type DaemonAdvanceErrorPhase,
	type DaemonHeldRun,
	type DaemonHeldRunCancelIntent,
	type DaemonHeldRunKind,
	type DaemonHeldRunSettlementState,
	type DaemonStatusInfo,
	type DaemonTakeoverFailure,
} from "./daemon.ts";
import { type Inspection, type ReleasedFactoryRun } from "./operations.ts";
import { isManagedByRun } from "./run-manager.ts";
import { validateToken } from "./storage.ts";
import { buildQueueView, deriveRunOutcome, type QueueView } from "./queue.ts";
import { type ResolvedNodeObservation } from "./viewer/attempt-resolution.ts";
import { liveSnapshot } from "./viewer/live.ts";
import { queueSnapshot } from "./viewer/queue.ts";
import { loadRetainedRunForOutput } from "./viewer/output.ts";
import { projectFailureTrace } from "../bootstrap/failure-trace.ts";
import { nodeFailureSummary, type NodeFailureSummary } from "./failure-summary.ts";
import { projectViewerDeletion, sanitizeOperatorText, type ViewerDeletionSummary } from "./viewer/sanitize.ts";
import { createViewerReader } from "./viewer/server.ts";
import { factoryAttention, factorySummary, unavailableSummary, type FactorySummary, type SharedAttentionItem, type SharedAttentionSummary } from "./viewer/summary.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_RETRY_COMMAND = /^pi-factory retry [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} [A-Za-z0-9._:-]{1,128} [A-Za-z0-9._:-]{1,128}$/i;
const DIAGNOSTIC_MAX_CHARS = 240;
export const CLEAR_SAFETY_REMINDER = "Check that nothing from this run is still running before clearing.";

export type StatusActionKind = "respond" | "retry" | "cancel" | "clear" | "wait" | "unknown";
export type StatusActionDaemonState =
	| "down"
	| "starting"
	| "older_daemon"
	| "unavailable"
	| "unmanaged"
	| "takeover_refused"
	| "pi_managed";

export interface StatusNextAction {
	kind: StatusActionKind;
	/** Single command to type when actionable right now. */
	command?: string;
	/** Adjacent reminder for `clear`; must never be separated from the command. */
	safety_reminder?: string;
	/** Set when a cancel request is known to exist; always shown before the recommendation. */
	cancel_requested?: {
		at?: string;
	};
	/** What is awaited or why the next step cannot be judged. */
	reason: string;
	/** Exact held run this action applies to, when this factory holds its own capacity. */
	hold?: {
		factory_id: string;
		input_id: string;
		attempt_id: string;
		task_id: string;
		state: string;
		release_authorized?: boolean;
	};
	/** Why the daemon could not judge or run controls for this hold. */
	daemon_state?: StatusActionDaemonState;
}

export interface StatusNodeDiagnostic {
	failure?: NodeFailureSummary;
	last_response?: string;
	provider_error?: string;
	recorded_error?: {
		message: string;
		source: "file" | "launch";
		verification: "unconfirmed";
	};
	/** Sanitized, bounded `needs_attention` disposition reason when it adds detail beyond `recorded_error` or alongside damage. */
	disposition_reason?: string;
	evidence_damage?: {
		detail: string;
		scope: "node" | "shared";
	};
	/** Exact entry in `detail.uncertainty` represented by this node diagnostic (for display-only deduplication). */
	uncertainty_entry?: string;
}

/**
 * Returns true when `container` already includes `part`, allowing for a trailing
 * ellipsis added by truncation to `DIAGNOSTIC_MAX_CHARS`.
 */
export function diagnosticContains(container: string, part: string): boolean {
	if (!part) return true;
	if (container === part || container.includes(part)) return true;
	const trimmedPart = part.endsWith("…") ? part.slice(0, -1) : part;
	return Boolean(trimmedPart && part.endsWith("…") && container.includes(trimmedPart));
}

export type ViewerReader = ReturnType<typeof createViewerReader>;
export type LiveSnapshotResult = ReturnType<typeof liveSnapshot>;
export type LiveGraphResult = LiveSnapshotResult["graph"];
export type LiveGraphNode = Extract<LiveGraphResult, { evidence: "available" }>["nodes"][number];

export interface StatusAttentionItem extends SharedAttentionItem {
	nodeId?: string;
	question?: string;
	respondCommand?: string;
	whereToLook?: string;
}

export interface StatusAttentionSummary {
	deleted: boolean;
	readable: boolean;
	total: number;
	items: StatusAttentionItem[];
}

export interface StatusNeedsYouItem {
	node_id?: string;
	reason: string;
	request_id?: string;
	question?: string;
	respond_command?: string;
	where_to_look?: string;
}

export type AttentionSummary = StatusAttentionSummary;
export type FactoryManagement = "managed" | "unmanaged" | null;

export interface LastRunSummary {
	attempt_id: string;
	run_id: string;
	input_id: string;
	reference: string;
	state: "settled" | "cleared" | "unsettled";
	outcome: string | null;
	ended_at: string | null;
	restart_pending: boolean;
	restart_seq?: number;
	max_restarts?: number;
	remaining_restarts?: number;
}

export interface LastRunUnknown {
	state: "unknown";
	reason: string;
}

export type LastRunValue = LastRunSummary | LastRunUnknown | null;

export function isLastRunSummary(value: LastRunValue): value is LastRunSummary {
	return value !== null && value.state !== "unknown";
}

export interface StatusFactoryRow {
	failure_cause?: string;
	factory_id: string;
	name: string;
	current_version: string;
	management: FactoryManagement;
	stopped: boolean | null;
	needs_you: boolean;
	needs_you_reason?: string;
	uncertain: boolean;
	uncertainty: string[];
	control_error: string | null;
	current_error: string | null;
	summary: FactorySummary;
	run_attempt_id: string | null;
	last_run: LastRunValue;
	/** Set while `pi-factory run` is the factory's manager, so no daemon is needed for it. */
	managed_by_run?: true;
	/** One recommended next command or wait reason for a stuck/actionable run. */
	next_action?: StatusNextAction;
}

export interface StatusDamagedRow {
	factory_id: string;
	name: string;
	current_version: string;
	evidence: "unavailable";
	status: "uncertain";
	damaged: true;
	explanation: string;
}

export interface StatusDeletedRow {
	factory_id: string;
	name: string;
	current_version: string;
	management: "managed" | "unmanaged";
	deleted: true;
	deletion?: ViewerDeletionSummary;
}

export interface StatusListResult {
	daemon?: DaemonStatusInfo;
	factories: StatusFactoryRow[];
	damaged: StatusDamagedRow[];
	deleted: StatusDeletedRow[];
}

export interface StatusPendingRequest {
	request_id: string;
	node_id: string;
	node_attempt_id: string;
	input_id: string;
	attempt_id: string;
	task_id: string;
	question: string;
	reason: string;
	evidence: string[];
	choices: Array<{ choice_id: string; label: string; route?: "approve" | "reject" }>;
	recommendation?: { choice_id: string; rationale?: string };
	exhaustion?: NonNullable<DirectionRequestView["exhaustion"]>;
	created_at: string;
	reconciliation?: DirectionRequestView["reconciliation"];
	risk_lane?: { lane: string; requirement: string; unknown_scope?: boolean };
}

export interface StatusDetailResult {
	daemon?: DaemonStatusInfo;
	factory: {
		factory_id: string;
		name: string;
		current_version: string;
		management: FactoryManagement;
		stopped: boolean | null;
		deleted: boolean;
		deletion: ViewerDeletionSummary | null;
		control_error: string | null;
		current_error: string | null;
		managed_by_run?: true;
	};
	state: string;
	reason: string;
	evidence?: "unavailable";
	status?: "uncertain";
	damaged?: true;
	needs_you: boolean;
	needs_you_items: StatusNeedsYouItem[];
	uncertain: boolean;
	uncertainty: string[];
	summary: FactorySummary | null;
	last_run: LastRunValue;
	attention: AttentionSummary | null;
	queue: QueueView | null;
	live: LiveSnapshotResult | null;
	graph: LiveGraphResult;
	nodes: LiveGraphNode[];
	pending_requests: StatusPendingRequest[];
	request_errors: string[];
	node_errors: string[];
	node_diagnostics?: Record<string, StatusNodeDiagnostic>;
	/** One recommended next command or wait reason for a stuck/actionable run. */
	next_action?: StatusNextAction;
}

export class FactoryStatusNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FactoryStatusNotFoundError";
	}
}

export { resolveFactoryStatePath };

/**
 * Strip terminal control, bidi, and zero-width characters for safe local display
 * while preserving local filesystem paths, routes, and full text content.
 */
export function stripTerminalControl(value: string): string {
	return value
		.toWellFormed()
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/[\r\n\t\u2028\u2029]+/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "")
		.replace(/[\u202a-\u202e\u2066-\u2069\p{Cf}]/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

function isAbsentValue(value: unknown): value is { absence: string; explanation: string } {
	return Boolean(value && typeof value === "object" && "absence" in value && "explanation" in value);
}

function isNodeEvidenceError(node: LiveGraphNode, obs?: ResolvedNodeObservation): boolean {
	if (isAbsentValue(node.current_attempt.attempt_id)) return true;
	if (obs) {
		if (obs.corrupt_or_unverified || obs.handoff_error || Boolean(obs.evidence_problem)) return true;
		if (node.status === "needs_attention" && obs.has_result && obs.finalized) return false;
	}
	return node.status_text === "Uncertain" || node.current_attempt.status_text === "Uncertain";
}

function isNeedsYouNode(node: LiveGraphNode, obs?: ResolvedNodeObservation): boolean {
	if (isNodeEvidenceError(node, obs)) return false;
	return node.status === "needs_attention";
}

interface RespondAction {
	respondCommand?: string;
	whereToLook?: string;
	blockerReason?: string;
}

function resolveRespondAction(params: {
	factoryId: string;
	requestId: string;
	managerPid: number | null;
	daemon?: DaemonStatusInfo;
	blockedPaths: readonly string[];
	managedByRun: boolean;
}): RespondAction {
	const { factoryId, requestId, managerPid, daemon, blockedPaths, managedByRun } = params;
	if (!UUID_PATTERN.test(factoryId) || !SAFE_COMMAND_TOKEN.test(requestId)) {
		return {};
	}
	const cliCmd = `pi-factory respond ${factoryId} ${requestId}`;
	const piCmd = `/factory respond ${factoryId} ${requestId}`;
	if (managedByRun) {
		const blocked = "pi-factory run manages this factory, so the request cannot be answered from elsewhere while it does";
		return { whereToLook: blocked, blockerReason: blocked };
	}
	if (!daemon) {
		return { respondCommand: cliCmd };
	}
	const takeoverFailure = (daemon.takeover_failures ?? []).find(failure => failure.factory_id === factoryId);
	if (takeoverFailure) {
		const isPiManager = /live pi session|managed by.*pi|another session|competing.*pi/i.test(takeoverFailure.reason);
		if (isPiManager) {
			return {
				whereToLook: `${piCmd} in Pi`,
				blockerReason: `managed by a Pi session (daemon takeover refused); use ${piCmd} in Pi`,
			};
		}
		const refusal = sanitizeOperatorText(takeoverFailure.reason, 120, blockedPaths);
		return {
			whereToLook: `${piCmd} in Pi (or resolve takeover refusal and restart the daemon)`,
			blockerReason: `daemon takeover refused (${refusal}); use ${piCmd} in Pi or see Takeover refused above`,
		};
	}
	if (!daemon.running) {
		return {
			whereToLook: `start the daemon with pi-factory serve, or use ${piCmd} in Pi`,
			blockerReason: `daemon is not running; start it with pi-factory serve, or use ${piCmd} in Pi`,
		};
	}
	if (daemon.starting) {
		return {
			whereToLook: `wait for the daemon to finish starting, or use ${piCmd} in Pi`,
			blockerReason: `daemon is still starting; wait and check status, or use ${piCmd} in Pi`,
		};
	}
	const daemonManagerPid = daemon.manager_pid ?? daemon.pid;
	if (daemonManagerPid === undefined || managerPid === null || managerPid !== daemonManagerPid) {
		return {
			whereToLook: `${piCmd} in Pi`,
			blockerReason: `managed by a Pi session; use ${piCmd} in Pi (or close that session and restart the daemon)`,
		};
	}
	return { respondCommand: cliCmd };
}

function buildWhereToLook(factoryId: string, reference: string | undefined): string {
	if (reference && SAFE_COMMAND_TOKEN.test(reference)) {
		return `/factory requests ${factoryId} or /factory receipt ${factoryId} ${reference} in Pi`;
	}
	return `/factory requests ${factoryId} or /factory inspect ${factoryId} in Pi`;
}

function buildConsumptionWhereToLook(factoryId: string, requestId: string): string {
	if (UUID_PATTERN.test(factoryId) && SAFE_COMMAND_TOKEN.test(requestId)) {
		return `/factory requests ${factoryId} or /factory wake ${factoryId} ${requestId} in Pi`;
	}
	return `/factory requests ${factoryId} in Pi`;
}

/** The node's only problem is that it failed without a verified result: nothing is damaged or contradicts itself. */
function isNodeFailure(obs: ResolvedNodeObservation | undefined): boolean {
	return Boolean(obs?.evidence_problem) && !obs?.corrupt_or_unverified && !obs?.handoff_error && obs?.claim_outcome !== "completed";
}

function collectNodeEvidenceErrors(
	live: LiveSnapshotResult,
	observations?: ReadonlyMap<string, ResolvedNodeObservation>,
	failures?: Set<string>,
	byNode?: Map<string, string>,
): string[] {
	if (live.graph.evidence !== "available") return [];
	const errors: string[] = [];
	for (const node of live.graph.nodes) {
		if (isNodeEvidenceError(node, observations?.get(node.id))) {
			const detail = node.reason
				?? (isAbsentValue(node.current_attempt.attempt_id)
					? node.current_attempt.attempt_id.explanation
					: "Node evidence is missing, damaged or contradictory.");
			const entry = `Node ${node.id}: ${detail}`;
			errors.push(entry);
			byNode?.set(node.id, entry);
			if (isNodeFailure(observations?.get(node.id))) failures?.add(entry);
		}
	}
	return errors;
}

function buildNodeDiagnostics(
	live: LiveSnapshotResult,
	observations: ReadonlyMap<string, ResolvedNodeObservation> | undefined,
	nodeUncertaintyByNode: ReadonlyMap<string, string>,
	blockedPaths: readonly string[],
): Record<string, StatusNodeDiagnostic> | undefined {
	if (live.graph.evidence !== "available" || !observations) return undefined;
	const diagnostics: Record<string, StatusNodeDiagnostic> = {};
	for (const node of live.graph.nodes) {
		const obs = observations.get(node.id);
		if (!obs) continue;
		const diag: StatusNodeDiagnostic = projectFailureTrace(obs, blockedPaths);
		const failure = nodeFailureSummary(obs, blockedPaths);
		if (failure && (obs.has_result || obs.error_source || failure.detail || failure.error_class || failure.last_response || failure.provider_error)) diag.failure = failure;
		if (obs.error_source && typeof obs.error_message === "string" && obs.error_message.trim()) {
			const message = stripTerminalControl(sanitizeOperatorText(obs.error_message, DIAGNOSTIC_MAX_CHARS, blockedPaths));
			if (message) {
				diag.recorded_error = {
					message,
					source: obs.error_source,
					verification: "unconfirmed",
				};
			}
		}
		if ((obs.corrupt_or_unverified || obs.handoff_error) && typeof obs.damage_detail === "string" && obs.damage_detail.trim()) {
			const detail = stripTerminalControl(sanitizeOperatorText(obs.damage_detail, DIAGNOSTIC_MAX_CHARS, blockedPaths));
			if (detail) {
				diag.evidence_damage = {
					detail,
					scope: obs.damage_scope === "shared" ? "shared" : "node",
				};
			}
		}
		if (!diag.recorded_error && !diag.evidence_damage && !diag.failure) continue;
		const dispRaw = obs.has_disposition && obs.disposition_record?.state === "needs_attention"
			&& typeof obs.disposition_record.reason === "string" && obs.disposition_record.reason.trim()
			? obs.disposition_record.reason
			: undefined;
		if (dispRaw) {
			const dispMessage = stripTerminalControl(sanitizeOperatorText(dispRaw, DIAGNOSTIC_MAX_CHARS, blockedPaths));
			if (dispMessage && (!diag.recorded_error || !diagnosticContains(diag.recorded_error.message, dispMessage))) {
				diag.disposition_reason = dispMessage;
			}
		}
		const uncertaintyEntry = nodeUncertaintyByNode.get(node.id);
		if (uncertaintyEntry !== undefined) {
			diag.uncertainty_entry = uncertaintyEntry;
		}
		diagnostics[node.id] = diag;
	}
	return Object.keys(diagnostics).length > 0 ? diagnostics : undefined;
}

function nodeAttemptKeyOf(attemptId: string, nodeId: string): string {
	return `${attemptId}\u0000${nodeId}`;
}

function readFactoryRequestsEvidence(
	reader: ViewerReader,
	factoryId: string,
	inspection: Inspection,
): {
	pendingRequests: StatusPendingRequest[];
	requestErrors: string[];
	requestNodeById: Map<string, string>;
	awaitingConsumptionKeys: Set<string>;
	nonAwaitingRequestKeys: Set<string>;
} {
	const pendingRequests: StatusPendingRequest[] = [];
	const requestErrors: string[] = [];
	const requestNodeById = new Map<string, string>();
	const awaitingConsumptionKeys = new Set<string>();
	const nonAwaitingRequestKeys = new Set<string>();
	if (inspection.request_evidence_error) {
		requestErrors.push(inspection.request_evidence_error);
	}
	try {
		const requests = reader.op({ action: "requests", factory_id: factoryId });
		for (const item of requests) {
			if (item.request_id && item.node_id) {
				requestNodeById.set(item.request_id, item.node_id);
			}
			if (item.state === "unknown") {
				requestErrors.push(`Direction request ${item.request_id || "(unknown id)"} is damaged or unreadable.`);
				continue;
			}
			const damagedFields: string[] = [];
			if (item.consumption === "unknown") damagedFields.push("consumption unknown");
			if (item.reconciliation === "uncertain") damagedFields.push("reconciliation uncertain");
			if (item.response_recorded === null) damagedFields.push("response state unknown");
			if (item.routing_error) damagedFields.push(`routing error: ${item.routing_error}`);
			if (item.verdict?.state === "unknown") damagedFields.push("verdict unknown");
			if (item.admissions === "unknown") damagedFields.push("admissions unknown");
			if (damagedFields.length > 0) {
				requestErrors.push(`Direction request ${item.request_id} has uncertain evidence (${damagedFields.join(", ")}).`);
			}
			if (item.state !== "pending") continue;
			if (!item.can_respond && item.attempt_id && item.node_id) {
				const key = nodeAttemptKeyOf(item.attempt_id, item.node_id);
				nonAwaitingRequestKeys.add(key);
				if (item.can_redeliver || item.consumption === "awaiting_consumption") {
					awaitingConsumptionKeys.add(key);
				}
			}
			pendingRequests.push({
				request_id: item.request_id,
				node_id: item.node_id,
				node_attempt_id: item.node_attempt_id,
				input_id: item.input_id,
				attempt_id: item.attempt_id,
				task_id: item.task_id,
				question: item.question,
				reason: item.reason,
				evidence: [...item.evidence],
				choices: item.choices.map(c => ({
					choice_id: c.choice_id,
					label: c.label,
					...(c.route ? { route: c.route } : {}),
				})),
				...(item.recommendation ? {
					recommendation: {
						choice_id: item.recommendation.choice_id,
						...(item.recommendation.rationale ? { rationale: item.recommendation.rationale } : {}),
					},
				} : {}),
				...(item.exhaustion ? { exhaustion: item.exhaustion } : {}),
				created_at: item.created_at,
				...(item.reconciliation ? { reconciliation: item.reconciliation } : {}),
				...(item.risk_lane ? {
					risk_lane: {
						lane: item.risk_lane.lane,
						requirement: item.risk_lane.requirement,
						...(item.risk_lane.unknown_scope ? { unknown_scope: true } : {}),
					},
				} : {}),
			});
		}
	} catch (error) {
		requestErrors.push(error instanceof Error ? error.message : String(error));
	}
	return { pendingRequests, requestErrors, requestNodeById, awaitingConsumptionKeys, nonAwaitingRequestKeys };
}

interface SharedFactoryEvidence {
	inspection: Inspection;
	releases: ReleasedFactoryRun[];
	queue: QueueView;
	live: LiveSnapshotResult;
	summary: FactorySummary | null;
	liveRunAttemptId: string | null;
	lastRun: LastRunValue;
	attention: AttentionSummary | null;
	pendingRequests: StatusPendingRequest[];
	requestErrors: string[];
	nodeErrors: string[];
	nodeDiagnostics?: Record<string, StatusNodeDiagnostic>;
	/** The entries of `nodeErrors` that only say a node failed. */
	nodeFailures: ReadonlySet<string>;
	needsYou: boolean;
	needsYouItems: StatusNeedsYouItem[];
	uncertainty: string[];
	uncertain: boolean;
	managedByRun: boolean;
}

function liveRunAttemptIdOf(live: LiveSnapshotResult): string | null {
	if (live.run && typeof live.run === "object" && "attempt_id" in live.run && typeof live.run.attempt_id === "string") {
		return live.run.attempt_id;
	}
	return null;
}

function cancelRequestedAtForNode(
	release: ReleasedFactoryRun | undefined,
	node: LiveGraphNode,
	runCancel: { loaded: boolean; requestedAt: string | null },
): string | null {
	if (!release || node.status !== "cancelled") return null;
	const dir = release.manifest.session_dir;
	const runId = release.manifest.task_id;
	const entry = release.manifest.pane_manifest.find(e => e.node_id === node.id);
	if (entry) {
		const nodeCancel = readCancelRecordSafe(dir, {
			run_id: runId,
			instance_id: entry.instance_id,
			node_id: entry.node_id,
			persona_name: entry.persona_name,
		});
		if (nodeCancel.record) {
			const recordAttemptId = nodeCancel.record.identity.attempt_id;
			if (!recordAttemptId || !node.attempt_id || recordAttemptId === node.attempt_id) {
				return nodeCancel.record.requested_at;
			}
		} else if (nodeCancel.error) {
			return null;
		}
	}
	if (!runCancel.loaded) {
		runCancel.loaded = true;
		const loaded = readRunCancelRecordSafe(dir, runId);
		runCancel.requestedAt = loaded.record?.requested_at ?? null;
	}
	return runCancel.requestedAt;
}

function latestNodeEndedAt(live: LiveSnapshotResult, release: ReleasedFactoryRun | undefined): string | null {
	if (live.graph.evidence !== "available" || live.graph.nodes.length === 0) return null;
	const runCancel: { loaded: boolean; requestedAt: string | null } = { loaded: false, requestedAt: null };
	let latestMs = -Infinity;
	let latestIso: string | null = null;
	for (const node of live.graph.nodes) {
		const completedAt = node.current_attempt.completed_at;
		const candidate = typeof completedAt === "string" && completedAt
			? completedAt
			: cancelRequestedAtForNode(release, node, runCancel);
		if (typeof candidate !== "string" || !candidate) return null;
		const ms = Date.parse(candidate);
		if (!Number.isFinite(ms)) return null;
		if (ms > latestMs) {
			latestMs = ms;
			latestIso = candidate;
		}
	}
	return latestIso;
}

function buildLastRunEntry(
	inspection: Inspection,
	attempt: Inspection["attempts"][number],
	state: LastRunSummary["state"],
	outcome: string | null,
	endedAt: string | null,
): LastRunSummary {
	const queueEntry = inspection.queue.find(entry => entry.input_id === attempt.input_id);
	const reference = queueEntry?.reference ?? attempt.input_id;
	const pending = queueEntry?.pending_restart;
	const restartPending = Boolean(
		queueEntry?.has_pending_restart && (!pending || pending.from_attempt_id === attempt.attempt_id),
	);
	return {
		attempt_id: attempt.attempt_id,
		run_id: attempt.task_id,
		input_id: attempt.input_id,
		reference,
		state,
		outcome,
		ended_at: typeof endedAt === "string" && endedAt ? endedAt : null,
		restart_pending: restartPending,
		...(restartPending && pending
			? {
				restart_seq: pending.restart_seq,
				max_restarts: pending.max_restarts,
				remaining_restarts: pending.remaining_restarts,
			}
			: {}),
	};
}

export function deriveLastRun(
	inspection: Inspection,
	live?: LiveSnapshotResult | null,
	releases?: readonly ReleasedFactoryRun[],
): LastRunValue {
	if (live && live.state === "ended" && live.graph.evidence === "available") {
		const liveAttemptId = liveRunAttemptIdOf(live);
		const liveAttempt = liveAttemptId
			? inspection.attempts.find(a => a.attempt_id === liveAttemptId && a.release_authorized && a.state === "released")
			: undefined;
		if (liveAttempt) {
			const release = releases?.find(r => r.attempt_id === liveAttempt.attempt_id);
			const outcome = "outcome" in live && typeof live.outcome === "string" ? live.outcome : "uncertain";
			return buildLastRunEntry(inspection, liveAttempt, "unsettled", outcome, latestNodeEndedAt(live, release));
		}
	}
	const attempt = inspection.attempts.findLast(
		a => a.release_authorized && (a.state === "settled" || a.state === "cleared"),
	);
	if (attempt) {
		if (attempt.state === "cleared") {
			return buildLastRunEntry(inspection, attempt, "cleared", null, attempt.clearance?.cleared_at ?? attempt.updated_at);
		}
		return buildLastRunEntry(
			inspection,
			attempt,
			"settled",
			deriveRunOutcome(attempt) ?? "uncertain",
			attempt.settlement?.settled_at ?? attempt.updated_at,
		);
	}
	if (live?.state === "uncertain" && inspection.attempts.some(a => a.release_authorized)) {
		return { state: "unknown", reason: live.reason };
	}
	return null;
}

function buildRequestNeedsYouItem(
	nodeId: string,
	reason: string,
	req: StatusPendingRequest,
	action: RespondAction,
): StatusNeedsYouItem {
	return {
		node_id: nodeId,
		reason,
		request_id: req.request_id,
		question: req.question,
		...(action.respondCommand ? { respond_command: action.respondCommand } : {}),
		...(action.whereToLook ? { where_to_look: action.whereToLook } : {}),
	};
}

function enrichNeedsYouAndAttention(params: {
	factoryId: string;
	inspection: Inspection;
	live: LiveSnapshotResult;
	liveRunAttemptId: string | null;
	lastRun: LastRunValue;
	observations?: ReadonlyMap<string, ResolvedNodeObservation>;
	pendingRequests: readonly StatusPendingRequest[];
	requestErrors: readonly string[];
	requestNodeById: ReadonlyMap<string, string>;
	awaitingConsumptionKeys: ReadonlySet<string>;
	nonAwaitingRequestKeys: ReadonlySet<string>;
	nodeErrors: readonly string[];
	queueUncertainty: readonly string[];
	attention: SharedAttentionSummary | null;
	summary: FactorySummary | null;
	daemon?: DaemonStatusInfo;
	blockedPaths: readonly string[];
	managedByRun: boolean;
}): {
	attention: StatusAttentionSummary | null;
	summary: FactorySummary | null;
	needsYou: boolean;
	needsYouItems: StatusNeedsYouItem[];
} {
	const {
		factoryId,
		inspection,
		live,
		liveRunAttemptId,
		lastRun,
		observations,
		pendingRequests,
		requestErrors,
		requestNodeById,
		nodeErrors,
		queueUncertainty,
		summary,
		daemon,
		blockedPaths,
	} = params;
	const managerPid = inspection.manager_pid ?? null;
	const pendingById = new Map(pendingRequests.map(req => [req.request_id, req]));
	const awaitingConsumptionKeys = new Set(params.awaitingConsumptionKeys);
	const nonAwaitingRequestKeys = new Set(params.nonAwaitingRequestKeys);
	const respondActionFor = (requestId: string): RespondAction => resolveRespondAction({
		factoryId,
		requestId,
		managerPid,
		daemon,
		blockedPaths,
		managedByRun: params.managedByRun,
	});
	const existingItems: StatusAttentionItem[] = params.attention
		? params.attention.items.map(item => {
			if (item.source !== "request" || !item.requestId) {
				return { ...item };
			}
			const resolvedNodeId = requestNodeById.get(item.requestId) ?? pendingById.get(item.requestId)?.node_id;
			if (item.requestState === "awaiting_consumption") {
				if (item.attemptId && resolvedNodeId) {
					const key = nodeAttemptKeyOf(item.attemptId, resolvedNodeId);
					awaitingConsumptionKeys.add(key);
					nonAwaitingRequestKeys.add(key);
				}
				return {
					...item,
					...(resolvedNodeId ? { nodeId: resolvedNodeId } : {}),
					reason: "answer recorded, not yet consumed",
					whereToLook: buildConsumptionWhereToLook(factoryId, item.requestId),
				};
			}
			if (item.requestState !== "awaiting_answer") {
				if (item.attemptId && resolvedNodeId) {
					nonAwaitingRequestKeys.add(nodeAttemptKeyOf(item.attemptId, resolvedNodeId));
				}
				return { ...item };
			}
			const req = pendingById.get(item.requestId);
			if (!req) return { ...item };
			const action = respondActionFor(req.request_id);
			return {
				...item,
				nodeId: req.node_id,
				question: req.question,
				...(action.respondCommand ? { respondCommand: action.respondCommand } : {}),
				...(action.whereToLook ? { whereToLook: action.whereToLook } : {}),
				...(action.blockerReason ? { reason: action.blockerReason } : {}),
			};
		})
		: [];

	const awaitingRequests = existingItems.filter(
		item => item.source === "request" && item.requestState === "awaiting_answer" && item.requestId && pendingById.has(item.requestId),
	);

	const inputIdForLiveAttempt = liveRunAttemptId
		? inspection.attempts.find(a => a.attempt_id === liveRunAttemptId)?.input_id
		: undefined;
	const referenceForInput = (inputId: string | undefined): string | undefined =>
		inputId ? inspection.queue.find(entry => entry.input_id === inputId)?.reference : undefined;

	const needsYouItems: StatusNeedsYouItem[] = [];
	const synthesizedAttention: StatusAttentionItem[] = [];
	const coveredRequestIds = new Set<string>();
	let liveRunHasNeedsYouNode = false;

	if (live.graph.evidence === "available") {
		for (const node of live.graph.nodes) {
			const obs = observations?.get(node.id);
			const exhaustedNeedsYou = isNeedsYouNode(node, obs);
			const waitingForHuman = !isNodeEvidenceError(node, obs)
				&& node.status === "waiting"
				&& Boolean(node.current_attempt.waiting_for_human_since);
			if (!exhaustedNeedsYou && !waitingForHuman) continue;
			const nodeAttemptKey = liveRunAttemptId ? nodeAttemptKeyOf(liveRunAttemptId, node.id) : "";
			// An answered request waiting for worker consumption is not waiting on a person.
			if (!exhaustedNeedsYou && waitingForHuman && nodeAttemptKey && awaitingConsumptionKeys.has(nodeAttemptKey)) {
				continue;
			}
			liveRunHasNeedsYouNode = true;
			const matchingReqs = liveRunAttemptId
				? pendingRequests.filter(req => req.attempt_id === liveRunAttemptId && req.node_id === node.id)
				: [];
			const awaitingMatch = matchingReqs.find(req =>
				awaitingRequests.some(item => item.requestId === req.request_id),
			);
			const reason = node.reason ?? (waitingForHuman ? "Waiting for human direction." : "This node needs a person.");
			if (awaitingMatch) {
				coveredRequestIds.add(awaitingMatch.request_id);
				needsYouItems.push(buildRequestNeedsYouItem(node.id, reason, awaitingMatch, respondActionFor(awaitingMatch.request_id)));
				continue;
			}
			if (nodeAttemptKey && nonAwaitingRequestKeys.has(nodeAttemptKey)) {
				needsYouItems.push({ node_id: node.id, reason });
				continue;
			}
			const reference = referenceForInput(inputIdForLiveAttempt);
			const whereToLook = buildWhereToLook(factoryId, reference);
			needsYouItems.push({
				node_id: node.id,
				reason,
				where_to_look: whereToLook,
			});
			synthesizedAttention.push({
				key: `needs_you:${liveRunAttemptId ?? "live"}:${node.id}`,
				tier: "person",
				source: "needs_you",
				view: "needs-you",
				nodeId: node.id,
				reason,
				whereToLook,
				...(reference ? { reference, linkReference: reference } : {}),
				...(inputIdForLiveAttempt ? { inputId: inputIdForLiveAttempt } : {}),
				...(liveRunAttemptId ? { attemptId: liveRunAttemptId } : {}),
			});
		}
	}

	for (const item of awaitingRequests) {
		const req = pendingById.get(item.requestId!);
		if (!req || coveredRequestIds.has(req.request_id)) continue;
		needsYouItems.push(buildRequestNeedsYouItem(req.node_id, req.reason || req.question, req, respondActionFor(req.request_id)));
	}

	const isClearedLiveRun = isLastRunSummary(lastRun) && lastRun.state === "cleared" && lastRun.attempt_id === liveRunAttemptId;
	const hasSettledNeedsYou = !liveRunHasNeedsYouNode
		&& live.state === "ended"
		&& "outcome" in live
		&& live.outcome === "needs_attention"
		&& !isClearedLiveRun
		&& requestErrors.length === 0
		&& nodeErrors.length === 0
		&& queueUncertainty.length === 0;
	if (hasSettledNeedsYou && awaitingRequests.length === 0) {
		const reference = referenceForInput(inputIdForLiveAttempt)
			?? (isLastRunSummary(lastRun) ? lastRun.reference : undefined);
		const whereToLook = buildWhereToLook(factoryId, reference);
		const reason = live.reason || "Run ended with outcome needs_attention.";
		needsYouItems.push({
			reason,
			where_to_look: whereToLook,
		});
		synthesizedAttention.push({
			key: `needs_you:${liveRunAttemptId ?? (isLastRunSummary(lastRun) ? lastRun.attempt_id : "ended")}`,
			tier: "person",
			source: "needs_you",
			view: "needs-you",
			reason,
			whereToLook,
			...(reference ? { reference, linkReference: reference } : {}),
			...(inputIdForLiveAttempt ? { inputId: inputIdForLiveAttempt } : isLastRunSummary(lastRun) ? { inputId: lastRun.input_id } : {}),
			...(liveRunAttemptId ? { attemptId: liveRunAttemptId } : isLastRunSummary(lastRun) ? { attemptId: lastRun.attempt_id } : {}),
		});
	}

	const attention: StatusAttentionSummary | null = params.attention
		? (() => {
			if (synthesizedAttention.length === 0 || inspection.deleted) {
				return { ...params.attention, items: existingItems };
			}
			return {
				...params.attention,
				total: params.attention.total + synthesizedAttention.length,
				items: [...synthesizedAttention, ...existingItems],
			};
		})()
		: (synthesizedAttention.length > 0 && !inspection.deleted
			? {
				deleted: false,
				readable: true,
				total: synthesizedAttention.length,
				items: synthesizedAttention,
			}
			: null);

	const nextSummary: FactorySummary | null = summary && summary.evidence === "available" && synthesizedAttention.length > 0
		? { ...summary, attention_count: summary.attention_count + synthesizedAttention.length }
		: summary;

	// A Deleted factory's retained run stays readable, but nothing in it can wait for a person.
	const waiting = inspection.deleted ? [] : needsYouItems;
	return {
		attention,
		summary: nextSummary,
		needsYou: waiting.length > 0,
		needsYouItems: waiting,
	};
}

function collectFactoryEvidence(reader: ViewerReader, factoryId: string, daemon?: DaemonStatusInfo): SharedFactoryEvidence {
	const { blockedPaths } = reader;
	const { inspection, releases } = reader.inspectLive(factoryId);
	const queue = buildQueueView(inspection, false);
	let runObservations: ReadonlyMap<string, ResolvedNodeObservation> | undefined;
	let runBlockedPaths: readonly string[] = blockedPaths;
	const retained = releases.length === 0
		? loadRetainedRunForOutput(factoryId, undefined, inspection, reader.indexRoot,
			version => reader.op({ action: "inspect", factory_id: factoryId, version })) : undefined;
	const live = liveSnapshot(inspection, releases, blockedPaths, resolved => {
		runObservations = resolved.observations;
		runBlockedPaths = resolved.runBlockedPaths;
	}, retained);
	const viewerQueue = queueSnapshot(inspection, factoryId, "all", blockedPaths);
	let rawAttention: SharedAttentionSummary | null = null;
	try {
		rawAttention = factoryAttention(live, viewerQueue);
	} catch {
		rawAttention = null;
	}
	let rawSummary: FactorySummary | null = null;
	if (!inspection.deleted) {
		try {
			rawSummary = factorySummary(inspection, releases, factoryId, blockedPaths);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			rawSummary = unavailableSummary(`This factory's summary could not be read: ${msg}`);
		}
	}
	const liveRunAttemptId = liveRunAttemptIdOf(live);
	const lastRun = deriveLastRun(inspection, live, releases);
	const managedByRun = isManagedByRun(reader.statePath, factoryId, inspection.manager_pid);
	const {
		pendingRequests,
		requestErrors,
		requestNodeById,
		awaitingConsumptionKeys,
		nonAwaitingRequestKeys,
	} = readFactoryRequestsEvidence(reader, factoryId, inspection);
	const nodeFailures = new Set<string>();
	const nodeUncertaintyByNode = new Map<string, string>();
	const nodeErrors = collectNodeEvidenceErrors(live, runObservations, nodeFailures, nodeUncertaintyByNode);
	const nodeDiagnostics = buildNodeDiagnostics(live, runObservations, nodeUncertaintyByNode, runBlockedPaths);
	const { attention, summary, needsYou, needsYouItems } = enrichNeedsYouAndAttention({
		factoryId,
		inspection,
		live,
		liveRunAttemptId,
		lastRun,
		observations: runObservations,
		pendingRequests,
		requestErrors,
		requestNodeById,
		awaitingConsumptionKeys,
		nonAwaitingRequestKeys,
		nodeErrors,
		queueUncertainty: queue.uncertainty,
		attention: rawAttention,
		summary: rawSummary,
		daemon,
		blockedPaths,
		managedByRun,
	});
	const uncertainty = [...new Set([
		...queue.uncertainty,
		...(live.state === "uncertain" ? [live.reason] : []),
		...(summary?.evidence === "unavailable" ? [summary.explanation] : []),
		...nodeErrors,
		...requestErrors,
	])];
	const uncertain = live.state === "uncertain"
		|| uncertainty.length > 0
		|| summary?.evidence === "unavailable"
		|| summary?.state === "uncertain";
	return {
		inspection,
		releases,
		queue,
		live,
		summary,
		liveRunAttemptId,
		lastRun,
		attention,
		pendingRequests,
		requestErrors,
		nodeErrors,
		...(nodeDiagnostics ? { nodeDiagnostics } : {}),
		nodeFailures,
		needsYou,
		needsYouItems,
		uncertainty,
		uncertain,
		managedByRun,
	};
}

export function resolveFactoryTarget(reader: ViewerReader, rawToken: string): { factoryId: string; factoryName: string } {
	const token = validateToken(rawToken, "factory_id");
	const identities = reader.op({ action: "identities" });
	const idMatch = identities.find(row => row.factory_id === token);
	if (idMatch) return { factoryId: idMatch.factory_id, factoryName: idMatch.name };
	const nameMatches = identities.filter(row => row.name === token);
	if (UUID_PATTERN.test(token) && nameMatches.length > 0) {
		throw new Error(
			`Ambiguous factory token "${token}": looks like a UUID, does not match any factory_id, and matches factory name on ${nameMatches.map(m => `${m.name} (${m.factory_id})`).join(", ")}; pass the factory_id UUID instead`,
		);
	}
	if (nameMatches.length > 1) {
		throw new Error(
			`Ambiguous factory name "${token}": matches multiple factories (${nameMatches.map(m => m.factory_id).join(", ")}); pass the exact factory_id UUID instead`,
		);
	}
	if (nameMatches.length === 1) {
		return { factoryId: nameMatches[0]!.factory_id, factoryName: nameMatches[0]!.name };
	}
	const available = identities.length > 0
		? `Available names: ${identities.map(row => row.name).join(", ")}`
		: "No factories are published";
	throw new FactoryStatusNotFoundError(`Factory not found: ${token} (tried factory_id and exact name). ${available}`);
}

function lookupKnownManagement(reader: ViewerReader, factoryId: string): FactoryManagement {
	try {
		const target = reader.op({ action: "publication_target", factory_id: factoryId });
		if (target.management === "managed" || target.management === "unmanaged") return target.management;
	} catch {
		// Fall through to listing summary.
	}
	try {
		const entry = reader
			.op({ action: "list", all: true, include_damaged: true })
			.find(row => row.factory_id === factoryId);
		if (entry && (entry.management === "managed" || entry.management === "unmanaged")) {
			return entry.management;
		}
	} catch {
		// Management cannot be confirmed.
	}
	return null;
}

export function readFactoryStatusList(reader: ViewerReader, daemon?: DaemonStatusInfo): StatusListResult {
	const all = reader.op({ action: "list", all: true, include_damaged: true });
	const { blockedPaths } = reader;
	const factories: StatusFactoryRow[] = [];
	const damaged: StatusDamagedRow[] = [];
	const deleted: StatusDeletedRow[] = [];
	const hintModes = new Map<string, TerminalHintMode>();

	for (const entry of all) {
		if (entry.deletion_error) {
			damaged.push({
				factory_id: entry.factory_id,
				name: entry.name,
				current_version: entry.current_version,
				evidence: "unavailable",
				status: "uncertain",
				damaged: true,
				explanation: entry.deletion_error,
			});
			continue;
		}
		if (entry.deleted) {
			const deletion = projectViewerDeletion(entry.deletion, blockedPaths);
			deleted.push({
				factory_id: entry.factory_id,
				name: entry.name,
				current_version: entry.current_version,
				management: entry.management,
				deleted: true,
				...(deletion ? { deletion } : {}),
			});
			continue;
		}
		try {
			const ev = collectFactoryEvidence(reader, entry.factory_id, daemon);
			const controlError = ev.inspection.control_error ?? null;
			const currentError = ev.inspection.current_error ?? null;
			const summary = ev.summary ?? unavailableSummary("This factory's summary could not be read.");
			const gate = evaluateDaemonControlGate({
				factoryId: ev.inspection.factory.factory_id,
				management: ev.inspection.factory.management,
				controlError,
				managerPid: ev.inspection.manager_pid ?? null,
				daemon,
			});
			hintModes.set(
				ev.inspection.factory.factory_id,
				ev.managedByRun || gate.isPiManaged ? "none" : gate.isDaemonManaging ? "daemon" : "non_pi",
			);
			const gatedAttention = applyDaemonRetryGate(ev.attention, {
				factoryId: ev.inspection.factory.factory_id,
				stopped: ev.inspection.stopped ?? null,
				managerPid: ev.inspection.manager_pid ?? null,
				daemon,
				blockedPaths,
			});
			const terminalAttention = rewriteTerminalAttentionHints(gatedAttention, {
				factoryId: ev.inspection.factory.factory_id,
				gate,
				daemon,
				managedByRun: ev.managedByRun,
			});
			const nextAction = resolveNextAction({
				factoryId: ev.inspection.factory.factory_id,
				inspection: ev.inspection,
				pendingRequests: ev.pendingRequests,
				attention: terminalAttention,
				daemon,
				blockedPaths,
				managedByRun: ev.managedByRun,
			});
			const firstNeedsYou = ev.needsYouItems[0];
			const needsYouText = firstNeedsYou?.question ?? firstNeedsYou?.reason;
			const needsYouReason = firstNeedsYou && needsYouText
				? (firstNeedsYou.node_id ? `${firstNeedsYou.node_id}: ${needsYouText}` : needsYouText)
				: undefined;
			factories.push({
				factory_id: entry.factory_id,
				name: entry.name,
				current_version: currentError ? "version uncertain" : entry.current_version,
				management: ev.inspection.factory.management,
				stopped: ev.inspection.stopped ?? null,
				needs_you: ev.needsYou,
				...(needsYouReason ? { needs_you_reason: needsYouReason } : {}),
				uncertain: ev.uncertain,
				uncertainty: ev.uncertainty,
				control_error: controlError,
				current_error: currentError,
				summary,
				run_attempt_id: ev.liveRunAttemptId,
				last_run: ev.lastRun,
				...(ev.live.graph.evidence === "available" && ev.live.graph.failure_cause ? { failure_cause: ev.live.graph.failure_cause } : {}),
				...(ev.managedByRun ? { managed_by_run: true } : {}),
				...(nextAction ? { next_action: nextAction } : {}),
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const explanation = `This factory's summary could not be read: ${msg}`;
			factories.push({
				factory_id: entry.factory_id,
				name: entry.name,
				current_version: entry.current_version,
				management: entry.management,
				stopped: null,
				needs_you: false,
				uncertain: true,
				uncertainty: [explanation],
				control_error: null,
				current_error: null,
				summary: unavailableSummary(explanation),
				run_attempt_id: null,
				last_run: { state: "unknown", reason: explanation },
			});
		}
	}

	const safeDaemon = sanitizeDaemonInfo(daemon, blockedPaths, undefined, id => hintModes.get(id) ?? "none");
	return { ...(safeDaemon ? { daemon: safeDaemon } : {}), factories, damaged, deleted };
}

function damagedDetailResult(
	entry: { factory_id: string; name: string; current_version: string; management: FactoryManagement; explanation: string },
	daemon?: DaemonStatusInfo,
): StatusDetailResult {
	return {
		...(daemon ? { daemon } : {}),
		factory: {
			factory_id: entry.factory_id,
			name: entry.name,
			current_version: entry.current_version,
			management: entry.management,
			stopped: null,
			deleted: false,
			deletion: null,
			control_error: null,
			current_error: null,
		},
		state: "uncertain",
		reason: entry.explanation,
		evidence: "unavailable",
		status: "uncertain",
		damaged: true,
		needs_you: false,
		needs_you_items: [],
		uncertain: true,
		uncertainty: [entry.explanation],
		summary: null,
		last_run: { state: "unknown", reason: entry.explanation },
		attention: null,
		queue: null,
		live: null,
		graph: {
			evidence: "unavailable",
			absence: "evidence unavailable",
			explanation: entry.explanation,
		},
		nodes: [],
		pending_requests: [],
		request_errors: [],
		node_errors: [],
	};
}

function boundOperatorReason(value: string, maxChars = 512): string {
	const chars = Array.from(value);
	return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : value;
}

function applyDaemonRetryGate(
	attention: AttentionSummary | null,
	params: {
		factoryId: string;
		stopped: boolean | null;
		managerPid: number | null;
		daemon?: DaemonStatusInfo;
		blockedPaths: readonly string[];
	},
): AttentionSummary | null {
	const { factoryId, stopped, managerPid, daemon, blockedPaths } = params;
	if (!attention || !daemon || attention.deleted || !attention.readable) return attention;
	const takeoverFailure = (daemon.takeover_failures ?? []).find(failure => failure.factory_id === factoryId);
	const stoppedAdvicePhrase = `factory is stopped; run pi-factory resume ${factoryId} before retrying`;
	const hasRetryNextStep = (item: SharedAttentionItem): boolean => {
		if (item.retryCommand) return true;
		const reason = item.reason ?? "";
		return reason.includes(stoppedAdvicePhrase);
	};
	const piRetryTarget = (item: SharedAttentionItem): string =>
		item.inputId && item.attemptId ? `${factoryId} ${item.inputId} ${item.attemptId}` : factoryId;
	const computeBlocker = (item: SharedAttentionItem): string | undefined => {
		if (!hasRetryNextStep(item)) return undefined;
		if (takeoverFailure) {
			const isPiManager = /live pi session|managed by.*pi|another session|competing.*pi/i.test(takeoverFailure.reason);
			if (isPiManager) {
				return stopped
					? `managed by a Pi session and stopped (daemon takeover refused); use /factory resume ${factoryId}, then /factory retry ${piRetryTarget(item)} in Pi`
					: `managed by a Pi session (daemon takeover refused); use /factory retry ${piRetryTarget(item)} in Pi (or close that session and restart the daemon)`;
			}
			const refusal = sanitizeOperatorText(takeoverFailure.reason, 120, blockedPaths);
			return `daemon takeover refused (${refusal}); see Takeover refused above before retrying`;
		}
		if (!daemon.running) {
			return stopped
				? `daemon is not running and factory is stopped; start it with pi-factory serve and run pi-factory resume ${factoryId} (or use /factory resume and /factory retry in Pi)`
				: "daemon is not running; start it with pi-factory serve before retrying (or use /factory retry in Pi if managed by a Pi session)";
		}
		if (daemon.starting) {
			return "daemon is still starting; wait and check status before retrying";
		}
		const daemonManagerPid = daemon.manager_pid ?? daemon.pid;
		if (daemonManagerPid === undefined || managerPid === null || managerPid !== daemonManagerPid) {
			return stopped
				? `managed by a Pi session and stopped; use /factory resume ${factoryId}, then /factory retry ${piRetryTarget(item)} in Pi`
				: `managed by a Pi session; use /factory retry ${piRetryTarget(item)} in Pi (or close that session and restart the daemon)`;
		}
		return undefined;
	};
	let changed = false;
	const items = attention.items.map(item => {
		const blocker = computeBlocker(item);
		if (!blocker) return item;
		changed = true;
		const { retryCommand: _omitted, ...rest } = item;
		const oldReason = item.reason ?? "";
		let replaced: string;
		if (oldReason.includes(stoppedAdvicePhrase)) {
			replaced = oldReason.replace(stoppedAdvicePhrase, blocker);
		} else if (oldReason.includes("; manual retry will replace it with an unavailable-report notice")) {
			replaced = oldReason.replace("; manual retry will replace it with an unavailable-report notice", `; ${blocker}`);
		} else if (oldReason.includes("; use /factory retry (will launch with an unavailable-report notice)")) {
			replaced = oldReason.replace("; use /factory retry (will launch with an unavailable-report notice)", `; ${blocker}`);
		} else {
			replaced = oldReason ? `${blocker} — ${oldReason}` : blocker;
		}
		return {
			...rest,
			reason: boundOperatorReason(replaced),
		};
	});
	return changed ? { ...attention, items } : attention;
}

interface DaemonControlGate {
	takeoverFailure?: DaemonTakeoverFailure;
	isPiTakeover: boolean;
	isDaemonManaging: boolean;
	isPiManaged: boolean;
}

function evaluateDaemonControlGate(params: {
	factoryId: string;
	management: FactoryManagement;
	controlError: string | null | undefined;
	managerPid: number | null;
	daemon?: DaemonStatusInfo;
}): DaemonControlGate {
	const { factoryId, management, controlError, managerPid, daemon } = params;
	const takeoverFailure = (daemon?.takeover_failures ?? []).find(failure => failure.factory_id === factoryId);
	const isPiTakeover = Boolean(takeoverFailure && /live pi session|managed by.*pi|another session|competing.*pi/i.test(takeoverFailure.reason));
	const daemonManagerPid = daemon ? (daemon.manager_pid ?? daemon.pid) : undefined;
	const pidMatches = Boolean(daemon && daemonManagerPid !== undefined && managerPid !== null && managerPid === daemonManagerPid);
	const isDaemonManaging = Boolean(
		daemon
		&& daemon.running
		&& !daemon.starting
		&& !takeoverFailure
		&& !controlError
		&& management === "managed"
		&& pidMatches,
	);
	const isPiManaged = Boolean(
		isPiTakeover
		|| (daemon && daemon.running && !daemon.starting && !takeoverFailure && management === "managed" && !pidMatches),
	);
	return { takeoverFailure, isPiTakeover, isDaemonManaging, isPiManaged };
}

type TerminalHintMode = "none" | "non_pi" | "daemon";

function rewriteTerminalHintText(raw: string, mode: TerminalHintMode): string {
	if (!raw || mode === "none") return raw;
	let next = raw
		.replaceAll("; operator clearance is available (/factory clear)", "")
		.replaceAll(" (/factory clear)", "");
	if (mode === "daemon") {
		next = next
			.replace(/run \/factory settle ([0-9a-f-]{36}) to prove non-release for \/factory retry ([0-9a-f-]{36} [A-Za-z0-9._:-]+ [A-Za-z0-9._:-]+)/gi, "waiting for the daemon to prove non-release for pi-factory retry $2")
			.replace(/run \/factory settle ([0-9a-f-]{36}) once nodes exit to prove non-release for \/factory retry/gi, "waiting for the daemon to prove non-release for pi-factory retry")
			.replace(/run \/factory settle ([0-9a-f-]{36})/gi, "waiting for the daemon to settle $1")
			.replace(/exit Pi and run \/factory takeover ([0-9a-f-]{36})/gi, "run pi-factory add $1 (after closing any live Pi session)")
			.replaceAll("/factory retry", "pi-factory retry")
			.replaceAll("/factory discard", "pi-factory discard")
			.replaceAll("/factory resume", "pi-factory resume");
	}
	return next;
}

function rewriteTerminalAttentionHints(
	attention: AttentionSummary | null,
	params: {
		factoryId: string;
		gate: DaemonControlGate;
		daemon?: DaemonStatusInfo;
		managedByRun: boolean;
	},
): AttentionSummary | null {
	if (!attention || !params.daemon || attention.deleted || !attention.readable || params.managedByRun) return attention;
	const { gate } = params;
	if (gate.isPiManaged) return attention;
	const mode: TerminalHintMode = gate.isDaemonManaging ? "daemon" : "non_pi";
	let changed = false;
	const items = attention.items.map(item => {
		const raw = item.reason;
		if (!raw) return item;
		const next = rewriteTerminalHintText(raw, mode);
		if (next === raw) return item;
		changed = true;
		return { ...item, reason: boundOperatorReason(next) };
	});
	return changed ? { ...attention, items } : attention;
}

function resolveNextAction(params: {
	factoryId: string;
	inspection: Inspection;
	pendingRequests: readonly StatusPendingRequest[];
	attention: StatusAttentionSummary | null;
	daemon?: DaemonStatusInfo;
	blockedPaths: readonly string[];
	managedByRun: boolean;
}): StatusNextAction | undefined {
	const { factoryId, inspection, pendingRequests, attention, daemon, blockedPaths, managedByRun } = params;
	if (managedByRun) return undefined;

	const rawHold = inspection.capacity.blocking_hold;
	const hold = rawHold && rawHold.factory_id === factoryId ? rawHold : undefined;
	const holdRef = hold ? {
		factory_id: hold.factory_id,
		input_id: hold.input_id,
		attempt_id: hold.attempt_id,
		task_id: hold.task_id,
		state: hold.state,
		...(typeof hold.release_authorized === "boolean" ? { release_authorized: hold.release_authorized } : {}),
	} : undefined;
	const holdAttempt = hold
		? inspection.attempts.find(a =>
			!a.historical
			&& a.factory_id === hold.factory_id
			&& a.input_id === hold.input_id
			&& a.attempt_id === hold.attempt_id
			&& a.task_id === hold.task_id)
		: undefined;
	const daemonHeldRun = hold && daemon?.running && Array.isArray(daemon.held_runs)
		? daemon.held_runs.find(entry =>
			entry.factory_id === hold.factory_id
			&& entry.input_id === hold.input_id
			&& entry.attempt_id === hold.attempt_id
			&& entry.task_id === hold.task_id)
		: undefined;

	let cancelRequested: { at?: string } | undefined;
	if (daemonHeldRun?.cancellation.intent === "requested") {
		const at = daemonHeldRun.cancellation.requested_at ? stripTerminalControl(daemonHeldRun.cancellation.requested_at) : undefined;
		cancelRequested = at ? { at } : {};
	} else if (daemonHeldRun?.cancellation.intent !== "none" && holdAttempt?.settlement?.cancellation.intent === "requested") {
		const rawAt = holdAttempt.settlement.cancellation.requested_at;
		const at = typeof rawAt === "string" && rawAt.trim() ? stripTerminalControl(rawAt) : undefined;
		cancelRequested = at ? { at } : {};
	}

	const gate = evaluateDaemonControlGate({
		factoryId,
		management: inspection.factory.management,
		controlError: inspection.control_error,
		managerPid: inspection.manager_pid ?? null,
		daemon,
	});
	const hintMode: TerminalHintMode = daemon && !gate.isPiManaged ? (gate.isDaemonManaging ? "daemon" : "non_pi") : "none";
	const cleanActionReason = (raw: string, maxChars = 240): string =>
		stripTerminalControl(sanitizeOperatorText(rewriteTerminalHintText(raw, hintMode), maxChars, blockedPaths));
	const pendingIds = new Set(pendingRequests.map(req => req.request_id));
	const items = attention?.readable && !attention.deleted ? attention.items : [];

	// 1. Runnable pending Direction request (not answered / not awaiting_consumption).
	const runnableRequest = items.find(
		item => item.source === "request" && item.requestState === "awaiting_answer" && item.requestId && pendingIds.has(item.requestId),
	);
	if (runnableRequest) {
		if (runnableRequest.respondCommand && gate.isDaemonManaging) {
			return {
				kind: "respond",
				command: runnableRequest.respondCommand,
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: cleanActionReason(runnableRequest.question ?? runnableRequest.reason ?? "Direction request awaiting answer"),
				...(holdRef ? { hold: holdRef } : {}),
			};
		}
		if (!hold) return undefined;
		// Do not suggest cancel or clear when a runnable Direction request is blocked on daemon/management.
		if (!daemon) return undefined;
		if (gate.takeoverFailure) {
			return {
				kind: "unknown",
				daemon_state: gate.isPiTakeover ? "pi_managed" : "takeover_refused",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: gate.isPiTakeover
					? "Next step cannot be judged from here: managed by a Pi session (daemon takeover refused)"
					: `Next step cannot be judged: daemon takeover refused (${sanitizeOperatorText(gate.takeoverFailure.reason, 120, blockedPaths)})`,
				hold: holdRef,
			};
		}
		if (!daemon.running) {
			return {
				kind: "unknown",
				daemon_state: "down",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: "Next step cannot be judged while the daemon is down",
				hold: holdRef,
			};
		}
		if (daemon.starting) {
			return {
				kind: "unknown",
				daemon_state: "starting",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: "Next step cannot be judged while the daemon is still starting; wait and check status",
				hold: holdRef,
			};
		}
		if (inspection.control_error) {
			return {
				kind: "unknown",
				daemon_state: "unavailable",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: "Next step cannot be judged while control state is uncertain",
				hold: holdRef,
			};
		}
		if (inspection.factory.management !== "managed") {
			return {
				kind: "unknown",
				daemon_state: "unmanaged",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: "Factory is unmanaged; run controls are unavailable",
				hold: holdRef,
			};
		}
		return {
			kind: "unknown",
			daemon_state: "pi_managed",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Managed by a Pi session; run controls are unavailable from pi-factory",
			hold: holdRef,
		};
	}

	// 2. Eligible retry (non-release / launch that never started), honoring pending Restart fence/replacement rules.
	const retryItem = items.find(item => Boolean(item.retryCommand && SAFE_RETRY_COMMAND.test(item.retryCommand)));
	if (retryItem?.retryCommand && gate.isDaemonManaging && !inspection.stopped) {
		return {
			kind: "retry",
			command: retryItem.retryCommand,
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: cleanActionReason(retryItem.reason ?? "Launch failed before release and can be retried"),
			...(holdRef ? { hold: holdRef } : {}),
		};
	}

	// If a proven_not_released hold has an automatic restart or stopped fence, wait instead of cancelling/clearing.
	if (hold && holdAttempt && !holdAttempt.release_authorized && holdAttempt.state === "proven_not_released") {
		const pendingRestart = inspection.queue.find(entry => entry.input_id === hold.input_id)?.has_pending_restart;
		if (inspection.stopped && holdAttempt.retry_eligibility?.eligible && gate.isDaemonManaging) {
			return {
				kind: "wait",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: `Factory is stopped; run pi-factory resume ${factoryId} before retrying`,
				hold: holdRef,
			};
		}
		if (pendingRestart && !holdAttempt.retry_eligibility?.replaces_pending_restart) {
			return {
				kind: "wait",
				...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
				reason: cleanActionReason(holdAttempt.retry_eligibility?.reason ?? "Automatic restart is pending for this attempt"),
				hold: holdRef,
			};
		}
	}

	// From here on, only act on this factory's own current blocking hold.
	if (!hold || !daemon) return undefined;

	if (gate.takeoverFailure) {
		return {
			kind: "unknown",
			daemon_state: gate.isPiTakeover ? "pi_managed" : "takeover_refused",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: gate.isPiTakeover
				? "Next step cannot be judged from here: managed by a Pi session (daemon takeover refused)"
				: `Next step cannot be judged: daemon takeover refused (${sanitizeOperatorText(gate.takeoverFailure.reason, 120, blockedPaths)})`,
			hold: holdRef,
		};
	}
	if (!daemon.running) {
		return {
			kind: "unknown",
			daemon_state: "down",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Next step cannot be judged while the daemon is down",
			hold: holdRef,
		};
	}
	if (daemon.starting) {
		return {
			kind: "unknown",
			daemon_state: "starting",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Next step cannot be judged while the daemon is still starting; wait and check status",
			hold: holdRef,
		};
	}
	if (inspection.control_error) {
		return {
			kind: "unknown",
			daemon_state: "unavailable",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Next step cannot be judged while control state is uncertain",
			hold: holdRef,
		};
	}
	if (inspection.factory.management !== "managed") {
		return {
			kind: "unknown",
			daemon_state: "unmanaged",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Factory is unmanaged; run controls are unavailable",
			hold: holdRef,
		};
	}
	if (!gate.isDaemonManaging) {
		return {
			kind: "unknown",
			daemon_state: "pi_managed",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Managed by a Pi session; run controls are unavailable from pi-factory",
			hold: holdRef,
		};
	}
	if (!Array.isArray(daemon.held_runs)) {
		return {
			kind: "unknown",
			daemon_state: "older_daemon",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: "Next step cannot be judged: running daemon does not report held runs; restart the daemon",
			hold: holdRef,
		};
	}
	if (!daemonHeldRun) {
		const isUnreportedLaunch = hold.state === "reserved"
			&& !hold.release_authorized
			&& !cancelRequested
			&& (!holdAttempt || (
				!holdAttempt.release_authorized
				&& holdAttempt.state === "reserved"
				&& !holdAttempt.uncertainty?.length
				&& !holdAttempt.clearance_eligibility?.evidence_problems?.length
			));
		return {
			kind: "unknown",
			daemon_state: "unavailable",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: isUnreportedLaunch
				? "Next step cannot be judged yet: launch is in progress and the daemon has not reported this hold yet; wait for the next pass"
				: "Next step cannot be judged: daemon has not reported this hold yet; wait for the next pass or restart the daemon",
			hold: holdRef,
		};
	}

	// Healthy running run suggests nothing.
	if (daemonHeldRun.kind === "healthy") {
		if (!cancelRequested) return undefined;
		return {
			kind: "wait",
			cancel_requested: cancelRequested,
			reason: cleanActionReason(daemonHeldRun.reason),
			hold: holdRef,
		};
	}

	// Unreleased attempts never suggest `cancel`.
	if (daemonHeldRun.kind === "proven_non_release") {
		return {
			kind: "wait",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: cleanActionReason(daemonHeldRun.retry_reason || daemonHeldRun.reason),
			hold: holdRef,
		};
	}
	if (daemonHeldRun.kind === "unproven_non_release" && !daemonHeldRun.clearance_eligible) {
		return {
			kind: "wait",
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: cleanActionReason(`Launch failed before release; waiting to prove non-release (${daemonHeldRun.retry_reason || daemonHeldRun.reason})`),
			hold: holdRef,
		};
	}

	// 3. Cancel a stuck released (and not already settled) run with known no cancel request.
	if (
		UUID_PATTERN.test(factoryId)
		&& daemonHeldRun.kind === "stuck"
		&& daemonHeldRun.release_authorized === true
		&& hold.release_authorized !== false
		&& daemonHeldRun.cancellation.intent === "none"
		&& daemonHeldRun.execution_settlement !== "settled"
	) {
		return {
			kind: "cancel",
			command: `pi-factory cancel ${factoryId}`,
			reason: cleanActionReason(daemonHeldRun.reason),
			hold: holdRef,
		};
	}

	// 4. Clear an eligible hold (bare command, no flags or values, with safety reminder).
	if (UUID_PATTERN.test(factoryId) && daemonHeldRun.clearance_eligible === true) {
		return {
			kind: "clear",
			command: `pi-factory clear ${factoryId}`,
			safety_reminder: CLEAR_SAFETY_REMINDER,
			...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
			reason: cleanActionReason(daemonHeldRun.clearance_reason || daemonHeldRun.reason),
			hold: holdRef,
		};
	}

	// 5. Otherwise state what is awaited.
	let waitReason: string;
	if (daemonHeldRun.kind === "cancelling") {
		waitReason = `Waiting for cancellation to settle (${daemonHeldRun.reason})`;
	} else if (daemonHeldRun.kind === "waiting_for_exit") {
		waitReason = `Waiting for live work to exit (${daemonHeldRun.reason})`;
	} else if (daemonHeldRun.kind === "unavailable") {
		waitReason = "Attempt evidence for the current hold is unavailable; inspect before acting";
	} else if (daemonHeldRun.cancellation.intent === "unknown") {
		waitReason = `Cancellation state is unknown; waiting for readable evidence (${daemonHeldRun.reason})`;
	} else {
		waitReason = daemonHeldRun.clearance_reason || daemonHeldRun.reason;
	}
	return {
		kind: "wait",
		...(cancelRequested ? { cancel_requested: cancelRequested } : {}),
		reason: cleanActionReason(waitReason),
		hold: holdRef,
	};
}

/** The status of one factory, with the entries of `uncertainty` that only say a node failed. */
export function readFactoryRunStatus(reader: ViewerReader, factoryId: string): { detail: StatusDetailResult; nodeFailures: ReadonlySet<string> } {
	const nodeFailures = new Set<string>();
	return { detail: readFactoryStatusDetail(reader, factoryId, undefined, nodeFailures), nodeFailures };
}

export function readFactoryStatusDetail(reader: ViewerReader, rawTarget: string, daemon?: DaemonStatusInfo, nodeFailures?: Set<string>): StatusDetailResult {
	const { blockedPaths } = reader;
	let factoryId: string;
	let factoryName: string;
	try {
		({ factoryId, factoryName } = resolveFactoryTarget(reader, rawTarget));
	} catch (error) {
		if (error instanceof FactoryStatusNotFoundError) {
			const token = validateToken(rawTarget, "factory_id");
			const damaged = reader
				.op({ action: "list", all: true, include_damaged: true })
				.filter(entry => Boolean(entry.deletion_error));
			const match = damaged.find(entry => entry.factory_id === token)
				?? (() => {
					const byName = damaged.filter(entry => entry.name === token);
					return byName.length === 1 ? byName[0] : undefined;
				})();
			if (match?.deletion_error) {
				// Orphan deletion rows have no row in `factories`; management is genuinely unknown.
				return damagedDetailResult({
					factory_id: match.factory_id,
					name: match.name,
					current_version: match.current_version,
					management: null,
					explanation: match.deletion_error,
				}, sanitizeDaemonInfo(daemon, blockedPaths, match.factory_id));
			}
		}
		throw error;
	}
	let ev: SharedFactoryEvidence;
	try {
		ev = collectFactoryEvidence(reader, factoryId, daemon);
	} catch (error) {
		const management = lookupKnownManagement(reader, factoryId);
		return damagedDetailResult({
			factory_id: factoryId,
			name: factoryName,
			current_version: "unknown",
			management,
			explanation: error instanceof Error ? error.message : String(error),
		}, sanitizeDaemonInfo(daemon, blockedPaths, factoryId));
	}
	for (const item of ev.nodeFailures) nodeFailures?.add(item);
	const deletion = projectViewerDeletion(ev.inspection.deletion ?? undefined, blockedPaths) ?? null;
	const controlError = ev.inspection.control_error ?? null;
	const currentError = ev.inspection.current_error ?? null;
	const graph = ev.live.graph;
	const nodes = graph.evidence === "available" ? graph.nodes : [];
	const factoryIdResolved = ev.inspection.factory.factory_id;
	const gate = evaluateDaemonControlGate({
		factoryId: factoryIdResolved,
		management: ev.inspection.factory.management,
		controlError,
		managerPid: ev.inspection.manager_pid ?? null,
		daemon,
	});
	const gatedAttention = applyDaemonRetryGate(ev.attention, {
		factoryId: factoryIdResolved,
		stopped: ev.inspection.stopped ?? null,
		managerPid: ev.inspection.manager_pid ?? null,
		daemon,
		blockedPaths,
	});
	const terminalAttention = rewriteTerminalAttentionHints(gatedAttention, {
		factoryId: factoryIdResolved,
		gate,
		daemon,
		managedByRun: ev.managedByRun,
	});
	const nextAction = resolveNextAction({
		factoryId: factoryIdResolved,
		inspection: ev.inspection,
		pendingRequests: ev.pendingRequests,
		attention: terminalAttention,
		daemon,
		blockedPaths,
		managedByRun: ev.managedByRun,
	});
	const detailHintMode: TerminalHintMode = ev.managedByRun || gate.isPiManaged ? "none" : gate.isDaemonManaging ? "daemon" : "non_pi";
	const safeDaemon = sanitizeDaemonInfo(daemon, blockedPaths, factoryIdResolved, () => detailHintMode);
	return {
		...(safeDaemon ? { daemon: safeDaemon } : {}),
		factory: {
			factory_id: factoryIdResolved,
			name: ev.inspection.factory.name,
			current_version: currentError ? "version uncertain" : ev.inspection.factory.current_version,
			management: ev.inspection.factory.management,
			stopped: ev.inspection.stopped ?? null,
			deleted: Boolean(ev.inspection.deleted),
			deletion,
			control_error: controlError,
			current_error: currentError,
			...(ev.managedByRun ? { managed_by_run: true } : {}),
		},
		state: ev.live.state,
		reason: ev.live.reason,
		needs_you: ev.needsYou,
		needs_you_items: ev.needsYouItems,
		uncertain: ev.uncertain,
		uncertainty: ev.uncertainty,
		summary: ev.summary,
		last_run: ev.lastRun,
		attention: terminalAttention,
		queue: ev.queue,
		live: ev.live,
		graph,
		nodes,
		pending_requests: ev.pendingRequests,
		request_errors: ev.requestErrors,
		node_errors: ev.nodeErrors,
		...(ev.nodeDiagnostics ? { node_diagnostics: ev.nodeDiagnostics } : {}),
		...(nextAction ? { next_action: nextAction } : {}),
	};
}

const VALID_GRAPH_NODE_STATES = new Set<GraphNodeState>([
	"pending",
	"waiting",
	"running",
	"succeeded",
	"partial",
	"failed",
	"blocked",
	"skipped",
	"cancelled",
	"needs_attention",
	"parked",
]);

function toGraphNodeState(status: string, parked?: boolean): GraphNodeState {
	if (parked) return "parked";
	return VALID_GRAPH_NODE_STATES.has(status as GraphNodeState) ? (status as GraphNodeState) : "needs_attention";
}

function toGraphEdgeState(state: string): GraphEdgeState {
	if (state === "fired" || state === "dead") return state;
	return "pending";
}

export function liveGraphToViewModel(live: LiveSnapshotResult): GraphViewModel | null {
	if (live.graph.evidence !== "available") return null;
	const { graph } = live;
	const inboundByNode = new Map<string, string[]>();
	const edgeStatesByNode = new Map<string, Record<string, GraphEdgeState>>();
	for (const edge of graph.edges) {
		if (edge.kind !== "dependency") continue;
		const inbound = inboundByNode.get(edge.to) ?? [];
		if (!inbound.includes(edge.from)) inbound.push(edge.from);
		inboundByNode.set(edge.to, inbound);
		const states = edgeStatesByNode.get(edge.to) ?? {};
		states[edge.from] = toGraphEdgeState(edge.state);
		edgeStatesByNode.set(edge.to, states);
	}
	const nodes: GraphViewNode[] = graph.nodes.map(node => {
		const loop = node.current_attempt.loop;
		const ladder = node.ladder;
		const edgeStates = edgeStatesByNode.get(node.id);
		return {
			id: node.id,
			inboundEdges: inboundByNode.get(node.id) ?? [],
			state: toGraphNodeState(node.status, node.parked),
			...(edgeStates ? { edgeStates } : {}),
			...(loop ? {
				loop: {
					attempt: loop.attempt,
					maxAttempts: loop.max_attempts,
					...(loop.last_verdict ? { lastVerdict: loop.last_verdict } : {}),
				},
			} : {}),
			...(ladder ? {
				ladder: {
					model: ladder.model,
					try: ladder.try_in_rung,
					rungTries: ladder.rung_tries,
					rung: ladder.rung,
					totalRungs: ladder.total_rungs,
				},
			} : {}),
		};
	});
	const runId = live.run && "run_id" in live.run ? live.run.run_id : undefined;
	const outcome = "outcome" in live && typeof live.outcome === "string" ? live.outcome : undefined;
	const pendingCount = nodes.filter(n => n.state === "pending" || n.state === "waiting").length;
	const errorCount = nodes.filter(n => n.state === "failed" || n.state === "needs_attention").length;
	return {
		mode: "live",
		...(runId ? { runId } : {}),
		topology: graph.topology,
		...(outcome ? { outcome } : {}),
		pendingCount,
		errorCount,
		nodes,
	};
}

export function formatNodeLine(node: LiveGraphNode, needsYouNodeIds?: ReadonlySet<string>): string {
	const state = node.parked
		? "parked"
		: needsYouNodeIds?.has(node.id) && (node.status === "needs_attention" || node.status === "waiting")
			? "needs you"
			: node.status;
	const extras: string[] = [];
	if (node.kind && node.kind !== "agent") extras.push(node.kind);
	if (node.ladder) {
		extras.push(`${stripTerminalControl(node.ladder.model)} rung ${node.ladder.rung}/${node.ladder.total_rungs} try ${node.ladder.try_in_rung}/${node.ladder.rung_tries}`);
	} else if (node.model) {
		extras.push(stripTerminalControl(node.model));
	}
	if (node.current_attempt.loop) {
		const loop = node.current_attempt.loop;
		extras.push(`loop ${loop.attempt}/${loop.max_attempts}${loop.last_verdict ? ` (${stripTerminalControl(loop.last_verdict)})` : ""}`);
	}
	if (node.current_attempt.waiting_on?.length) {
		extras.push(`waiting on ${node.current_attempt.waiting_on.map(stripTerminalControl).join(", ")}`);
	}
	const meta = extras.length > 0 ? ` [${extras.join(", ")}]` : "";
	const reason = node.reason ? ` — ${stripTerminalControl(node.reason)}` : "";
	return `  ${stripTerminalControl(node.id)}  ${state}${meta}${reason}`;
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

function formatLastRunTime(iso: string | null): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return stripTerminalControl(iso);
	const now = new Date();
	const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
	const sameDay = date.getFullYear() === now.getFullYear()
		&& date.getMonth() === now.getMonth()
		&& date.getDate() === now.getDate();
	if (sameDay) return hhmm;
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
}

export function lastRunMatchesSummaryRun(row: StatusFactoryRow): boolean {
	return isLastRunSummary(row.last_run)
		&& row.run_attempt_id !== null
		&& row.last_run.attempt_id === row.run_attempt_id;
}

export function formatLastRunLine(lastRun: LastRunValue): string {
	if (!lastRun) return "Last run: none";
	if (lastRun.state === "unknown") return "Last run: unknown";
	const ref = stripTerminalControl(lastRun.reference);
	const time = formatLastRunTime(lastRun.ended_at);
	const details = [ref, ...(time ? [time] : [])].join(", ");
	const restart = lastRun.restart_pending
		? (lastRun.restart_seq !== undefined && lastRun.max_restarts !== undefined
			? ` — restart pending (${lastRun.restart_seq}/${lastRun.max_restarts})`
			: " — restart pending")
		: "";
	if (lastRun.state === "cleared") {
		return `Last run: CLEARED (${details})${restart}`;
	}
	const outcome = stripTerminalControl(lastRun.outcome ?? "uncertain").toUpperCase();
	return `Last run: ${outcome} (${details})${restart}`;
}

export function formatLastRunShortWord(lastRun: LastRunSummary | LastRunUnknown): string {
	if (lastRun.state === "unknown") return "unknown";
	const word = lastRun.state === "cleared" ? "cleared" : stripTerminalControl(lastRun.outcome ?? "uncertain");
	return lastRun.restart_pending ? `${word} (restart pending)` : word;
}

export function formatFactoryEndedWord(row: StatusFactoryRow): string | null {
	if (row.summary.evidence === "available" && row.summary.state === "ended") {
		if (isLastRunSummary(row.last_run) && row.last_run.state === "cleared" && lastRunMatchesSummaryRun(row)) {
			return "cleared";
		}
		if (row.summary.outcome) return stripTerminalControl(row.summary.outcome);
	}
	if (isLastRunSummary(row.last_run)) {
		return row.last_run.state === "cleared" ? "cleared" : stripTerminalControl(row.last_run.outcome ?? "uncertain");
	}
	return null;
}

export function formatFactoryStateLabel(row: StatusFactoryRow): string {
	if (row.summary.evidence === "unavailable") return "uncertain";
	const { state, progress } = row.summary;
	let label = state;
	if (state === "running" && progress) label = `running (${progress.finished}/${progress.total})`;
	else if (state === "ended") {
		const word = formatFactoryEndedWord(row);
		if (word) {
			const restartSuffix = isLastRunSummary(row.last_run) && row.last_run.restart_pending && lastRunMatchesSummaryRun(row)
				? ", restart pending"
				: "";
			label = `ended (${word}${restartSuffix})`;
		}
	}
	const tags: string[] = [];
	if (row.needs_you) tags.push("[needs you]");
	if (row.uncertain && state !== "uncertain") tags.push("[uncertain]");
	return tags.length > 0 ? `${label} ${tags.join(" ")}` : label;
}

function formatTakeoverFailureLine(failure: DaemonTakeoverFailure): string {
	const who = failure.factory_name && failure.factory_id
		? `${stripTerminalControl(failure.factory_name)} (${stripTerminalControl(failure.factory_id)})`
		: failure.factory_id
			? stripTerminalControl(failure.factory_id)
			: "daemon members";
	return `  Takeover refused: ${who} — ${stripTerminalControl(failure.reason)}`;
}

export function formatTakeoverFailureLines(daemon: DaemonStatusInfo | undefined, factoryId?: string): string[] {
	return (daemon?.takeover_failures ?? [])
		.filter(failure => factoryId === undefined || !failure.factory_id || failure.factory_id === factoryId)
		.map(formatTakeoverFailureLine);
}

export function takeoverRefusedFactoryIds(daemon: DaemonStatusInfo | undefined): Set<string> {
	return new Set((daemon?.takeover_failures ?? []).flatMap(failure => failure.factory_id ? [failure.factory_id] : []));
}

const VALID_HELD_RUN_KINDS = new Set<DaemonHeldRunKind>([
	"healthy",
	"cancelling",
	"waiting_for_exit",
	"unproven_non_release",
	"proven_non_release",
	"stuck",
	"unavailable",
]);
const VALID_SETTLEMENT_STATES = new Set<DaemonHeldRunSettlementState>(["settled", "unsettled", "unknown"]);
const VALID_CANCEL_INTENTS = new Set<DaemonHeldRunCancelIntent>(["none", "requested", "unknown"]);

function sanitizeHeldRun(
	entry: DaemonHeldRun,
	blockedPaths: readonly string[],
	hintMode: TerminalHintMode = "none",
): DaemonHeldRun | undefined {
	if (!VALID_HELD_RUN_KINDS.has(entry.kind)) return undefined;
	if (!VALID_SETTLEMENT_STATES.has(entry.execution_settlement)) return undefined;
	if (!entry.cancellation || !VALID_CANCEL_INTENTS.has(entry.cancellation.intent)) return undefined;
	if (typeof entry.clearance_eligible !== "boolean") return undefined;
	const factory_id = stripTerminalControl(entry.factory_id);
	const input_id = stripTerminalControl(entry.input_id);
	const attempt_id = stripTerminalControl(entry.attempt_id);
	const task_id = stripTerminalControl(entry.task_id);
	const state = stripTerminalControl(entry.state);
	if (!factory_id || !input_id || !attempt_id || !task_id || !state) return undefined;
	const factory_name = entry.factory_name ? stripTerminalControl(sanitizeOperatorText(entry.factory_name, 128, blockedPaths)) : undefined;
	const reason = stripTerminalControl(sanitizeOperatorText(rewriteTerminalHintText(entry.reason, hintMode), 512, blockedPaths)) || "capacity is held";
	const requested_at = entry.cancellation.intent === "requested" && typeof entry.cancellation.requested_at === "string" && entry.cancellation.requested_at.trim()
		? stripTerminalControl(entry.cancellation.requested_at).slice(0, 64)
		: undefined;
	const clearance_reason = entry.clearance_reason
		? stripTerminalControl(sanitizeOperatorText(rewriteTerminalHintText(entry.clearance_reason, hintMode), 512, blockedPaths))
		: undefined;
	const retry_reason = entry.retry_reason
		? stripTerminalControl(sanitizeOperatorText(rewriteTerminalHintText(entry.retry_reason, hintMode), 512, blockedPaths))
		: undefined;
	return {
		factory_id,
		...(factory_name ? { factory_name } : {}),
		input_id,
		attempt_id,
		task_id,
		state,
		...(typeof entry.release_authorized === "boolean" ? { release_authorized: entry.release_authorized } : {}),
		kind: entry.kind,
		execution_settlement: entry.execution_settlement,
		reason,
		cancellation: {
			intent: entry.cancellation.intent,
			...(requested_at ? { requested_at } : {}),
		},
		clearance_eligible: entry.clearance_eligible,
		...(clearance_reason ? { clearance_reason } : {}),
		...(typeof entry.retry_eligible === "boolean" ? { retry_eligible: entry.retry_eligible } : {}),
		...(retry_reason ? { retry_reason } : {}),
		...(entry.replaces_pending_restart === true ? { replaces_pending_restart: true } : {}),
	};
}

function sanitizeDaemonInfo(
	daemon: DaemonStatusInfo | undefined,
	blockedPaths: readonly string[],
	factoryId?: string,
	hintModeFor?: (id: string) => TerminalHintMode,
): DaemonStatusInfo | undefined {
	if (!daemon) return undefined;
	const hasAdvance = Boolean(daemon.advance_errors?.length);
	const hasHeld = Array.isArray(daemon.held_runs);
	if (!hasAdvance && !hasHeld) return daemon;
	if (!daemon.running) {
		const { advance_errors: _dropAdv, held_runs: _dropHeld, ...rest } = daemon;
		return rest;
	}
	const { advance_errors: _rawAdv, held_runs: _rawHeld, ...base } = daemon;
	let advance_errors: DaemonAdvanceError[] | undefined;
	if (hasAdvance) {
		const filtered = factoryId === undefined
			? daemon.advance_errors!
			: daemon.advance_errors!.filter(entry => entry.factory_id === factoryId);
		if (filtered.length > 0) {
			advance_errors = filtered.map(entry => ({
				factory_id: entry.factory_id,
				...(entry.factory_name ? { factory_name: sanitizeOperatorText(entry.factory_name, 128, blockedPaths) } : {}),
				phase: entry.phase === "launch" ? "launch" : "advance",
				reason: sanitizeOperatorText(entry.reason, 512, blockedPaths) || "advance failed",
			}));
		}
	}
	let held_runs: DaemonHeldRun[] | undefined;
	if (hasHeld) {
		const filtered = factoryId === undefined
			? daemon.held_runs!
			: daemon.held_runs!.filter(entry => entry.factory_id === factoryId);
		const sanitized = filtered.flatMap(entry => {
			const clean = sanitizeHeldRun(entry, blockedPaths, hintModeFor?.(entry.factory_id) ?? "none");
			return clean ? [clean] : [];
		});
		if (sanitized.length > 0) {
			held_runs = sanitized;
		}
	}
	return {
		...base,
		...(advance_errors ? { advance_errors } : {}),
		...(held_runs ? { held_runs } : {}),
	};
}

export function formatAdvanceErrorMarker(phase: DaemonAdvanceErrorPhase): string {
	return phase === "launch" ? "[launch could not start]" : "[advance failed]";
}

function formatAdvanceErrorLine(error: DaemonAdvanceError): string {
	const who = error.factory_name
		? `${stripTerminalControl(error.factory_name)} (${stripTerminalControl(error.factory_id)})`
		: stripTerminalControl(error.factory_id);
	const label = error.phase === "launch" ? "Launch could not start" : "Automatic advance failed";
	return `  ${label}: ${who} — ${stripTerminalControl(error.reason)}`;
}

export function formatAdvanceErrorLines(daemon: DaemonStatusInfo | undefined, factoryId?: string): string[] {
	if (!daemon?.running) return [];
	return (daemon.advance_errors ?? [])
		.filter(error => factoryId === undefined || error.factory_id === factoryId)
		.map(formatAdvanceErrorLine);
}

export function advanceErrorPhasesByFactoryId(daemon: DaemonStatusInfo | undefined): Map<string, DaemonAdvanceErrorPhase> {
	const map = new Map<string, DaemonAdvanceErrorPhase>();
	if (!daemon?.running) return map;
	for (const error of daemon.advance_errors ?? []) {
		map.set(error.factory_id, error.phase === "launch" ? "launch" : "advance");
	}
	return map;
}

export function formatDaemonStatusLine(daemon: DaemonStatusInfo): string {
	if (daemon.running) {
		return daemon.pid !== undefined ? `Daemon: running (pid ${daemon.pid})` : "Daemon: running";
	}
	return daemon.error ? `Daemon: down (${stripTerminalControl(daemon.error)})` : "Daemon: down";
}
