/** Planning for decisions in node-form chains and the limits that bound their loops. */
import type { GenerateRequest, PlannedNode } from "./lifecycle.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import { resolveRunnerCapabilities } from "./node-runner-capabilities.ts";
import type { NodeRunnerCapabilities } from "./node-runner-contract.ts";
import { pathsOverlap } from "./ownership.ts";
import { fallbackTriesOf } from "./review-plan.ts";
import { isRecord, NODE_ID_PATTERN, nonEmpty } from "./session-store.ts";

export const DEFAULT_DECISION_FIELD = "verdict";
export const DEFAULT_DECISION_APPROVE = "approve";
export const DEFAULT_DECISION_REJECT = "changes_requested";

export interface RequestedFallback {
	persona: string;
}

export interface PlannedFallback {
	persona: string;
	/** Runtime identity `<target_instance>-fallback`, populated when launching / building ReviewPlan. */
	instance_id?: string;
	persona_file?: string;
	persona_source?: string;
	persona_content_sha256?: string;
	model?: string;
	thinking?: string;
	/** Resolved model ladder when the fallback persona declares `models:`. */
	model_ladder?: ResolvedModelRung[];
	tools?: string[];
	extensions?: string[];
	allowed_skills?: string[];
	inherit_extensions?: boolean;
	inherit_mcp?: boolean;
	inherit_skills?: boolean;
	context_files?: boolean;
	system_prompt_sha256?: string;
}

export interface RequestedDecision {
	field?: string;
	approve?: string;
	reject?: string;
	on_reject: string;
	max_revisions?: number;
	on_exhausted?: "needs_attention" | "failed";
	reject_exit_codes?: number[];
	structured_review?: boolean;
	fallback?: RequestedFallback;
}

type LimitKey = "maxRevisions" | "maxTotalAttempts";
type Limits = Partial<Record<LimitKey, number>>;
export interface GraphLimits {
	defaults: Limits;
	ceilings: Limits;
}

export type LimitSource = "request" | "project" | "global" | "built-in";
export type RevisionLimitSource = LimitSource | "model ladder";

/**
 * Shared worst-case extra attempt need for all review loops and persona fallbacks.
 * Excludes each node's initial attempt (`nodes.length`) and any extra model-ladder tries.
 */
export function computeLoopAndFallbackBudget(
	decisions: Iterable<Pick<PlannedDecision, "max_revisions" | "loop_body" | "fallback">>,
): number {
	let total = 0;
	for (const decision of decisions) {
		total += decision.max_revisions * decision.loop_body.length + 2 * fallbackTriesOf(decision.fallback);
	}
	return total;
}

/** Resolve a graph limit from request -> project default -> global default -> built-in, enforcing ceilings. */
export function resolveConfiguredLimit(
	key: LimitKey,
	label: string,
	requested: unknown,
	builtIn: number,
	project: GraphLimits,
	global: GraphLimits,
): { value: number; source: LimitSource } {
	const value = requested === undefined
		? project.defaults[key] ?? global.defaults[key] ?? builtIn
		: validateLimit(requested, key, label);
	const source: LimitSource = requested !== undefined ? "request"
		: project.defaults[key] !== undefined ? "project"
		: global.defaults[key] !== undefined ? "global" : "built-in";
	const ceiling = Math.min(project.ceilings[key] ?? Infinity, global.ceilings[key] ?? Infinity);
	if (value > ceiling) {
		const suggestion = source === "built-in" ? `. Set a default at "graph.defaults.${key}" at or below the ceiling` : "";
		throw new Error(`${label} (${value} from ${source}) exceeds the configured ceiling (${ceiling})${suggestion}`);
	}
	return { value, source };
}

export interface PlannedDecision {
	field: string;
	approve: string;
	reject: string;
	on_reject: string;
	max_revisions: number;
	on_exhausted: "needs_attention" | "failed";
	max_revisions_source: RevisionLimitSource;
	/** Total tries of the builder's model ladder when the builder declares `models:` (replaces `max_revisions`). */
	builder_ladder_tries?: number;
	loop_body: string[];
	reject_exit_codes?: number[];
	structured_review?: boolean;
	fallback?: PlannedFallback;
}

function validateLimit(value: unknown, key: LimitKey, label: string): number {
	const max = key === "maxRevisions" ? 10 : Number.MAX_SAFE_INTEGER;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
		throw new Error(`${label} must be ${key === "maxRevisions" ? "an integer between 1 and 10" : "a positive safe integer"}`);
	}
	return value;
}

