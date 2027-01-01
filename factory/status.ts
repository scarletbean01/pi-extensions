import {
	renderGraph,
	type GraphEdgeState,
	type GraphNodeState,
	type GraphViewModel,
	type GraphViewNode,
} from "../bootstrap/graph-view.ts";
import { readCancelRecordSafe, readRunCancelRecordSafe } from "../bootstrap/cancellation.ts";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { resolveFactoryStatePath, type DaemonAdvanceError, type DaemonAdvanceErrorPhase, type DaemonStatusInfo, type DaemonTakeoverFailure } from "./daemon.ts";
import { type Inspection, type ReleasedFactoryRun } from "./operations.ts";
import { isManagedByRun } from "./run-manager.ts";
import { validateToken } from "./storage.ts";
import { buildQueueView, deriveRunOutcome, formatQueueTable, type QueueView } from "./queue.ts";
import { type ResolvedNodeObservation } from "./viewer/attempt-resolution.ts";
import { liveSnapshot } from "./viewer/live.ts";
import { queueSnapshot } from "./viewer/queue.ts";
import { projectViewerDeletion, sanitizeOperatorText, type ViewerDeletionSummary } from "./viewer/sanitize.ts";
import { createViewerReader } from "./viewer/server.ts";
import { factoryAttention, factorySummary, unavailableSummary, type FactorySummary, type SharedAttentionItem, type SharedAttentionSummary } from "./viewer/summary.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;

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
): string[] {
	if (live.graph.evidence !== "available") return [];
	const errors: string[] = [];
	for (const node of live.graph.nodes) {
		if (isNodeEvidenceError(node, observations?.get(node.id))) {
			const detail = node.reason
				?? (isAbsentValue(node.current_attempt.attempt_id)
					? node.current_attempt.attempt_id.explanation
					: "Node evidence is missing, damaged or contradictory.");
			errors.push(`Node ${node.id}: ${detail}`);
			if (isNodeFailure(observations?.get(node.id))) failures?.add(errors.at(-1)!);
		}
	}
	return errors;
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
			if (synthesizedAttention.length === 0) {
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

	return {
		attention,
		summary: nextSummary,
		needsYou: needsYouItems.length > 0,
		needsYouItems,
	};
}

function collectFactoryEvidence(reader: ViewerReader, factoryId: string, daemon?: DaemonStatusInfo): SharedFactoryEvidence {
	const { blockedPaths } = reader;
	const { inspection, releases } = reader.inspectLive(factoryId);
	const queue = buildQueueView(inspection, false);
	let runObservations: ReadonlyMap<string, ResolvedNodeObservation> | undefined;
	const live = liveSnapshot(inspection, releases, blockedPaths, resolved => {
		runObservations = resolved.observations;
	});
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
	const nodeErrors = collectNodeEvidenceErrors(live, runObservations, nodeFailures);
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
				...(ev.managedByRun ? { managed_by_run: true } : {}),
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

	const safeDaemon = sanitizeDaemonInfo(daemon, blockedPaths);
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
	const safeDaemon = sanitizeDaemonInfo(daemon, blockedPaths, ev.inspection.factory.factory_id);
	return {
		...(safeDaemon ? { daemon: safeDaemon } : {}),
		factory: {
			factory_id: ev.inspection.factory.factory_id,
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
		attention: applyDaemonRetryGate(ev.attention, {
			factoryId: ev.inspection.factory.factory_id,
			stopped: ev.inspection.stopped ?? null,
			managerPid: ev.inspection.manager_pid ?? null,
			daemon,
			blockedPaths,
		}),
		queue: ev.queue,
		live: ev.live,
		graph,
		nodes,
		pending_requests: ev.pendingRequests,
		request_errors: ev.requestErrors,
		node_errors: ev.nodeErrors,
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

function formatManagementLabel(management: FactoryManagement): string {
	return management ?? "unknown";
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

function sanitizeDaemonInfo(
	daemon: DaemonStatusInfo | undefined,
	blockedPaths: readonly string[],
	factoryId?: string,
): DaemonStatusInfo | undefined {
	if (!daemon) return undefined;
	if (!daemon.advance_errors?.length) return daemon;
	if (!daemon.running) {
		const { advance_errors: _drop, ...rest } = daemon;
		return rest;
	}
	const filtered = factoryId === undefined
		? daemon.advance_errors
		: daemon.advance_errors.filter(entry => entry.factory_id === factoryId);
	if (filtered.length === 0) {
		const { advance_errors: _drop, ...rest } = daemon;
		return rest;
	}
	const advance_errors: DaemonAdvanceError[] = filtered.map(entry => ({
		factory_id: entry.factory_id,
		...(entry.factory_name ? { factory_name: sanitizeOperatorText(entry.factory_name, 128, blockedPaths) } : {}),
		phase: entry.phase === "launch" ? "launch" : "advance",
		reason: sanitizeOperatorText(entry.reason, 512, blockedPaths) || "advance failed",
	}));
	return { ...daemon, advance_errors };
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

export function formatStatusList(result: StatusListResult, options: { all?: boolean; daemonStartAdvice?: string } = {}): string {
	const showDeleted = options.all === true;
	const visibleDeleted = showDeleted ? result.deleted : [];
	const takeoverFailureIds = takeoverRefusedFactoryIds(result.daemon);
	const advanceErrorPhases = advanceErrorPhasesByFactoryId(result.daemon);
	// A run needs no daemon. Keep the advice only while some other managed factory could still use one.
	const daemonUnneeded = result.factories.some(row => row.managed_by_run)
		&& result.factories.every(row => row.managed_by_run || row.management !== "managed");
	const header = result.daemon
		? [
			formatDaemonStatusLine(result.daemon),
			...(!result.daemon.running && !daemonUnneeded && options.daemonStartAdvice ? [options.daemonStartAdvice] : []),
			...formatTakeoverFailureLines(result.daemon),
			...formatAdvanceErrorLines(result.daemon),
		]
		: [];
	if (result.factories.length === 0 && result.damaged.length === 0 && visibleDeleted.length === 0) {
		if (result.deleted.length > 0) {
			return [...header, `No active factories published (${result.deleted.length} deleted; pass --all to show).`].join("\n");
		}
		return [...header, "No factories published."].join("\n");
	}
	const lines: string[] = [...header];
	for (const row of result.factories) {
		const baseMgmt = formatManagementLabel(row.management);
		const mgmtBase = row.control_error
			? "control uncertain"
			: row.stopped === true
				? `${baseMgmt} [stopped]`
				: baseMgmt;
		const mgmt = takeoverFailureIds.has(row.factory_id) ? `${mgmtBase} [takeover refused]` : mgmtBase;
		const baseStateLabel = formatFactoryStateLabel(row);
		const advanceErrorPhase = advanceErrorPhases.get(row.factory_id);
		const stateLabel = advanceErrorPhase ? `${baseStateLabel} ${formatAdvanceErrorMarker(advanceErrorPhase)}` : baseStateLabel;
		const lastRunLabel = row.summary.evidence === "available" && row.summary.state !== "ended" && row.last_run
			? `  last=${formatLastRunShortWord(row.last_run)}`
			: "";
		const queueLabel = row.summary.evidence === "available" ? `queue=${row.summary.queue_depth}` : "queue=?";
		const attnLabel = row.summary.evidence === "available" ? `attention=${row.summary.attention_count}` : "attention=?";
		const noteText = row.uncertainty.length > 0
			? row.uncertainty.join("; ")
			: row.summary.evidence === "unavailable"
				? row.summary.explanation
				: row.needs_you_reason
					? row.needs_you_reason
					: row.summary.reason ?? "";
		const note = noteText ? ` — ${stripTerminalControl(noteText)}` : "";
		lines.push(`${stripTerminalControl(row.name)} (${row.factory_id})  ${stripTerminalControl(row.current_version)}  ${mgmt}  ${stateLabel}${lastRunLabel}  ${queueLabel}  ${attnLabel}${note}`);
	}
	for (const row of result.damaged) {
		lines.push(`${stripTerminalControl(row.name)} (${row.factory_id})  ${stripTerminalControl(row.current_version)}  damaged/uncertain — ${stripTerminalControl(row.explanation)}`);
	}
	for (const row of visibleDeleted) {
		const when = row.deletion?.deleted_at ? ` — deleted at ${stripTerminalControl(row.deletion.deleted_at)}` : "";
		lines.push(`${stripTerminalControl(row.name)} (${row.factory_id})  ${stripTerminalControl(row.current_version)}  deleted${when}`);
	}
	return lines.join("\n");
}

function formatAttentionItem(item: StatusAttentionItem): string {
	const refs: string[] = [];
	if (item.requestId) refs.push(`request=${stripTerminalControl(item.requestId)}`);
	if (item.proposalId) refs.push(`proposal=${stripTerminalControl(item.proposalId)}`);
	if (item.inputId) refs.push(`input=${stripTerminalControl(item.inputId)}`);
	if (item.attemptId) refs.push(`attempt=${stripTerminalControl(item.attemptId)}`);
	const suffix = refs.length > 0 ? ` [${refs.join(", ")}]` : "";
	const ref = item.reference ?? item.linkReference;
	const refPrefix = ref ? `${stripTerminalControl(ref)} ` : "";
	const retryPrefix = item.retryCommand ? ` — retry: ${stripTerminalControl(item.retryCommand)}` : "";
	switch (item.source) {
		case "blocked": {
			const kind = stripTerminalControl(item.blockingKind ?? "blocked");
			const reason = item.reason ? `: ${stripTerminalControl(item.reason)}` : "";
			return `  - Blocked head: ${refPrefix}(${kind}${reason})${suffix}`;
		}
		case "request": {
			if (item.requestState === "awaiting_answer" && item.nodeId && item.question) {
				const action = item.respondCommand
					? ` — respond: ${stripTerminalControl(item.respondCommand)}`
					: item.reason
						? ` — ${stripTerminalControl(item.reason)}`
						: item.whereToLook
							? ` — ${stripTerminalControl(item.whereToLook)}`
							: "";
				return `  - ${stripTerminalControl(item.nodeId)} needs you: ${stripTerminalControl(item.question)}${action}${suffix}`;
			}
			if (item.requestState === "awaiting_consumption") {
				const who = item.nodeId ? `${stripTerminalControl(item.nodeId)}: ` : "";
				const note = item.reason ? stripTerminalControl(item.reason) : "answer recorded, not yet consumed";
				const where = item.whereToLook ? `. Look in ${stripTerminalControl(item.whereToLook)}` : "";
				return `  - Direction request (awaiting_consumption) — ${who}${note}${where}${suffix}`;
			}
			const st = item.requestState ? stripTerminalControl(item.requestState) : "awaiting_answer";
			return `  - Direction request (${st})${suffix}`;
		}
		case "needs_you": {
			const who = item.nodeId ? `${stripTerminalControl(item.nodeId)} needs you` : "Needs you";
			const why = item.reason ? `: ${stripTerminalControl(item.reason)}` : "";
			const where = item.whereToLook ? `. Look in ${stripTerminalControl(item.whereToLook)}` : "";
			return `  - ${who}${why} (no pending request)${where}${suffix}`;
		}
		case "proposal":
			return `  - Constraint proposal awaiting review${suffix}`;
		case "failed_run": {
			const reason = item.reason ? ` — ${stripTerminalControl(item.reason)}` : "";
			return `  - Failed run${refPrefix ? `: ${refPrefix.trim()}` : ""}${retryPrefix}${reason}${suffix}`;
		}
		case "result":
			return `  - Recent ${stripTerminalControl(item.outcome ?? "result")}${refPrefix ? `: ${refPrefix.trim()}` : ""}${suffix}`;
		case "pending_restart": {
			const seq = item.restartSeq !== null && item.restartSeq !== undefined && item.maxRestarts !== null && item.maxRestarts !== undefined
				? ` ${item.restartSeq}/${item.maxRestarts}`
				: "";
			const rem = item.remainingRestarts !== null && item.remainingRestarts !== undefined
				? ` (${item.remainingRestarts} left)`
				: "";
			const stopped = item.stopped ? " [stopped]" : "";
			const reason = item.reason ? `: ${stripTerminalControl(item.reason)}` : "";
			return `  - Pending restart${seq}${rem}${stopped}${retryPrefix}${reason}${suffix}`;
		}
		case "restart_skipped": {
			const reason = item.reason ? `: ${stripTerminalControl(item.reason)}` : "";
			return `  - Restart skipped${retryPrefix}${reason}${suffix}`;
		}
		case "restart_exhausted": {
			const used = item.usedRestarts !== null && item.usedRestarts !== undefined && item.maxRestarts !== null && item.maxRestarts !== undefined
				? ` (${item.usedRestarts}/${item.maxRestarts})`
				: "";
			const reason = item.reason ? `: ${stripTerminalControl(item.reason)}` : "";
			return `  - Restart limit exhausted${used}${retryPrefix}${reason}${suffix}`;
		}
		case "previous_report_unavailable": {
			const reason = item.reason ? `: ${stripTerminalControl(item.reason)}` : "";
			return `  - Previous run report unavailable${reason}${suffix}`;
		}
		case "uncertain":
			return "  - Unconfirmed evidence";
		default:
			return `  - ${stripTerminalControl(item.source)}${item.reason ? `: ${stripTerminalControl(item.reason)}` : ""}${suffix}`;
	}
}

export function formatAttentionLines(detail: StatusDetailResult): string[] {
	const attention = detail.attention;
	if (!attention || attention.deleted || !attention.readable || attention.total === 0) return [];
	const lines: string[] = [`Attention (${attention.total}):`];
	for (const item of attention.items) {
		lines.push(formatAttentionItem(item));
	}
	if (attention.total > attention.items.length) {
		lines.push(`  - ...and ${attention.total - attention.items.length} more item(s)`);
	}
	return lines;
}

export function formatStatusDetail(detail: StatusDetailResult, width = 100, options: { daemonStartAdvice?: string } = {}): string {
	const f = detail.factory;
	const mgmt = f.control_error
		? "control uncertain"
		: f.deleted
			? (f.deletion?.deleted_at ? `deleted at ${stripTerminalControl(f.deletion.deleted_at)}` : "deleted")
			: formatManagementLabel(f.management);
	const stopped = f.stopped === true ? "stopped" : f.stopped === false ? "active" : "unknown";
	const rawState = stripTerminalControl(detail.state);
	const stateTags: string[] = [];
	if (detail.needs_you) stateTags.push("[needs you]");
	if (detail.uncertain && detail.state !== "uncertain") stateTags.push("[uncertain]");
	const stateLabel = stateTags.length > 0 ? `${rawState} ${stateTags.join(" ")}` : rawState;
	const needsYouNodeIds = new Set(detail.needs_you_items.flatMap(item => item.node_id ? [item.node_id] : []));
	const lines: string[] = [
		...(detail.daemon ? [formatDaemonStatusLine(detail.daemon)] : []),
		...(detail.daemon && !detail.daemon.running && !f.managed_by_run && options.daemonStartAdvice ? [options.daemonStartAdvice] : []),
		...formatTakeoverFailureLines(detail.daemon, f.factory_id),
		...formatAdvanceErrorLines(detail.daemon, f.factory_id),
		`Factory: ${stripTerminalControl(f.name)} (${f.factory_id})`,
		`Version: ${stripTerminalControl(f.current_version)}  Management: ${mgmt}  Stopped: ${stopped}  State: ${stateLabel}`,
		formatLastRunLine(detail.last_run),
		`Reason: ${stripTerminalControl(detail.reason)}`,
	];
	if (detail.uncertainty.length > 0) {
		lines.push("", `UNCERTAIN / DAMAGED EVIDENCE: ${detail.uncertainty.map(stripTerminalControl).join("; ")}`);
	}
	const attentionLines = formatAttentionLines(detail);
	if (attentionLines.length > 0) {
		lines.push("", ...attentionLines);
	}
	if (detail.queue) {
		lines.push("", "Queue:", formatQueueTable(detail.queue));
	}
	if (detail.graph.evidence === "available") {
		if (detail.live) {
			const model = liveGraphToViewModel(detail.live);
			if (model) {
				lines.push("", "Run graph:", renderGraph(model, width));
			}
		}
		if (detail.nodes.length > 0) {
			lines.push("", "Nodes:", ...detail.nodes.map(node => formatNodeLine(node, needsYouNodeIds)));
		}
	} else {
		const label = detail.graph.evidence === "unavailable" ? "evidence unavailable" : "not applicable";
		lines.push("", `Run graph: ${label} — ${stripTerminalControl(detail.graph.explanation)}`);
	}
	if (detail.pending_requests.length > 0) {
		lines.push("", "Pending direction requests:");
		for (const req of detail.pending_requests) {
			lines.push(`  ${stripTerminalControl(req.request_id)} (node ${stripTerminalControl(req.node_id)}, attempt ${stripTerminalControl(req.node_attempt_id)})`);
			lines.push(`    Question: ${stripTerminalControl(req.question)}`);
			if (req.reason) lines.push(`    Reason: ${stripTerminalControl(req.reason)}`);
			if (req.evidence.length > 0) {
				lines.push("    Evidence:");
				for (const entry of req.evidence) lines.push(`      - ${stripTerminalControl(entry)}`);
			}
			lines.push("    Choices:");
			for (const choice of req.choices) {
				const route = choice.route ? ` -> ${choice.route}` : "";
				lines.push(`      - ${stripTerminalControl(choice.choice_id)}: ${stripTerminalControl(choice.label)}${route}`);
			}
			if (req.recommendation) {
				const why = req.recommendation.rationale ? ` — ${stripTerminalControl(req.recommendation.rationale)}` : "";
				lines.push(`    Recommended: ${stripTerminalControl(req.recommendation.choice_id)}${why}`);
			}
			if (req.exhaustion) {
				lines.push(`    Exhaustion: blocked_by=${JSON.stringify(req.exhaustion.blocked_by)} on_exhausted=${req.exhaustion.on_exhausted}`);
			}
		}
	}
	return lines.join("\n");
}
