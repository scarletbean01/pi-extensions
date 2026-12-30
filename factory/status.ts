import {
	renderGraph,
	type GraphEdgeState,
	type GraphNodeState,
	type GraphViewModel,
	type GraphViewNode,
} from "../bootstrap/graph-view.ts";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { defaultFactoryStorePath, type Inspection, type ReleasedFactoryRun } from "./operations.ts";
import { validateToken } from "./storage.ts";
import { buildQueueView, formatQueueTable, type QueueView } from "./queue.ts";
import { liveSnapshot } from "./viewer/live.ts";
import { collectRequestBlockedPaths } from "./viewer/requests.ts";
import { projectViewerDeletion, sanitizeOperatorText, type ViewerDeletionSummary } from "./viewer/sanitize.ts";
import { createViewerReader } from "./viewer/server.ts";
import { factorySummary, unavailableSummary, type FactorySummary } from "./viewer/summary.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ViewerReader = ReturnType<typeof createViewerReader>;
export type LiveSnapshotResult = ReturnType<typeof liveSnapshot>;
export type LiveGraphResult = LiveSnapshotResult["graph"];
export type LiveGraphNode = Extract<LiveGraphResult, { evidence: "available" }>["nodes"][number];

export interface StatusFactoryRow {
	factory_id: string;
	name: string;
	current_version: string;
	management: "managed" | "unmanaged";
	stopped: boolean | null;
	uncertain: boolean;
	control_error: string | null;
	current_error: string | null;
	summary: FactorySummary;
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
	factory: {
		factory_id: string;
		name: string;
		current_version: string;
		management: "managed" | "unmanaged";
		stopped: boolean | null;
		deleted: boolean;
		deletion: ViewerDeletionSummary | null;
		control_error: string | null;
		current_error: string | null;
	};
	state: string;
	reason: string;
	evidence?: "unavailable";
	status?: "uncertain";
	damaged?: true;
	uncertain: boolean;
	uncertainty: string[];
	summary: FactorySummary | null;
	queue: QueueView | null;
	live: LiveSnapshotResult | null;
	graph: LiveGraphResult;
	nodes: LiveGraphNode[];
	pending_requests: StatusPendingRequest[];
	request_errors: string[];
}

export class FactoryStatusNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FactoryStatusNotFoundError";
	}
}

export function resolveFactoryStatePath(env: NodeJS.ProcessEnv = process.env): string {
	if (env.FACTORY_STATE_PATH !== undefined) {
		if (!env.FACTORY_STATE_PATH.trim()) {
			throw new Error("FACTORY_STATE_PATH cannot be empty.");
		}
		return env.FACTORY_STATE_PATH;
	}
	return defaultFactoryStorePath(env);
}

function sanitizeLine(value: string, blockedPaths: readonly string[], maxLen = 256): string {
	return sanitizeOperatorText(value, maxLen, blockedPaths);
}