export function validateGraphLimits(path: string, graph: unknown): GraphLimits {
	if (graph !== undefined && !isRecord(graph)) throw new Error(`${path}: "graph" must be an object`);
	for (const key of Object.keys(graph ?? {})) {
		if (key !== "defaults" && key !== "ceilings") {
			throw new Error(`${path}: "graph.${key}" is not a recognized key`);
		}
	}
	const readLimits = (group: "defaults" | "ceilings"): Limits => {
		const block = graph?.[group];
		if (block === undefined) return {};
		if (!isRecord(block)) throw new Error(`${path}: "graph.${group}" must be an object`);
		const limits: Limits = {};
		for (const [key, value] of Object.entries(block)) {
			if (key !== "maxRevisions" && key !== "maxTotalAttempts") {
				throw new Error(`${path}: "graph.${group}.${key}" is not a recognized limit`);
			}
			limits[key] = validateLimit(value, key, `${path}: "graph.${group}.${key}"`);
		}
		return limits;
	};
	const defaults = readLimits("defaults");
	const ceilings = readLimits("ceilings");
	for (const key of ["maxRevisions", "maxTotalAttempts"] as const) {
		if ((defaults[key] ?? 0) > (ceilings[key] ?? Infinity)) {
			throw new Error(`${path}: "graph.defaults.${key}" exceeds "graph.ceilings.${key}"`);
		}
	}
	return { defaults, ceilings };
}

/** The chain is already normalized into dependency order, including explicit step order. */
export function planDecisions(
	request: GenerateRequest,
	nodes: PlannedNode[],
	project: GraphLimits,
	global: GraphLimits,
	resolveCapabilities: (node: PlannedNode) => NodeRunnerCapabilities | undefined = resolveRunnerCapabilities,
	options?: {
		allowMaxTotalAttemptsWithoutDecision?: boolean;
		builderLadderTries?: ReadonlyMap<string, number>;
	},
) {
	const resolveLimit = (key: LimitKey, label: string, requested: unknown, builtIn: number) =>
		resolveConfiguredLimit(key, label, requested, builtIn, project, global);

	const requests = new Map<string, RequestedDecision>();
	for (const agent of request.agents) {
		if (agent.decision === undefined) continue;
		if ((request.topology !== "chain" && request.topology !== "graph") || agent.name !== undefined) {
			throw new Error("decision is only supported on node-form chains and graphs (use persona and node_id)");
		}
		requests.set((agent.node_id ?? agent.persona!).trim(), agent.decision);
	}
	if (requests.size === 0) {
		if (request.max_total_attempts !== undefined && !options?.allowMaxTotalAttemptsWithoutDecision) {
			throw new Error("max_total_attempts requires a decision node");
		}
		return undefined;
	}

	const inboundById = new Map(nodes.map(node => [node.node_id, node.inbound_edges]));
	const outboundById = new Map<string, string[]>(nodes.map(node => [node.node_id, []]));
	for (const node of nodes) {
		for (const parent of node.inbound_edges) outboundById.get(parent)?.push(node.node_id);
	}
	const collectReachable = (start: string, edges: Map<string, string[]>, includeStart: boolean): Set<string> => {
		const visited = new Set<string>(includeStart ? [start] : []);
		const queue = [start];
		while (queue.length > 0) {
			const current = queue.shift()!;
			for (const next of edges.get(current) ?? []) {
				if (visited.has(next)) continue;
				visited.add(next);
				queue.push(next);
			}
		}
		return visited;
	};

	const decisions = new Map<string, PlannedDecision>();
	const inLoop = new Set<string>();
	for (const node of nodes) {
		const decision = requests.get(node.node_id);
		if (decision === undefined) continue;
		const label = `decision for ${node.node_id}`;
		if (!isRecord(decision)) throw new Error(`${label} must be an object`);
		const caps = resolveCapabilities(node);
		let rejectExitCodes: number[] | undefined;
		if (decision.reject_exit_codes !== undefined) {
			if (!caps?.decision_verdicts || caps.completion_channel !== "exit_code") {
				throw new Error(`Node ${node.node_id}: reject_exit_codes is only supported on command nodes`);
			}
			if (!Array.isArray(decision.reject_exit_codes) || decision.reject_exit_codes.length === 0) {
				throw new Error(`${label}.reject_exit_codes must be a non-empty array of integers between 1 and 255`);
			}
			const deduped = new Set<number>();
			for (let idx = 0; idx < decision.reject_exit_codes.length; idx++) {
				const code = decision.reject_exit_codes[idx];
				if (typeof code !== "number" || !Number.isInteger(code) || code < 1 || code > 255) {
					throw new Error(`${label}.reject_exit_codes[${idx}] must be an integer between 1 and 255`);
				}
				deduped.add(code);
			}
			rejectExitCodes = [...deduped].sort((a, b) => a - b);
		}
		if (decision.structured_review !== undefined) {
			if (!caps?.structured_review) {
				throw new Error(`Node ${node.node_id}: structured_review is only supported on agent decision nodes`);
			}
			if (typeof decision.structured_review !== "boolean") {
				throw new Error(`${label}.structured_review must be a boolean`);
			}
		}
		const structuredReview = decision.structured_review === true;
		let fallbackPersona: string | undefined;
		if (decision.fallback !== undefined) {
			if (!caps?.persona_fallback) {
				throw new Error(`Node ${node.node_id}: fallback is only supported on agent decision nodes`);
			}
			if (!isRecord(decision.fallback)) {
				throw new Error(`${label}.fallback must be an object`);
			}
			for (const key of Object.keys(decision.fallback)) {
				if (key !== "persona") {
					throw new Error(`${label}.fallback: unknown setting ${JSON.stringify(key)}`);
				}
			}
			fallbackPersona = nonEmpty(decision.fallback.persona, `${label}.fallback.persona`).trim();
			if (!NODE_ID_PATTERN.test(fallbackPersona)) {
				throw new Error(`Unsafe fallback persona name: ${fallbackPersona}`);
			}
			if (!structuredReview) {
				throw new Error(`Node ${node.node_id}: decision.fallback requires decision.structured_review: true`);
			}
		}
		const field = decision.field === undefined ? DEFAULT_DECISION_FIELD : nonEmpty(decision.field, `${label}.field`);
		if (field === "__proto__") throw new Error(`${label}.field: reserved property name`);
		if (structuredReview) {
			if (field === "findings") {
				throw new Error(`Node ${node.node_id}: decision.field cannot be "findings" when structured_review is enabled`);
			}
			if (node.output_contract?.required_fields?.includes("findings")) {
				throw new Error(`Node ${node.node_id}: output_contract cannot declare reserved field "findings" when structured_review is enabled`);
			}
			if (node.output_contract?.properties && Object.hasOwn(node.output_contract.properties, "findings")) {
				throw new Error(`Node ${node.node_id}: output_contract.properties cannot declare reserved field "findings" when structured_review is enabled`);
			}
		}
		const approve = decision.approve === undefined ? DEFAULT_DECISION_APPROVE : nonEmpty(decision.approve, `${label}.approve`);
		const reject = decision.reject === undefined ? DEFAULT_DECISION_REJECT : nonEmpty(decision.reject, `${label}.reject`);
		const target = nonEmpty(decision.on_reject, `${label}.on_reject`).trim().toLowerCase();
		const targetNode = nodes.find(candidate => candidate.node_id.toLowerCase() === target);
		const strictAncestors = collectReachable(node.node_id, inboundById, false);
		if (!targetNode || !strictAncestors.has(targetNode.node_id)) {
			throw new Error(`${label}.on_reject must name a strict ancestor`);
		}

		const existingProps = node.output_contract?.properties;
		const property = existingProps && Object.hasOwn(existingProps, field) ? existingProps[field] : undefined;
		if (property !== undefined) {
			const validRoutedValue = (value: string) => property.type === "string"
				&& (!property.enum || property.enum.includes(value))
				&& (property.min_length === undefined || value.length >= property.min_length)
				&& (property.max_length === undefined || value.length <= property.max_length);
			if (property.type !== "string" || property.enum?.length !== 2 || approve === reject
				|| !property.enum.includes(approve) || !property.enum.includes(reject)
				|| !validRoutedValue(approve) || !validRoutedValue(reject)) {
				throw new Error(`${label}: output_contract must declare "${field}" as a string enum of exactly the approve and reject values`);
			}
			if (property.required !== true && !node.output_contract?.required_fields?.includes(field)) {
				throw new Error(`${label}: output_contract verdict field "${field}" must be required`);
			}
		} else {
			if (approve === reject) {
				throw new Error(`${label}: approve and reject values must differ (cannot both be ${JSON.stringify(approve)})`);
			}
			const existingContract = node.output_contract;
			const existingRequired = existingContract?.required_fields ?? [];
			const required_fields = existingRequired.includes(field) ? existingRequired : [...existingRequired, field];
			const properties = {
				...(existingContract?.properties ?? {}),
				[field]: { type: "string" as const, enum: [approve, reject] },
			};
			if (required_fields.length > 32) {
				throw new Error(`Invalid output_contract.required_fields for ${node.node_id}: at most 32 strings allowed`);
			}
			if (Object.keys(properties).length > 32) {
				throw new Error(`Invalid output_contract.properties for ${node.node_id}: at most 32 properties allowed`);
			}
			node.output_contract = {
				...(existingContract ?? {}),
				required_fields,
				properties,
			};
		}
		const on_exhausted = decision.on_exhausted === undefined ? "needs_attention" : decision.on_exhausted;
		if (on_exhausted !== "needs_attention" && on_exhausted !== "failed") {
			throw new Error(`${label}.on_exhausted must be needs_attention or failed`);
		}
		const forwardFromTarget = collectReachable(targetNode.node_id, outboundById, true);
		const loop_body = nodes
			.filter(member => forwardFromTarget.has(member.node_id) && (member.node_id === node.node_id || strictAncestors.has(member.node_id)))
			.map(member => member.node_id);
		const overlap = loop_body.find(id => inLoop.has(id));
		if (overlap !== undefined) throw new Error(`${label}: loop bodies overlap at ${overlap}`);
		const loopJoin = loop_body.find(id => id !== targetNode.node_id && (inboundById.get(id)?.length ?? 0) > 1);
		if (loopJoin !== undefined) {
			throw new Error(`${label}: join node ${loopJoin} is not supported inside loop body (${loop_body.join(" → ")})`);
		}
		const bodySet = new Set(loop_body);
		for (const member of loop_body) {
			if (member === node.node_id) continue;
			const outside = (outboundById.get(member) ?? []).find(succ => !bodySet.has(succ));
			if (outside !== undefined) {
				throw new Error(`${label}: loop body member ${member} cannot have successor ${outside} outside the loop body`);
			}
		}
		for (const id of loop_body) inLoop.add(id);
		const builderLadderTotal = options?.builderLadderTries?.get(targetNode.node_id);
		if (fallbackPersona !== undefined) {
			if (!resolveCapabilities(targetNode)?.persona_fallback) {
				throw new Error(`Node ${node.node_id}: decision.fallback target ${targetNode.node_id} cannot be a ${targetNode.kind ?? "agent"} node`);
			}
			if (loop_body.length !== 2) {
				throw new Error(`Node ${node.node_id}: decision.fallback requires a two-agent loop body (got ${loop_body.join(" → ")})`);
			}
		}
		let max_revisions: number;
		let max_revisions_source: RevisionLimitSource;
		if (builderLadderTotal !== undefined) {
			if (decision.max_revisions !== undefined) {
				throw new Error(`${label}: cannot set max_revisions when builder node ${targetNode.node_id} uses a model ladder; the ladder's total tries (${builderLadderTotal}) replace max_revisions`);
			}
			max_revisions = builderLadderTotal - 1;
			max_revisions_source = "model ladder";
		} else {
			const revisions = resolveLimit("maxRevisions", `max_revisions for ${node.node_id}`, decision.max_revisions, 3);
			max_revisions = revisions.value;
			max_revisions_source = revisions.source;
		}
		decisions.set(node.node_id, {
			field, approve, reject, on_reject: targetNode.node_id, on_exhausted, loop_body,
			max_revisions, max_revisions_source,
			...(builderLadderTotal !== undefined ? { builder_ladder_tries: builderLadderTotal } : {}),
			...(rejectExitCodes !== undefined ? { reject_exit_codes: rejectExitCodes } : {}),
			...(structuredReview ? { structured_review: true } : {}),
			...(fallbackPersona !== undefined ? { fallback: { persona: fallbackPersona } } : {}),
		});
	}
	const fallbackDecisions = [...decisions.values()].filter(decision => decision.fallback !== undefined);
	if (fallbackDecisions.length > 1) {
		throw new Error("at most one escalating loop (decision.fallback) is supported per run; other review loops stay ordinary");
	}
	const unitOf = new Map<string, string>();
	const unitLabel = new Map<string, string>();
	for (const [r, d] of decisions) {
		const id = `loop:${r}`;
		unitLabel.set(id, `${d.on_reject} → ${r}`);
		for (const m of d.loop_body) unitOf.set(m, id);
	}
	for (const node of nodes) {
		if (!unitOf.has(node.node_id)) {
			const id = `node:${node.node_id}`;
			unitOf.set(node.node_id, id);
			unitLabel.set(id, node.node_id);
		}
	}
	const waitEdges = new Map<string, Map<string, Set<string>>>();
	const addWait = (from: string, to: string, paths: string[]) => {
		if (from === to) return;
		let targets = waitEdges.get(from);
		if (!targets) { targets = new Map(); waitEdges.set(from, targets); }
		let set = targets.get(to);
		if (!set) { set = new Set(); targets.set(to, set); }
		for (const p of paths) set.add(p);
	};
	for (const node of nodes) {
		for (const parent of node.inbound_edges) addWait(unitOf.get(node.node_id)!, unitOf.get(parent)!, []);
	}
	for (let i = 0; i < nodes.length; i++) {
		const later = nodes[i];
		const laterWrites = later.write_paths ?? [];
		if (!laterWrites.length) continue;
		for (let j = 0; j < i; j++) {
			const earlier = nodes[j];
			const earlierWrites = earlier.write_paths ?? [];
			if (!earlierWrites.length) continue;
			const overlapping: string[] = [];
			for (const p1 of laterWrites) {
				for (const p2 of earlierWrites) {
					if (pathsOverlap(p1, p2)) overlapping.push(p1 === p2 ? p1 : `${p1} <-> ${p2}`);
				}
			}
			if (overlapping.length > 0) addWait(unitOf.get(later.node_id)!, unitOf.get(earlier.node_id)!, overlapping);
		}
	}
	let nextIndex = 0;
	const indices = new Map<string, number>();
	const lowlink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const strongConnect = (u: string) => {
		const idx = nextIndex++;
		indices.set(u, idx);
		lowlink.set(u, idx);
		stack.push(u);
		onStack.add(u);
		for (const v of waitEdges.get(u)?.keys() ?? []) {
			if (!indices.has(v)) {
				strongConnect(v);
				lowlink.set(u, Math.min(lowlink.get(u)!, lowlink.get(v)!));
			} else if (onStack.has(v)) {
				lowlink.set(u, Math.min(lowlink.get(u)!, indices.get(v)!));
			}
		}
		if (lowlink.get(u) === indices.get(u)) {
			const scc: string[] = [];
			for (;;) {
				const w = stack.pop()!;
				onStack.delete(w);
				scc.push(w);
				if (w === u) break;
			}
			if (scc.length > 1 && scc.some(id => id.startsWith("loop:"))) {
				const sccSet = new Set(scc);
				const cyclePaths = new Set<string>();
				for (const from of scc) {
					for (const [to, paths] of waitEdges.get(from) ?? []) {
						if (sccSet.has(to)) for (const p of paths) cyclePaths.add(p);
					}
				}
				const labels = scc.reverse().map(id => unitLabel.get(id)!);
				throw new Error(`ownership deadlock cycle involving ${labels.join(" ↔ ")} (${[...cyclePaths].sort().join(", ")})`);
			}
		}
	};
	for (const u of waitEdges.keys()) {
		if (!indices.has(u)) strongConnect(u);
	}
	const derivedTotal = nodes.length + computeLoopAndFallbackBudget(decisions.values());
	const total = resolveLimit("maxTotalAttempts", "max_total_attempts", request.max_total_attempts, derivedTotal);
	if (fallbackDecisions.length === 1) {
		const fd = fallbackDecisions[0]!;
		const fbTries = fallbackTriesOf(fd.fallback);
		const minRequired = nodes.length + fd.max_revisions * fd.loop_body.length + 2 * fbTries;
		if (total.value < minRequired) {
			throw new Error(`max_total_attempts (${total.value} from ${total.source}) cannot cover initial attempts, loop revisions, and the fallback attempts (${minRequired} required)`);
		}
	}
	return { decisions, max_total_attempts: total.value, max_total_attempts_source: total.source };
}

export type DecisionPlan = NonNullable<ReturnType<typeof planDecisions>>;