function resolveFactoryTarget(reader: ViewerReader, rawToken: string): { factoryId: string; factoryName: string } {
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

export function readFactoryStatusList(reader: ViewerReader): StatusListResult {
	const all = reader.op({ action: "list", all: true, include_damaged: true });
	const { blockedPaths } = reader;
	const factories: StatusFactoryRow[] = [];
	const damaged: StatusDamagedRow[] = [];
	const deleted: StatusDeletedRow[] = [];

	for (const entry of all) {
		if (entry.deletion_error) {
			damaged.push({
				factory_id: entry.factory_id,
				name: sanitizeLine(entry.name, blockedPaths, 128),
				current_version: entry.current_version,
				evidence: "unavailable",
				status: "uncertain",
				damaged: true,
				explanation: sanitizeLine(entry.deletion_error, blockedPaths, 256),
			});
			continue;
		}
		if (entry.deleted) {
			const deletion = projectViewerDeletion(entry.deletion, blockedPaths);
			deleted.push({
				factory_id: entry.factory_id,
				name: sanitizeLine(entry.name, blockedPaths, 128),
				current_version: entry.current_version,
				management: entry.management,
				deleted: true,
				...(deletion ? { deletion } : {}),
			});
			continue;
		}
		let inspection: Inspection | undefined;
		let releases: ReleasedFactoryRun[] = [];
		let summary: FactorySummary;
		try {
			({ inspection, releases } = reader.inspectLive(entry.factory_id));
			summary = factorySummary(inspection, releases, entry.factory_id, blockedPaths);
		} catch (error) {
			const msg = sanitizeLine(error instanceof Error ? error.message : String(error), blockedPaths, 256);
			summary = unavailableSummary(`This factory's summary could not be read: ${msg}`);
		}
		const controlError = inspection?.control_error
			? sanitizeLine(inspection.control_error, blockedPaths, 256)
			: null;
		const currentError = inspection?.current_error
			? sanitizeLine(inspection.current_error, blockedPaths, 256)
			: null;
		const uncertain = summary.evidence === "unavailable"
			|| summary.state === "uncertain"
			|| Boolean(inspection?.uncertainty.length || controlError || currentError);
		factories.push({
			factory_id: entry.factory_id,
			name: sanitizeLine(entry.name, blockedPaths, 128),
			current_version: currentError ? "version uncertain" : entry.current_version,
			management: entry.management,
			stopped: inspection?.stopped ?? null,
			uncertain,
			control_error: controlError,
			current_error: currentError,
			summary,
		});
	}

	return { factories, damaged, deleted };
}

function damagedDetailResult(
	entry: { factory_id: string; name: string; current_version: string; management?: "managed" | "unmanaged"; explanation: string },
): StatusDetailResult {
	return {
		factory: {
			factory_id: entry.factory_id,
			name: entry.name,
			current_version: entry.current_version,
			management: entry.management ?? "unmanaged",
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
		uncertain: true,
		uncertainty: [entry.explanation],
		summary: null,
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
	};
}

export function readFactoryStatusDetail(reader: ViewerReader, rawTarget: string): StatusDetailResult {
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
				return damagedDetailResult({
					factory_id: match.factory_id,
					name: sanitizeLine(match.name, blockedPaths, 128),
					current_version: match.current_version,
					management: match.management,
					explanation: sanitizeLine(match.deletion_error, blockedPaths, 256),
				});
			}
		}
		throw error;
	}
	let inspection: Inspection;
	let releases: ReleasedFactoryRun[];
	try {
		({ inspection, releases } = reader.inspectLive(factoryId));
	} catch (error) {
		return damagedDetailResult({
			factory_id: factoryId,
			name: sanitizeLine(factoryName, blockedPaths, 128),
			current_version: "unknown",
			explanation: sanitizeLine(error instanceof Error ? error.message : String(error), blockedPaths, 256),
		});
	}
	const queue = buildQueueView(inspection, false);
	const live = liveSnapshot(inspection, releases, blockedPaths);
	let summary: FactorySummary | null = null;
	if (!inspection.deleted) {
		try {
			summary = factorySummary(inspection, releases, factoryId, blockedPaths);
		} catch (error) {
			const msg = sanitizeLine(error instanceof Error ? error.message : String(error), blockedPaths, 256);
			summary = unavailableSummary(`This factory's summary could not be read: ${msg}`);
		}
	}
	const deletion = projectViewerDeletion(inspection.deletion ?? undefined, blockedPaths) ?? null;
	const controlError = inspection.control_error ? sanitizeLine(inspection.control_error, blockedPaths, 256) : null;
	const currentError = inspection.current_error ? sanitizeLine(inspection.current_error, blockedPaths, 256) : null;
	const pendingRequests: StatusPendingRequest[] = [];
	const requestErrors: string[] = [];
	if (inspection.request_evidence_error) {
		requestErrors.push(sanitizeLine(inspection.request_evidence_error, blockedPaths, 256));
	}
	try {
		const requests = reader.op({ action: "requests", factory_id: factoryId });
		const perAttemptBlocked = requests.length > 0
			? collectRequestBlockedPaths(reader.statePath, reader.indexRoot, factoryId, requests)
			: undefined;
		for (const item of requests) {
			const extra = perAttemptBlocked?.get(item.attempt_id || item.task_id) ?? [];
			const itemBlocked = extra.length > 0 ? [...blockedPaths, ...extra] : blockedPaths;
			if (item.state === "unknown") {
				requestErrors.push(sanitizeLine(`Direction request ${item.request_id || "(unknown id)"} is damaged or unreadable.`, itemBlocked, 256));
				continue;
			}
			if (item.state !== "pending") continue;
			const recommendation = item.recommendation
				? {
					choice_id: sanitizeLine(item.recommendation.choice_id, itemBlocked, 128),
					...(item.recommendation.rationale ? { rationale: sanitizeLine(item.recommendation.rationale, itemBlocked, 512) } : {}),
				}
				: undefined;
			pendingRequests.push({
				request_id: item.request_id,
				node_id: item.node_id,
				node_attempt_id: item.node_attempt_id,
				input_id: item.input_id,
				attempt_id: item.attempt_id,
				task_id: item.task_id,
				question: sanitizeLine(item.question, itemBlocked, 2000),
				reason: sanitizeLine(item.reason, itemBlocked, 2000),
				evidence: item.evidence.map(entry => sanitizeLine(entry, itemBlocked, 500)),
				choices: item.choices.map(c => ({
					choice_id: c.choice_id,
					label: sanitizeLine(c.label, itemBlocked, 200),
					...(c.route ? { route: c.route } : {}),
				})),
				...(recommendation ? { recommendation } : {}),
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
		requestErrors.push(sanitizeLine(error instanceof Error ? error.message : String(error), blockedPaths, 256));
	}

	const uncertainty = [...new Set([
		...queue.uncertainty.map(u => sanitizeLine(u, blockedPaths, 256)),
		...(live.state === "uncertain" ? [sanitizeLine(live.reason, blockedPaths, 256)] : []),
		...requestErrors,
	])];
	const uncertain = live.state === "uncertain"
		|| uncertainty.length > 0
		|| summary?.evidence === "unavailable";
	const graph = live.graph;
	const nodes = graph.evidence === "available" ? graph.nodes : [];
	return {
		factory: {
			factory_id: inspection.factory.factory_id,
			name: sanitizeLine(inspection.factory.name, blockedPaths, 128),
			current_version: currentError ? "version uncertain" : inspection.factory.current_version,
			management: inspection.factory.management,
			stopped: inspection.stopped ?? null,
			deleted: Boolean(inspection.deleted),
			deletion,
			control_error: controlError,
			current_error: currentError,
		},
		state: live.state,
		reason: sanitizeLine(live.reason, blockedPaths, 256),
		uncertain,
		uncertainty,
		summary,
		queue,
		live,
		graph,
		nodes,
		pending_requests: pendingRequests,
		request_errors: requestErrors,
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

function formatNodeLine(node: LiveGraphNode): string {
	const state = node.parked ? "parked" : node.status;
	const extras: string[] = [];
	if (node.kind && node.kind !== "agent") extras.push(node.kind);
	if (node.ladder) {
		extras.push(`${node.ladder.model} rung ${node.ladder.rung}/${node.ladder.total_rungs} try ${node.ladder.try_in_rung}/${node.ladder.rung_tries}`);
	} else if (node.model) {
		extras.push(node.model);
	}
	if (node.current_attempt.loop) {
		const loop = node.current_attempt.loop;
		extras.push(`loop ${loop.attempt}/${loop.max_attempts}${loop.last_verdict ? ` (${loop.last_verdict})` : ""}`);
	}
	if (node.current_attempt.waiting_on?.length) {
		extras.push(`waiting on ${node.current_attempt.waiting_on.join(", ")}`);
	}
	const meta = extras.length > 0 ? ` [${extras.join(", ")}]` : "";
	const reason = node.reason ? ` — ${node.reason}` : "";
	return `  ${node.id}  ${state}${meta}${reason}`;
}

function formatFactoryStateLabel(row: StatusFactoryRow): string {
	if (row.summary.evidence === "unavailable") return "uncertain";
	const { state, outcome, settlement, progress } = row.summary;
	if (state === "running" && progress) return `running (${progress.finished}/${progress.total})`;
	if (state === "ended" && (outcome || settlement)) {
		const parts = [outcome, settlement].filter(Boolean);
		return `ended (${parts.join(", ")})`;
	}
	return state;
}

export function formatStatusList(result: StatusListResult, options: { all?: boolean } = {}): string {
	const showDeleted = options.all === true;
	const visibleDeleted = showDeleted ? result.deleted : [];
	if (result.factories.length === 0 && result.damaged.length === 0 && visibleDeleted.length === 0) {
		if (result.deleted.length > 0) {
			return `No active factories published (${result.deleted.length} deleted; pass --all to show).`;
		}
		return "No factories published.";
	}
	const lines: string[] = [];
	for (const row of result.factories) {
		const mgmt = row.control_error
			? "control uncertain"
			: row.stopped === true
				? `${row.management} [stopped]`
				: row.management;
		const stateLabel = formatFactoryStateLabel(row);
		const queueLabel = row.summary.evidence === "available" ? `queue=${row.summary.queue_depth}` : "queue=?";
		const attnLabel = row.summary.evidence === "available" ? `attention=${row.summary.attention_count}` : "attention=?";
		const note = row.summary.evidence === "unavailable"
			? ` — ${row.summary.explanation}`
			: row.summary.reason
				? ` — ${row.summary.reason}`
				: "";
		lines.push(`${row.name} (${row.factory_id})  ${row.current_version}  ${mgmt}  ${stateLabel}  ${queueLabel}  ${attnLabel}${note}`);
	}
	for (const row of result.damaged) {
		lines.push(`${row.name} (${row.factory_id})  ${row.current_version}  damaged/uncertain — ${row.explanation}`);
	}
	for (const row of visibleDeleted) {
		const when = row.deletion?.deleted_at ? ` — deleted at ${row.deletion.deleted_at}` : "";
		lines.push(`${row.name} (${row.factory_id})  ${row.current_version}  deleted${when}`);
	}
	return lines.join("\n");
}

export function formatStatusDetail(detail: StatusDetailResult, width = 100): string {
	const f = detail.factory;
	const mgmt = f.control_error
		? "control uncertain"
		: f.deleted
			? (f.deletion?.deleted_at ? `deleted at ${f.deletion.deleted_at}` : "deleted")
			: f.management;
	const stopped = f.stopped === true ? "stopped" : f.stopped === false ? "active" : "unknown";
	const lines: string[] = [
		`Factory: ${f.name} (${f.factory_id})`,
		`Version: ${f.current_version}  Management: ${mgmt}  Stopped: ${stopped}  State: ${detail.state}`,
		`Reason: ${detail.reason}`,
	];
	if (detail.uncertainty.length > 0) {
		lines.push("", `UNCERTAIN / DAMAGED EVIDENCE: ${detail.uncertainty.join("; ")}`);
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
			lines.push("", "Nodes:", ...detail.nodes.map(formatNodeLine));
		}
	} else {
		const label = detail.graph.evidence === "unavailable" ? "evidence unavailable" : "not applicable";
		lines.push("", `Run graph: ${label} — ${detail.graph.explanation}`);
	}
	if (detail.pending_requests.length > 0) {
		lines.push("", "Pending direction requests:");
		for (const req of detail.pending_requests) {
			lines.push(`  ${req.request_id} (node ${req.node_id}, attempt ${req.node_attempt_id})`);
			lines.push(`    Question: ${req.question}`);
			if (req.reason) lines.push(`    Reason: ${req.reason}`);
			if (req.evidence.length > 0) {
				lines.push("    Evidence:");
				for (const entry of req.evidence) lines.push(`      - ${entry}`);
			}
			lines.push("    Choices:");
			for (const choice of req.choices) {
				const route = choice.route ? ` -> ${choice.route}` : "";
				lines.push(`      - ${choice.choice_id}: ${choice.label}${route}`);
			}
			if (req.recommendation) {
				const why = req.recommendation.rationale ? ` — ${req.recommendation.rationale}` : "";
				lines.push(`    Recommended: ${req.recommendation.choice_id}${why}`);
			}
			if (req.exhaustion) {
				lines.push(`    Exhaustion: blocked_by=${JSON.stringify(req.exhaustion.blocked_by)} on_exhausted=${req.exhaustion.on_exhausted}`);
			}
		}
	}
	if (detail.request_errors.length > 0) {
		lines.push("", `Direction request evidence errors: ${detail.request_errors.join("; ")}`);
	}
	return lines.join("\n");
}
