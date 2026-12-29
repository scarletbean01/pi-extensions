/**
 * Run planning: request normalization, model/isolation/decision/lane resolution, dry-run preview,
 * staged-plan persistence/validation/replay, and factory definition preparation.
 *
 * Planning never touches Host terminals or mutates run session directories; it hands prepared
 * launch data (`PreparedPlan` / `PreparedLaunchData`) — never `PlanPreview` — to `launch.ts`.
 */
import { constants as bufferConstants } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseToolList, piAgentDir, resolveExtensionPaths, resolveNodeBinary, scanAgents, type AgentDef } from "./bootstrap-utils.ts";
import { executableOnPath } from "./host.ts";
import { DEFAULT_CANCEL_GRACE_MS, DEFAULT_DEPENDENCY_WAIT_MS, DEFAULT_LIVENESS_MS } from "./cancellation.ts";
import { mergeBriefConstraints, type LearnedConstraintsSnapshot, type LearnedConstraintsSummary } from "./constraints.ts";
import { canonicalJson, resolvePublishableRequiredArtifactPath, resolveStandaloneRequiredArtifactPath, validateOutputContractSyntax, type OutputContract } from "./contracts.ts";
import { computeLoopAndFallbackBudget, DEFAULT_DECISION_APPROVE, DEFAULT_DECISION_FIELD, DEFAULT_DECISION_REJECT, planDecisions, resolveConfiguredLimit, validateGraphLimits, type DecisionPlan, type LimitSource, type PlannedDecision, type RequestedDecision } from "./decisions.ts";
import {
	DELEGATE_HARNESS_CAPABILITIES,
	getDelegateHarnessEntry,
	probeDelegatePreflight,
	type DelegateHarnessEntry,
	type DelegatePreflightResult,
	type DelegatePreflightSettings,
} from "./delegate-adapters.ts";
import { resolveStubDelegateCapabilities, STUB_DELEGATE_FLAG, stubDelegateAdapter } from "./delegate-stub.ts";
import { requireDelegateTranscripts } from "./delegate-transcript.ts";
import { normalizeDelegateConfig, resolveDelegateAuth, type DelegateConfig, type DelegatePlanOptions } from "./delegate-config.ts";
import { resolveRunnerCapabilities } from "./node-runner-capabilities.ts";
import { validateInterventionPolicy, type InterventionPolicy } from "./intervention.ts";
import { closedLanePlanningWarnings, validateLaneConfig, type LaneConfig } from "./lanes.ts";
import {
	DEFAULT_WRITE_SCOPE_MODE, normalizeWriteScopePaths, resolveWriteScopeMode, validateWriteScopeConfig, WRITE_SCOPE_MODES, WRITE_SCOPE_MODE_SOURCES,
	type ResolvedWriteScopeMode, type WriteScopeMode, type WriteScopeModeSource,
} from "./write-scope.ts";
import { launchTimeEvidenceFingerprintFields, resolveLaunchTimeEvidence, summarizeLaunchTimeEvidence, type LaunchTimeEvidence } from "./launch-evidence.ts";
import type { FactoryKnowledgeSummary } from "./knowledge.ts";
import { effectiveAllowedSkills, isThinkingLevel, readBootstrapConfig, readModelAliases, resolveIsolationPolicy, resolveModel, resolveModelLadder, validateCommonExtensionsConfig, validateIsolationConfig, type IsolationPolicy, type ResolvedModelRung } from "./model-utils.ts";
import { totalLadderTries } from "./model-ladder.ts";
import { DEPENDENCY_POLICIES, JOIN_POLICIES, type DependencyPolicy, type JoinPolicy } from "./outcomes.ts";
import { COLLABORATION_MODES, computeOwnershipSchedule, FAILURE_POLICIES, normalizeOwnershipPaths, WORKSPACE_STRATEGY, type CollaborationMode, type FailurePolicy, type OwnershipConflict, type ResolvedCollaborationMode, type WorkspaceStrategy } from "./ownership.ts";
import { readOnlyWriteToolWarnings, sharedCheckoutPlanningWarnings } from "./planning-warnings.ts";
import type { ReviewPlan } from "./review-loop.ts";
import { fallbackInstanceForTarget, fallbackTriesOf } from "./review-plan.ts";
import {
	assertNoSymlinkPath, assertSimpleIdentifier, checkAbort, DEFAULT_CLEANUP_SETTLE_MS, errorMessage,
	formatCommandDisplay, isLexicallyContainedPath, isRecord, MAX_CLEANUP_SETTLE_MS, NODE_ID_PATTERN,
	pathEntryExists, readJson, readStartupJson, resolveCommandWorkingDirectory, SessionStore, SIMPLE_ID_PATTERN, atomicText,
	validateCommandArgs, validateCommandString, withRunLock,
	type BootstrapManifest, type CleanupMode, type NodeKind,
} from "./session-store.ts";

export const STAGED_PLAN_TTL_MS = 3_600_000;
export const STAGED_PLAN_MAX_CLOCK_SKEW_MS = 5 * 60_000;
export const STAGED_PLAN_MAX_BYTES = 512 * 1024;
export const STAGED_PLAN_VERSION = 1;

/**
 * One requested assignment. Either the legacy form (`name` is both the persona and the node ID) or the explicit form
 * (`persona` plus an optional `node_id`, which defaults to the persona name). `predecessor`/`successor` name node IDs.
 */
export interface RequestedAgent {
	kind?: string;
	delegate?: unknown;
	delegation?: unknown;
	command?: string;
	args?: string[];
	working_directory?: string;
	decision?: RequestedDecision;
	/** Factory-managed runs only: lets this node ask a human for direction among these plan choices. */
	intervention?: InterventionPolicy;
	name?: string;
	persona?: string;
	node_id?: string;
	sub_task?: string;
	role?: string;
	ownership?: string[];
	read_paths?: string[];
	write_paths?: string[];
	write_scope_paths?: string[];
	acceptance_criteria?: string[];
	constraints?: string[];
	output_contract?: OutputContract;
	required_checks?: string[];
	/** Chain followers: how this node's dependency on its predecessor treats the predecessor's outcome (require_success or allow_partial). */
	dependency_policy?: string;
	/** Running-task duration deadline in ms once admitted/started. */
	task_timeout_ms?: number;
	/** Dependency-wait timeout in ms without useful upstream progress (chain followers only). */
	dependency_wait_timeout_ms?: number;
	step?: number;
	predecessor?: string;
	successor?: string;
	/** Graph nodes: node IDs this node depends on. */
	depends_on?: string[];
	/** Graph joins: all_success (default) or allow_partial. */
	join_policy?: string;
}

/**
 * A validated assignment: its unique node ID, the persona it runs (for agent nodes), its kind, its inbound edges (source node IDs), and
 * the resolved dependency policy (`require_success` by default for the node form, `allow_partial` for the legacy form).
 */
export interface PlannedNode {
	kind?: NodeKind;
	delegate?: DelegateConfig;
	command?: string;
	args?: string[];
	working_directory?: string;
	node_id: string;
	persona: string;
	sub_task: string;
	role?: string;
	ownership?: string[];
	read_paths?: string[];
	write_paths?: string[];
	write_scope_paths?: string[];
	acceptance_criteria?: string[];
	constraints?: string[];
	output_contract?: OutputContract;
	required_checks?: string[];
	intervention?: InterventionPolicy;
	dependency_policy?: DependencyPolicy;
	join_policy?: JoinPolicy;
	task_timeout_ms?: number;
	dependency_wait_timeout_ms?: number;
	step?: number;
	/** Source node IDs that this node depends on (one for a chain follower, none for a team or chain root). */
	inbound_edges: string[];
	predecessor?: string;
	successor?: string;
}

export interface InlinePersona {
	description?: string;
	tools?: string[];
	system_prompt: string;
	model?: string;
	thinking?: string;
	skills?: string[];
	inherit_skills?: boolean;
	extensions?: string[];
	inherit_extensions?: boolean;
	inherit_mcp?: boolean;
	context_files?: boolean;
	color?: string;
}

export interface RestartPolicy {
	max_restarts: 1 | 2 | 3;
}

export type DraftRestartPolicy = boolean | { max_restarts?: number };

export function normalizeRestartPolicy(value: unknown, label = "Factory draft.restart"): RestartPolicy | undefined {
	if (value === undefined || value === false) return undefined;
	if (value === true) return { max_restarts: 1 };
	if (!isRecord(value)) {
		throw new Error(`${label} must be a boolean or an object with optional max_restarts in range 1 to 3`);
	}
	for (const key of Object.keys(value)) {
		if (key !== "max_restarts") {
			throw new Error(`${label}: unknown setting ${JSON.stringify(key)}`);
		}
	}
	const rawMax = value.max_restarts;
	if (rawMax === undefined) return { max_restarts: 1 };
	if (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > 3) {
		throw new Error(`${label}.max_restarts must be an integer from 1 to 3 (got ${JSON.stringify(rawMax)})`);
	}
	return { max_restarts: rawMax as 1 | 2 | 3 };
}

export interface GenerateRequest {
	cleanup?: CleanupMode;
	cleanup_settle_ms?: number;
	max_total_attempts?: number;
	restart?: DraftRestartPolicy;
	topology: "chain" | "team" | "graph";
	task: string;
	goal?: string;
	acceptance_criteria?: string[];
	constraints?: string[];
	use_learned_constraints?: boolean;
	use_factory_knowledge?: boolean;
	collaboration_mode?: string;
	failure_policy?: string;
	write_scope_mode?: WriteScopeMode;
	personas?: Record<string, InlinePersona>;
	agents: RequestedAgent[];
	project_cwd: string;
	request_id?: string;
	coms_extension?: string;
	ready_timeout_ms?: number;
	task_timeout_ms?: number;
	dependency_wait_timeout_ms?: number;
	liveness_timeout_ms?: number;
	cancel_grace_ms?: number;
}

export interface StagedPlanRecord {
	version: 1;
	plan_id: string;
	created_at: string;
	expires_at: string;
	fingerprint: string;
	prereq_digest: string;
	request: GenerateRequest;
}

export interface PlanPreview {
	cleanup?: CleanupMode;
	cleanup_settle_ms?: number;
	fingerprint?: string;
	max_total_attempts?: number;
	max_total_attempts_source?: DecisionPlan["max_total_attempts_source"];
	worst_case_attempts?: number;
	lanes?: LaneConfig;
	learned_constraints?: LearnedConstraintsSummary;
	factory_knowledge?: FactoryKnowledgeSummary;
	warnings?: string[];
	/** Extensions from `bootstrap.json` `commonExtensions`; each agent's `extensions` includes them. */
	common_extensions?: string[];
	topology: "chain" | "team" | "graph";
	workspace_strategy: WorkspaceStrategy;
	collaboration_mode: ResolvedCollaborationMode;
	failure_policy: FailurePolicy;
	write_scope_mode?: WriteScopeMode;
	write_scope_mode_source?: WriteScopeModeSource;
	task: string;
	goal?: string;
	acceptance_criteria?: string[];
	constraints?: string[];
	project_cwd: string;
	coms_extension: string;
	ready_timeout_ms: number;
	task_timeout_ms?: number;
	dependency_wait_timeout_ms?: number;
	liveness_timeout_ms?: number;
	cancel_grace_ms?: number;
	ownership_conflicts: OwnershipConflict[];
	agents: Array<{
		kind?: NodeKind;
		command?: string;
		args?: string[];
		working_directory?: string;
		node_id: string;
		attempt_id: string;
		instance_id: string;
		persona_name?: string;
		persona_file?: string;
		persona_source?: string;
		model?: string;
		thinking?: string;
		model_ladder?: ResolvedModelRung[];
		max_attempts?: number;
		tools?: string[];
		extensions?: string[];
		allowed_skills?: string[];
		inherit_extensions?: boolean;
		inherit_mcp?: boolean;
		inherit_skills?: boolean;
		context_files?: boolean;
		role?: string;
		ownership?: string[];
		read_paths?: string[];
		write_paths?: string[];
		ownership_wait_for: string[];
		decision?: PlannedDecision;
		acceptance_criteria?: string[];
		constraints?: string[];
		output_contract?: OutputContract;
		required_checks?: string[];
		dependency_policy?: DependencyPolicy;
		join_policy?: JoinPolicy;
		task_timeout_ms?: number;
		dependency_wait_timeout_ms?: number;
		step?: number;
		predecessor?: string;
		successor?: string;
		inbound_edges?: string[];
		outbound_edges?: string[];
		sub_task: string;
	}>;
}

export interface ResolvedNodeIsolation extends IsolationPolicy {
	/** True only for already-published pre-change factory definition versions lacking isolation fields. */
	legacyUnisolated?: boolean;
}

interface RetainedFactoryFallback {
	persona_name: string;
	persona_file: string;
	persona_source?: string;
	persona_content_sha256: string;
	system_prompt: string;
	system_prompt_sha256: string;
	model: string;
	thinking: string;
	model_ladder?: ResolvedModelRung[];
	tools: { mode: "declared"; names: string[] } | { mode: "inherit" };
	skills: { mode: "declared"; names: string[] } | { mode: "inherit" };
	extensions: { mode: "isolated" | "inherit"; declared: string[]; paths: string[] };
	mcp: { mode: "disabled" | "inherit" };
	context_files?: { mode: "disabled" | "inherit" };
}

interface RetainedFactoryAgent {
	node: PlannedNode;
	decision?: PlannedDecision;
	fallback_spec?: RetainedFactoryFallback;
	persona_name: string;
	persona_file: string;
	system_prompt: string;
	model: string;
	thinking: string;
	model_ladder?: ResolvedModelRung[];
	tools: { mode: "declared"; names: string[] } | { mode: "inherit" };
	skills: { mode: "declared"; names: string[] } | { mode: "inherit" };
	extensions: { mode: "isolated" | "inherit"; declared: string[]; paths: string[] };
	mcp: { mode: "disabled" | "inherit" };
	context_files?: { mode: "disabled" | "inherit" };
}

type RetainedFactoryNode =
	| RetainedFactoryAgent
	| { kind: "command"; node: PlannedNode; decision?: PlannedDecision }
	| { kind: "delegate"; node: PlannedNode; decision?: PlannedDecision };

export interface RetainedFactoryDefinition {
	topology: "chain" | "team" | "graph";
	request_form: "legacy" | "nodes";
	workspace_strategy: WorkspaceStrategy;
	project_cwd: string;
	task: string;
	goal: string;
	acceptance_criteria: string[] | undefined;
	constraints: string[] | undefined;
	collaboration_mode: ResolvedCollaborationMode;
	failure_policy: FailurePolicy;
	coms_extension: string;
	cleanup: CleanupMode;
	cleanup_settle_ms: number;
	ready_timeout_ms: number;
	task_timeout_ms: number | null;
	dependency_wait_timeout_ms: number;
	liveness_timeout_ms: number;
	cancel_grace_ms: number;
	max_total_attempts: number;
	max_total_attempts_source: DecisionPlan["max_total_attempts_source"];
	write_scope_mode?: WriteScopeMode;
	write_scope_mode_source?: WriteScopeModeSource;
	restart?: RestartPolicy;
	warnings?: string[];
	agents: RetainedFactoryNode[];
}

export interface PreparedFallbackSpec {
	reviewerNodeId: string;
	targetNodeId: string;
	def: AgentDef;
	extensions: string[];
	resolvedModel: { model: string; thinking?: string };
	modelLadder?: ResolvedModelRung[];
	isolation: ResolvedNodeIsolation;
	systemPromptSha256: string;
	personaContentSha256: string;
}

export interface PreparedNodeEntry {
	node: PlannedNode;
	def: AgentDef;
	extensions: string[];
	resolvedModel: { model: string; thinking?: string };
	modelLadder?: ResolvedModelRung[];
	isolation: ResolvedNodeIsolation;
}

export interface PreparedPlan {
	topology: "chain" | "team" | "graph";
	task: string;
	cwd: string;
	cleanup: CleanupMode;
	cleanupSettleMs: number;
	goal?: string;
	acceptance_criteria?: string[];
	constraints?: string[];
	form: "legacy" | "nodes";
	collaborationMode: ResolvedCollaborationMode;
	failurePolicy: FailurePolicy;
	writeScope: ResolvedWriteScopeMode;
	nodes: PlannedNode[];
	readyTimeout: number;
	taskTimeout?: number;
	dependencyWaitTimeout?: number;
	livenessTimeout?: number;
	cancelGrace?: number;
	mapped: PreparedNodeEntry[];
	coms: string;
	worker: string;
	piBinary: string;
	commandNodeBinary: string;
	instances: string[];
	inbound: string[][];
	outbound: string[][];
	attempts: string[];
	ownershipSchedule: ReturnType<typeof computeOwnershipSchedule>;
	decisionPlan?: DecisionPlan;
	ladderBudget?: { max_total_attempts: number; max_total_attempts_source: LimitSource; node_count: number };
	fallbackSpecs?: Map<string, PreparedFallbackSpec>;
	lanes?: LaneConfig;
	launchEvidence: LaunchTimeEvidence;
	learnedConstraints?: LearnedConstraintsSnapshot;
	allowedSkills?: Array<string[] | null>;
	thinking: Array<string | null>;
	isolation?: Array<IsolationPolicy | null>;
	/** Resolved `commonExtensions` of the live `bootstrap.json` files; absent when none applies to any node. */
	commonExtensions?: string[];
}

export interface PreparedLaunchData {
	prepared: PreparedPlan;
	fingerprint: string;
	samePlan: (existing: { fingerprint: string; task_id: string; plan_id?: string }) => boolean;
	requestId?: string;
	planId?: string;
	artifactValidation: "standalone" | "publication";
	hasExplicitCleanupPolicy: boolean;
}

export interface PlanningDeps {
	env: NodeJS.ProcessEnv;
	home: string;
	execPath: string;
	extensionDir: string;
	store: SessionStore;
	now: () => number;
	checkHostAvailable: (requireContext: boolean) => void;
	assertNotFactoryRequestId: (requestId: string) => void;
	isFactoryManagedRun: (taskId: string, cwd?: string, loadedManifest?: BootstrapManifest) => boolean;
	reconcileRun: (manifest: BootstrapManifest, persist: boolean) => BootstrapManifest;
	/** Optional test/host hook overriding real CLI binary probing for delegate preflight. */
	preflightDelegate?: (harness: DelegateConfig["harness"], env: NodeJS.ProcessEnv, settings?: DelegatePreflightSettings) => DelegatePreflightResult;
}

function validateDelegateAdapterPlanConfig(
	entry: DelegateHarnessEntry,
	node: { node_id: string; persona: string; sub_task: string; delegate?: DelegateConfig; intervention?: InterventionPolicy; output_contract?: OutputContract },
	cwd: string,
	decision: Pick<RequestedDecision, "field" | "approve" | "reject"> | undefined,
): void {
	// Validate plan-only adapter flags/args and output contract compatibility at planning and retained-definition publication time (before any launch/attempt spend).
	const decisionField = decision
		? (typeof decision.field === "string" && decision.field.trim().length > 0 ? decision.field : DEFAULT_DECISION_FIELD)
		: undefined;
	const decisionApprove = decision && typeof decision.approve === "string" && decision.approve.trim().length > 0
		? decision.approve
		: DEFAULT_DECISION_APPROVE;
	const decisionReject = decision && typeof decision.reject === "string" && decision.reject.trim().length > 0
		? decision.reject
		: DEFAULT_DECISION_REJECT;
	entry.adapter.validateConfig({
		kind: "delegate",
		delegate: node.delegate,
		intervention: node.intervention,
		output_contract: node.output_contract,
		task_id: "",
		token: "",
		session_dir: "",
		project_cwd: cwd,
		coms_dir: "",
		coms_project: "",
		instance_id: node.node_id,
		node_id: node.node_id,
		persona_name: node.persona,
		persona: "",
		tools: [],
		sub_task: node.sub_task,
		startup_message: "",
		ready_timeout_ms: 0,
		topology: "graph",
		...(decisionField !== undefined
			? {
				review_plan: {
					max_total_attempts: 1,
					max_total_attempts_source: "built-in" as const,
					node_count: 1,
					loops: [{
						target: node.node_id,
						reviewer: node.node_id,
						field: decisionField,
						approve: decisionApprove,
						reject: decisionReject,
						on_reject: node.node_id,
						max_revisions: 0,
						max_revisions_source: "built-in" as const,
						on_exhausted: "failed" as const,
						loop_body: [node.node_id],
						members: [node.node_id],
					}],
				},
			}
			: {}),
	});
}

function assertDelegateRequiredChecksUnsupported(
	nodeId: string,
	requiredChecks: readonly string[] | undefined,
	outputContract: OutputContract | undefined,
): void {
	if (requiredChecks?.length || outputContract?.required_checks?.length) {
		throw new Error(`Node ${nodeId}: delegate [verification_evidence]: delegate nodes cannot satisfy required_checks because they have no bootstrap_verify bridge tool`);
	}
}

const COMMAND_NODE_ISOLATION: ResolvedNodeIsolation = {
	inheritExtensions: false,
	inheritMcp: false,
	inheritSkills: false,
	contextFiles: true,
};

export function personaContentSha256(def: AgentDef): string {
	return def.contentSha256 ?? createHash("sha256").update(canonicalJson({
		name: def.name,
		description: def.description,
		tools: def.tools,
		systemPrompt: def.systemPrompt,
		model: def.model ?? null,
		...(def.models !== undefined ? { models: def.models } : {}),
		thinking: def.thinking ?? null,
		extensions: def.extensions ?? null,
		allowedSkills: def.allowedSkills ?? null,
		inherit_extensions: def.inherit_extensions ?? null,
		inherit_mcp: def.inherit_mcp ?? null,
		inherit_skills: def.inherit_skills ?? null,
		context_files: def.context_files ?? null,
		color: def.color ?? null,
	})).digest("hex");
}

function hasNonDefaultIsolation(isolation: IsolationPolicy): boolean {
	return isolation.inheritExtensions || isolation.inheritMcp || isolation.inheritSkills || !isolation.contextFiles;
}

export function plannedOutboundEdges(nodes: ReadonlyArray<PlannedNode>, nodeId: string): string[] {
	return nodes.filter(other => other.inbound_edges.includes(nodeId)).map(other => other.node_id);
}

export const instanceForNode = (nodeId: string, index: number): string =>
	`a${index + 1}-${nodeId.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40)}`;

export function requiredString(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${field} must be a non-empty string without NUL characters`);
	return value;
}

export function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	return requiredString(value, field);
}

export function optionalStringList(value: unknown, field: string, maxItems = 64): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of non-empty strings`);
	if (value.length > maxItems) throw new Error(`${field} must have at most ${maxItems} entries`);
	return value.map((item, idx) => requiredString(item, `${field}[${idx}]`));
}

const INLINE_PERSONA_KEYS = new Set([
	"description",
	"tools",
	"system_prompt",
	"model",
	"models",
	"thinking",
	"skills",
	"inherit_skills",
	"extensions",
	"inherit_extensions",
	"inherit_mcp",
	"context_files",
	"color",
]);

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
	return value;
}

/** Validate and parse optional inline persona definitions carried on a Factory draft. */
export function resolveInlinePersonas(raw: unknown): Map<string, AgentDef> {
	const result = new Map<string, AgentDef>();
	if (raw === undefined) return result;
	if (!isRecord(raw)) throw new Error("Factory draft.personas must be an object");
	if (Object.hasOwn(raw, "__proto__")) throw new Error("Factory draft.personas: reserved persona name \"__proto__\"");
	for (const [rawKey, value] of Object.entries(raw)) {
		const key = rawKey.trim();
		if (!key || !NODE_ID_PATTERN.test(key)) {
			throw new Error(`Factory draft.personas: invalid persona name ${JSON.stringify(rawKey)}`);
		}
		const lower = key.toLowerCase();
		if (result.has(lower)) {
			throw new Error(`Factory draft.personas: duplicate persona name ${JSON.stringify(key)} (names compare case-insensitively)`);
		}
		const label = `Persona ${key}`;
		if (!isRecord(value)) throw new Error(`${label} must be an object`);
		for (const [settingKey, settingVal] of Object.entries(value)) {
			if (!INLINE_PERSONA_KEYS.has(settingKey)) {
				throw new Error(`${label}: unknown setting ${JSON.stringify(settingKey)}`);
			}
			if (settingVal === null) {
				throw new Error(`${label}.${settingKey} cannot be null; omit it to use the default`);
			}
		}
		const systemPrompt = requiredString(value.system_prompt, `${label}.system_prompt`).trim();
		const description = value.description === undefined ? "" : (() => {
			if (typeof value.description !== "string" || value.description.includes("\0")) {
				throw new Error(`${label}.description must be a string without NUL characters`);
			}
			return value.description;
		})();
		const tools = optionalStringList(value.tools, `${label}.tools`);
		if (tools?.some(tool => tool.includes(","))) {
			throw new Error(`${label}.tools entries must be individual tool names without commas`);
		}
		const model = optionalString(value.model, `${label}.model`);
		const models = value.models === undefined ? undefined : (() => {
			if (typeof value.models !== "string" || value.models.includes("\0")) {
				throw new Error(`${label}.models must be a string without NUL characters`);
			}
			return value.models;
		})();
		if (model !== undefined && models !== undefined) {
			throw new Error(`inline:${key} ("model", "models"): cannot declare both \`model:\` and \`models:\` (entry: ${JSON.stringify(models.trim() || "(empty)")}); remove one of them.`);
		}
		const thinking = optionalString(value.thinking, `${label}.thinking`);
		const allowedSkills = optionalStringList(value.skills, `${label}.skills`);
		if (allowedSkills?.includes("none")) {
			throw new Error(`${label}.skills: an empty skills array means no skills; "none" cannot be allowed`);
		}
		const extensions = optionalStringList(value.extensions, `${label}.extensions`);
		const inheritSkills = optionalBoolean(value.inherit_skills, `${label}.inherit_skills`);
		if (allowedSkills !== undefined && inheritSkills === true) {
			throw new Error(`${label} ("skills", "inherit_skills"): an explicit skills list cannot be combined with inherit_skills: true`);
		}
		const inheritExtensions = optionalBoolean(value.inherit_extensions, `${label}.inherit_extensions`);
		const inheritMcp = optionalBoolean(value.inherit_mcp, `${label}.inherit_mcp`);
		const contextFiles = optionalBoolean(value.context_files, `${label}.context_files`);
		const color = optionalString(value.color, `${label}.color`);
		const def: AgentDef = {
			name: key,
			description,
			tools: tools ? tools.join(",") : "",
			systemPrompt,
			file: `inline:${key}`,
			source: "inline",
			...(model !== undefined ? { model } : {}),
			...(models !== undefined ? { models } : {}),
			...(thinking !== undefined ? { thinking } : {}),
			...(extensions !== undefined ? { extensions } : {}),
			...(allowedSkills !== undefined ? { allowedSkills } : {}),
			...(inheritSkills !== undefined ? { inherit_skills: inheritSkills } : {}),
			...(inheritExtensions !== undefined ? { inherit_extensions: inheritExtensions } : {}),
			...(inheritMcp !== undefined ? { inherit_mcp: inheritMcp } : {}),
			...(contextFiles !== undefined ? { context_files: contextFiles } : {}),
			...(color !== undefined ? { color } : {}),
		};
		def.contentSha256 = personaContentSha256(def);
		result.set(lower, def);
	}
	return result;
}

export function optionalTimeoutMs(value: unknown, field: string, min = 100, max = 86_400_000): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
		throw new Error(`${field} must be an integer between ${min} and ${max}`);
	}
	return value as number;
}

/** Which request vocabulary the caller used. Legacy requests name only personas; explicit ones name nodes. */
export function requestForm(requested: RequestedAgent[]): "legacy" | "nodes" {
	return requested.some(agent => agent.persona !== undefined || agent.node_id !== undefined) ? "nodes" : "legacy";
}

const AGENT_ONLY_NODE_SETTINGS = ["persona", "name", "model", "thinking", "skills", "allowed_skills", "tools", "extensions", "context_files"] as const;
const COMMAND_ONLY_NODE_SETTINGS = ["command", "args", "working_directory"] as const;

/** Validate assignments and normalize the legacy `name` form into nodes. Chain order and links are derived here. */
export function normalizeAgents(topology: "chain" | "team" | "graph", requested: RequestedAgent[], projectCwd?: string, delegateOptions: DelegatePlanOptions = { source: "dispatcher" }): PlannedNode[] {
	if (!Array.isArray(requested) || requested.length < 1 || requested.length > 32) throw new Error("Bootstrap requires between 1 and 32 agents");
	if (topology === "graph" && requested.some(agent => agent.name !== undefined && agent.kind !== "command")) {
		throw new Error("Graph topology requires the node form (persona with optional node_id), not the legacy name form");
	}
	if (topology !== "graph" && requested.some(agent => agent.kind === "command") && requested.some(agent => agent.kind !== "command" && agent.name !== undefined)) {
		throw new Error(`${topology} topology cannot mix legacy name assignments with command nodes; use persona and node_id for agent nodes`);
	}
	if (topology !== "graph" && requested.some(agent => agent.depends_on !== undefined)) {
		throw new Error(`depends_on is only supported for topology "graph"`);
	}
	if (topology !== "graph" && requested.some(agent => agent.join_policy !== undefined)) {
		throw new Error(`join_policy is only supported for topology "graph"`);
	}
	const seen = new Set<string>();
	const nodes = requested.map((agent, index): Omit<PlannedNode, "inbound_edges"> & { requested: RequestedAgent } => {
		const raw = agent as unknown as Record<string, unknown>;
		const rawKind = raw.kind;
		const candidateLabel = typeof raw.node_id === "string" && raw.node_id.trim() ? raw.node_id.trim()
			: typeof raw.persona === "string" && raw.persona.trim() ? raw.persona.trim()
			: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim()
			: `agent ${index + 1}`;
		if (rawKind !== undefined && rawKind !== "agent" && rawKind !== "command" && rawKind !== "delegate") {
			throw new Error(`Node ${candidateLabel}: unsupported kind ${JSON.stringify(rawKind)}; expected "agent", "command", or "delegate"`);
		}
		if (rawKind !== "delegate" && raw.delegate !== undefined) {
			throw new Error(`Node ${candidateLabel}: delegate config requires kind "delegate"`);
		}
		if (raw.structured_review !== undefined) {
			throw new Error(`Node ${candidateLabel}: structured_review must be configured inside decision on an agent decision node`);
		}
		if (raw.fallback !== undefined) {
			throw new Error(`Node ${candidateLabel}: fallback must be configured inside decision on an agent decision node`);
		}
		const kind: NodeKind = rawKind ?? "agent";
		let delegate: DelegateConfig | undefined;
		let nodeId: string;
		let persona: string;
		let command: string | undefined;
		let args: string[] | undefined;
		let workingDirectory: string | undefined;
		let subTask: string;
		if (kind === "command") {
			if (agent.node_id === undefined) throw new Error(`Agent ${index + 1}: command node requires node_id`);
			nodeId = requiredString(agent.node_id, "node_id").trim();
			if (!NODE_ID_PATTERN.test(nodeId)) throw new Error(`Unsafe node ID: ${nodeId}`);
			if (seen.has(nodeId.toLowerCase())) throw new Error(`Duplicate node ID: ${nodeId}. Node IDs compare case-insensitively`);
			seen.add(nodeId.toLowerCase());
			for (const setting of AGENT_ONLY_NODE_SETTINGS) {
				if (raw[setting] !== undefined) {
					throw new Error(`Node ${nodeId}: command node cannot declare agent-only setting "${setting}"`);
				}
			}
			if (raw.intervention !== undefined && !resolveRunnerCapabilities({ kind })?.direction_requests) {
				throw new Error(`Node ${nodeId}: command node cannot declare agent-only setting "intervention"`);
			}
			command = validateCommandString(raw.command, `command for ${nodeId}`);
			args = validateCommandArgs(raw.args, `args for ${nodeId}`);
			workingDirectory = projectCwd
				? resolveCommandWorkingDirectory(projectCwd, raw.working_directory, `working_directory for ${nodeId}`)
				: (raw.working_directory === undefined ? undefined : requiredString(raw.working_directory, `working_directory for ${nodeId}`));
			persona = nodeId;
			subTask = agent.sub_task === undefined
				? formatCommandDisplay(command, args)
				: requiredString(agent.sub_task, `sub_task for ${nodeId}`);
		} else if (kind === "delegate") {
			nodeId = requiredString(agent.node_id, `node_id for ${candidateLabel}`).trim();
			if (!NODE_ID_PATTERN.test(nodeId)) throw new Error(`Unsafe node ID: ${nodeId}`);
			if (seen.has(nodeId.toLowerCase())) throw new Error(`Duplicate node ID: ${nodeId}. Node IDs compare case-insensitively`);
			seen.add(nodeId.toLowerCase());
			delegate = normalizeDelegateConfig(raw.delegate, nodeId, {
				intervention: raw.intervention !== undefined,
				decision: raw.decision !== undefined,
				parent: raw.delegation !== undefined,
			}, { provenance: "authored", ...delegateOptions });
			for (const setting of [...AGENT_ONLY_NODE_SETTINGS, ...COMMAND_ONLY_NODE_SETTINGS, "extra_flags", "passthrough_env"]) {
				if (raw[setting] !== undefined) {
					throw new Error(`Node ${nodeId}: delegate cannot declare top-level setting "${setting}"`);
				}
			}
			persona = nodeId;
			subTask = requiredString(agent.sub_task, `sub_task for ${nodeId}`);
		} else {
			const legacy = agent.name !== undefined;
			if (legacy && (agent.persona !== undefined || agent.node_id !== undefined)) throw new Error(`Agent ${index + 1}: specify either name (legacy: it is both the persona and the node ID) or persona with an optional node_id, not both`);
			if (!legacy && agent.persona === undefined) throw new Error(`Agent ${index + 1}: a persona is required (or the legacy name)`);
			persona = requiredString(legacy ? agent.name : agent.persona, legacy ? "Agent name" : "persona").trim();
			if (!NODE_ID_PATTERN.test(persona)) throw new Error(`Unsafe ${legacy ? "agent" : "persona"} name: ${persona}`);
			nodeId = agent.node_id === undefined ? persona : requiredString(agent.node_id, "node_id").trim();
			if (!NODE_ID_PATTERN.test(nodeId)) throw new Error(`Unsafe node ID: ${nodeId}`);
			// Node IDs identify assignments in tools, results and cleanup; persona names may repeat freely.
			if (seen.has(nodeId.toLowerCase())) throw new Error(`Duplicate node ID: ${nodeId}. Give assignments that share a persona distinct node_id values (node IDs compare case-insensitively)`);
			seen.add(nodeId.toLowerCase());
			for (const setting of COMMAND_ONLY_NODE_SETTINGS) {
				if (raw[setting] !== undefined) {
					throw new Error(`Node ${nodeId}: agent node cannot declare command-only setting "${setting}"`);
				}
			}
			subTask = requiredString(agent.sub_task, `sub_task for ${nodeId}`);
		}
		const role = optionalString(agent.role, `role for ${nodeId}`);
		const ownership = optionalStringList(agent.ownership, `ownership for ${nodeId}`);
		const rawReadPaths = optionalStringList(agent.read_paths, `read_paths for ${nodeId}`);
		const rawWritePaths = optionalStringList(agent.write_paths, `write_paths for ${nodeId}`);
		const read_paths = rawReadPaths ? (projectCwd ? normalizeOwnershipPaths(projectCwd, rawReadPaths, `read_paths for ${nodeId}`) : rawReadPaths) : undefined;
		const write_paths = rawWritePaths ? (projectCwd ? normalizeOwnershipPaths(projectCwd, rawWritePaths, `write_paths for ${nodeId}`) : rawWritePaths) : undefined;
		const rawWriteScopePaths = rawWritePaths && projectCwd ? normalizeWriteScopePaths(projectCwd, rawWritePaths, `write_paths for ${nodeId}`) : undefined;
		const write_scope_paths = rawWriteScopePaths && write_paths && JSON.stringify(rawWriteScopePaths) !== JSON.stringify(write_paths)
			? rawWriteScopePaths
			: undefined;
		const acceptance_criteria = optionalStringList(agent.acceptance_criteria, `acceptance_criteria for ${nodeId}`, 32);
		const constraints = optionalStringList(agent.constraints, `constraints for ${nodeId}`, 32);
		const output_contract = agent.output_contract !== undefined ? validateOutputContractSyntax(agent.output_contract, nodeId) : undefined;
		if (output_contract?.required_checks?.some(check => check !== check.trim())) {
			throw new Error(`required_checks for ${nodeId} must not contain leading or trailing whitespace`);
		}
		if (output_contract) {
			const required = new Set([...(output_contract.required_fields ?? []), ...Object.entries(output_contract.properties ?? {}).filter(([, spec]) => spec.required).map(([key]) => key)]);
			for (const field of required) {
				const spec = output_contract.properties?.[field];
				if (!spec) continue;
				const maxRepresentableLength = spec.type === "array" ? 0xffff_ffff
					: spec.type === "string" ? bufferConstants.MAX_STRING_LENGTH : undefined;
				if (maxRepresentableLength !== undefined && spec.min_length !== undefined && spec.min_length > maxRepresentableLength) {
					throw new Error(`Node ${nodeId}: required output field "${field}" has min_length ${spec.min_length}, beyond the maximum representable ${spec.type} length ${maxRepresentableLength}`);
				}
				if (!spec.enum) continue;
				const satisfiable = spec.enum.some(value => {
					const matches = spec.type === "string" ? typeof value === "string"
						: spec.type === "number" ? typeof value === "number"
						: spec.type === "integer" ? typeof value === "number" && Number.isInteger(value)
						: spec.type === "boolean" ? typeof value === "boolean" : false;
					return matches && (!(typeof value === "string") || (spec.min_length === undefined || value.length >= spec.min_length)
						&& (spec.max_length === undefined || value.length <= spec.max_length));
				});
				if (!satisfiable) throw new Error(`Node ${nodeId}: required output field "${field}" has no value satisfying its output contract`);
			}
		}
		const required_checks = optionalStringList(agent.required_checks, `required_checks for ${nodeId}`, 32);
		if (required_checks?.some(check => check !== check.trim())) {
			throw new Error(`required_checks for ${nodeId} must not contain leading or trailing whitespace`);
		}
		if (delegate !== undefined) {
			assertDelegateRequiredChecksUnsupported(nodeId, required_checks, output_contract);
		}
		const intervention = agent.intervention !== undefined ? validateInterventionPolicy(agent.intervention, nodeId) : undefined;
		const task_timeout_ms = optionalTimeoutMs(agent.task_timeout_ms, `task_timeout_ms for ${nodeId}`);
		const dependency_wait_timeout_ms = optionalTimeoutMs(agent.dependency_wait_timeout_ms, `dependency_wait_timeout_ms for ${nodeId}`);
		return {
			...(kind === "command" ? { kind: "command" as const, command, args, ...(workingDirectory !== undefined ? { working_directory: workingDirectory } : {}) } : {}),
			...(delegate !== undefined ? { kind: "delegate" as const, delegate } : {}),
			node_id: nodeId, persona, sub_task: subTask,
			...(role !== undefined ? { role } : {}),
			...(ownership !== undefined ? { ownership } : {}),
			...(read_paths !== undefined ? { read_paths } : {}),
			...(write_paths !== undefined ? { write_paths } : {}),
			...(write_scope_paths !== undefined ? { write_scope_paths } : {}),
			...(acceptance_criteria !== undefined ? { acceptance_criteria } : {}),
			...(constraints !== undefined ? { constraints } : {}),
			...(output_contract !== undefined ? { output_contract } : {}),
			...(required_checks !== undefined ? { required_checks } : {}),
			...(intervention !== undefined ? { intervention } : {}),
			...(task_timeout_ms !== undefined ? { task_timeout_ms } : {}),
			...(dependency_wait_timeout_ms !== undefined ? { dependency_wait_timeout_ms } : {}),
			step: agent.step, predecessor: agent.predecessor, successor: agent.successor, requested: agent,
		};
	});
	if (topology === "team") {
		if (nodes.some(node => node.step !== undefined || node.predecessor || node.successor)) throw new Error("Team agents cannot declare chain links or steps");
		if (nodes.some(node => node.requested.dependency_policy !== undefined)) throw new Error("Team agents cannot declare a dependency policy: a team has no dependencies");
		if (nodes.some(node => node.dependency_wait_timeout_ms !== undefined)) throw new Error("Team agents cannot declare a dependency wait timeout: a team has no dependencies");
		return nodes.map(({ requested: _requested, step: _step, predecessor: _predecessor, successor: _successor, ...node }) => ({ ...node, inbound_edges: [] }));
	}
	if (topology === "graph") {
		if (nodes.some(node => node.step !== undefined || node.predecessor || node.successor)) {
			throw new Error("Graph nodes cannot declare chain steps, predecessor, or successor; use depends_on");
		}
		const byLowerId = new Map(nodes.map(node => [node.node_id.toLowerCase(), node]));
		const planned = nodes.map(node => {
			const rawDeps = optionalStringList(node.requested.depends_on, `depends_on for ${node.node_id}`);
			const inboundEdges: string[] = [];
			const seenDeps = new Set<string>();
			for (const dep of rawDeps ?? []) {
				const target = byLowerId.get(dep.trim().toLowerCase());
				if (!target) throw new Error(`Unknown dependency "${dep}" for node ${node.node_id}`);
				if (target.node_id === node.node_id) throw new Error(`Node ${node.node_id} cannot depend on itself`);
				if (seenDeps.has(target.node_id)) throw new Error(`Duplicate dependency "${target.node_id}" for node ${node.node_id}`);
				seenDeps.add(target.node_id);
				inboundEdges.push(target.node_id);
			}
			if (inboundEdges.length === 0) {
				if (node.requested.dependency_policy !== undefined) throw new Error(`${node.node_id} has no dependencies, so it cannot declare a dependency policy`);
				if (node.dependency_wait_timeout_ms !== undefined) throw new Error(`${node.node_id} has no dependencies, so it cannot declare a dependency wait timeout`);
			} else if (node.requested.dependency_policy !== undefined && !(DEPENDENCY_POLICIES as readonly string[]).includes(node.requested.dependency_policy)) {
				throw new Error(`dependency_policy for ${node.node_id} must be ${DEPENDENCY_POLICIES.join(" or ")}`);
			}
			if (inboundEdges.length <= 1 && node.requested.join_policy !== undefined) {
				throw new Error(`${node.node_id} is not a join (it has ${inboundEdges.length} ${inboundEdges.length === 1 ? "dependency" : "dependencies"}), so it cannot declare join_policy`);
			}
			if (node.requested.join_policy !== undefined && !(JOIN_POLICIES as readonly string[]).includes(node.requested.join_policy)) {
				throw new Error(`join_policy for ${node.node_id} must be ${JOIN_POLICIES.join(" or ")}`);
			}
			const joinPolicy: JoinPolicy | undefined = inboundEdges.length > 1
				? ((node.requested.join_policy as JoinPolicy | undefined) ?? "all_success")
				: undefined;
			const policy: DependencyPolicy | undefined = inboundEdges.length > 0
				? ((node.requested.dependency_policy as DependencyPolicy | undefined) ?? (joinPolicy === "allow_partial" ? "allow_partial" : "require_success"))
				: undefined;
			if (joinPolicy === "all_success" && policy === "allow_partial") {
				throw new Error(`${node.node_id} cannot combine join_policy "all_success" with dependency_policy "allow_partial"`);
			}
			const { requested: _requested, step: _step, predecessor: _p, successor: _s, ...rest } = node;
			return {
				...rest,
				inbound_edges: inboundEdges,
				...(inboundEdges[0] !== undefined ? { predecessor: inboundEdges[0] } : {}),
				...(policy !== undefined ? { dependency_policy: policy } : {}),
				...(joinPolicy !== undefined ? { join_policy: joinPolicy } : {}),
			};
		});
		// Detect dependency cycles (3-color DFS).
		const visitState = new Map<string, "visiting" | "visited">();
		const plannedById = new Map(planned.map(node => [node.node_id, node]));
		const visit = (id: string, stack: string[]) => {
			const state = visitState.get(id);
			if (state === "visited") return;
			if (state === "visiting") {
				const cycle = [...stack.slice(stack.indexOf(id)), id];
				throw new Error(`Dependency cycle detected in graph: ${cycle.join(" -> ")}`);
			}
			visitState.set(id, "visiting");
			for (const dep of plannedById.get(id)!.inbound_edges) visit(dep, [...stack, id]);
			visitState.set(id, "visited");
		};
		for (const node of planned) visit(node.node_id, []);
		return planned;
	}
	const explicitSteps = nodes.some(node => node.step !== undefined);
	if (explicitSteps) {
		if (nodes.some(node => !Number.isInteger(node.step) || node.step! < 1 || node.step! > nodes.length)) throw new Error("Chain steps must be contiguous integers from 1 to the number of agents");
		nodes.sort((a, b) => a.step! - b.step!);
		if (nodes.some((node, i) => node.step !== i + 1)) throw new Error("Chain steps must be unique and contiguous");
	}
	const form = requestForm(requested);
	return nodes.map((node, i) => {
		const predecessor = nodes[i - 1]?.node_id;
		const successor = nodes[i + 1]?.node_id;
		const declared = node.requested;
		if (i === 0 && declared.dependency_policy !== undefined) throw new Error(`${node.node_id} is the first step and has no dependency, so it cannot declare a dependency policy`);
		if (i === 0 && node.dependency_wait_timeout_ms !== undefined) throw new Error(`${node.node_id} is the first step and has no dependency, so it cannot declare a dependency wait timeout`);
		let dependency: { dependency_policy: DependencyPolicy } | undefined;
		if (i > 0) {
			if (declared.dependency_policy !== undefined && !(DEPENDENCY_POLICIES as readonly string[]).includes(declared.dependency_policy)) throw new Error(`dependency_policy for ${node.node_id} must be ${DEPENDENCY_POLICIES.join(" or ")}`);
			// New-format plans require a successful predecessor unless told otherwise; the legacy form keeps its original allowance.
			const policy = (declared.dependency_policy as DependencyPolicy | undefined) ?? (form === "nodes" ? "require_success" : "allow_partial");
			dependency = { dependency_policy: policy };
		}
		// The chain's ends may be named "dispatcher" (or left empty) by callers.
		const end = (value: string) => ["", "dispatcher"].includes(value.trim().toLowerCase());
		if (node.predecessor !== undefined && (predecessor ? node.predecessor.trim().toLowerCase() !== predecessor.toLowerCase() : !end(node.predecessor))) throw new Error(`Invalid predecessor for ${node.node_id}`);
		if (node.successor !== undefined && (successor ? node.successor.trim().toLowerCase() !== successor.toLowerCase() : !end(node.successor))) throw new Error(`Invalid successor for ${node.node_id}`);
		const { requested: _requested, predecessor: _p, successor: _s, ...rest } = node;
		return { ...rest, step: i + 1, inbound_edges: predecessor ? [predecessor] : [], predecessor, successor, ...dependency };
	});
}

/** True when `ancestor` names a strict parent directory of `descendant` on component boundaries. */
function isStrictAncestorPath(ancestor: string, descendant: string): boolean {
	if (ancestor === descendant) return false;
	return ancestor === "/" ? descendant.startsWith("/") : descendant.startsWith(`${ancestor}/`);
}

/** Reject publication-ambiguous lexical artifact paths without normalizing away the caller's literal spelling. */
function assertPublishableRequiredArtifactPath(artifactPath: string): void {
	if (artifactPath.endsWith("/")) {
		throw new Error(`required artifact path "${artifactPath}" ends with "/", which denotes a directory, but required artifacts must be files`);
	}
	const segments = artifactPath.split("/");
	if (segments.includes("..")) {
		throw new Error(`required artifact path "${artifactPath}" contains a ".." traversal segment, which is not allowed in published required_artifact_paths`);
	}
	if (segments[segments.length - 1] === ".") {
		throw new Error(`required artifact path "${artifactPath}" ends with ".", which denotes a directory, but required artifacts must be files`);
	}
}

/** Validate required output paths with strict publication rules or standalone compatibility rules. */
export function validateRequiredArtifactPaths(
	nodes: PlannedNode[],
	cwd: string,
	mode: "standalone" | "publication",
): void {
	const publication = mode === "publication";
	const realCwd = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
	const directoryOnlyPaths = new Set([
		resolve(cwd),
		resolve(cwd, ".pi"),
		resolve(cwd, ".pi", "agent-sessions"),
		realCwd,
		resolve(realCwd, ".pi"),
		resolve(realCwd, ".pi", "agent-sessions"),
	]);
	for (const node of nodes) {
		const seenResolved: Array<{ artifactPath: string; resolved: string; traversedDirs: ReadonlySet<string> }> = [];
		for (const artifactPath of node.output_contract?.required_artifact_paths ?? []) {
			try {
				if (!publication) {
					const resolved = resolveStandaloneRequiredArtifactPath(cwd, cwd, artifactPath, directoryOnlyPaths);
					if (directoryOnlyPaths.has(resolved)) {
						throw new Error(`required artifact path "${artifactPath}" is a directory, but required artifacts must be files`);
					}
					continue;
				}
				assertPublishableRequiredArtifactPath(artifactPath);
				const { path: resolved, traversedDirs } = resolvePublishableRequiredArtifactPath(cwd, artifactPath);
				if (directoryOnlyPaths.has(resolved) || (existsSync(resolved) && statSync(resolved).isDirectory())) {
					throw new Error(`required artifact path "${artifactPath}" is a directory, but required artifacts must be files`);
				}
				if (traversedDirs.has(resolved)) {
					throw new Error(`conflicting required artifact path "${artifactPath}" cannot resolve to a regular file because it already traversed "${resolved}" as a directory`);
				}
				const descendantConflict = seenResolved.find(prior => isStrictAncestorPath(prior.resolved, resolved) || isStrictAncestorPath(resolved, prior.resolved));
				if (descendantConflict) {
					throw new Error(`conflicting required artifact paths "${descendantConflict.artifactPath}" and "${artifactPath}" cannot both be regular files`);
				}
				const traversalConflict = seenResolved.find(prior => traversedDirs.has(prior.resolved) || prior.traversedDirs.has(resolved));
				if (traversalConflict) {
					throw new Error(`conflicting required artifact paths "${traversalConflict.artifactPath}" and "${artifactPath}" conflict between a required file and a traversed directory`);
				}
				seenResolved.push({ artifactPath, resolved, traversedDirs });
			} catch (error) { throw new Error(`Node ${node.node_id}: required_artifact_paths: ${errorMessage(error)}`); }
		}
	}
}

/** Check write access only when creating a new run; request-ID replay is read/reconciliation-only. */
export function assertManagedSessionParent(cwd: string): void {
	let deepestExisting = cwd;
	for (const managedPath of [join(cwd, ".pi"), join(cwd, ".pi", "agent-sessions")]) {
		try {
			const info = lstatSync(managedPath);
			if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Managed session path is not a directory: ${managedPath}`);
			deepestExisting = managedPath;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	try { accessSync(deepestExisting, constants.W_OK | constants.X_OK); }
	catch (error) { throw new Error(`Managed session path parent is not writable and traversable: ${deepestExisting}: ${errorMessage(error)}`); }
}

function resolveComsExtension(extensionDir: string, cwd: string, explicit?: string): string {
	const candidates = explicit ? [resolve(cwd, explicit)] : [join(cwd, "extensions", "coms.ts"), join(extensionDir, "coms.ts")];
	for (const candidate of candidates) {
		try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.R_OK); return realpathSync(candidate); } } catch { /* try next */ }
	}
	throw new Error(`Required Coms extension not found. Install extensions/coms.ts in the project or pass coms_extension as an absolute path. Checked: ${candidates.join(", ")}`);
}

export function validateFirstAttempts({ decisionPlan, nodes }: { decisionPlan?: DecisionPlan; nodes: PlannedNode[] }): void {
	if (decisionPlan && decisionPlan.max_total_attempts < nodes.length) {
		throw new Error("max_total_attempts must cover the first attempt of every planned node");
	}
}

/** Validate a request and resolve everything a launch needs, without touching Host or the filesystem state. */
export function preparePlan(
	deps: Pick<PlanningDeps, "env" | "home" | "execPath" | "extensionDir" | "checkHostAvailable" | "preflightDelegate">,
	request: GenerateRequest,
	model?: { provider: string; id: string },
	checkManagedSessionParent = true,
	artifactValidation: "standalone" | "publication" | "defer" = "standalone",
): PreparedPlan {
	if (process.platform === "win32") throw new Error("Bootstrap currently requires POSIX /bin/sh; Windows launching is not supported");
	if (artifactValidation !== "publication" && request.restart !== undefined) {
		throw new Error("restart applies only to factory definitions; direct runs and dry-run staging do not support restart.");
	}
	if (request.topology !== "chain" && request.topology !== "team" && request.topology !== "graph") throw new Error("Invalid topology");
	if (request.cleanup !== undefined && request.cleanup !== "on_success" && request.cleanup !== "manual") {
		throw new Error('cleanup must be "on_success" or "manual"');
	}
	const cleanup = request.cleanup ?? (request.topology === "graph" ? "on_success" : "manual");
	const cleanupSettleMs = optionalTimeoutMs(request.cleanup_settle_ms, "cleanup_settle_ms", 0, MAX_CLEANUP_SETTLE_MS) ?? DEFAULT_CLEANUP_SETTLE_MS;
	const requestedStrategy = (request as { workspace_strategy?: unknown }).workspace_strategy;
	if (requestedStrategy !== undefined && requestedStrategy !== WORKSPACE_STRATEGY) {
		throw new Error(`Unsupported workspace_strategy ${JSON.stringify(requestedStrategy)}: only "${WORKSPACE_STRATEGY}" is supported in this release`);
	}
	requiredString(request.task, "task");
	const goal = optionalString(request.goal, "goal");
	const acceptance_criteria = optionalStringList(request.acceptance_criteria, "acceptance_criteria", 32);
	const constraints = optionalStringList(request.constraints, "constraints", 32);
	if (request.use_learned_constraints !== undefined && typeof request.use_learned_constraints !== "boolean") {
		throw new Error("use_learned_constraints must be a boolean");
	}
	if (request.use_factory_knowledge !== undefined && typeof request.use_factory_knowledge !== "boolean") {
		throw new Error("use_factory_knowledge must be a boolean");
	}
	if (!isAbsolute(requiredString(request.project_cwd, "project_cwd"))) throw new Error("project_cwd must be absolute");
	let cwd: string;
	try { cwd = realpathSync(request.project_cwd); }
	catch (error) { throw new Error(`project_cwd: ${errorMessage(error)}`); }
	if (!statSync(cwd).isDirectory()) throw new Error("project_cwd must be a directory");
	if (checkManagedSessionParent) assertManagedSessionParent(cwd);
	if (request.collaboration_mode !== undefined && !(COLLABORATION_MODES as readonly string[]).includes(request.collaboration_mode)) {
		throw new Error(`collaboration_mode must be ${COLLABORATION_MODES.join(" or ")}`);
	}
	if (request.failure_policy !== undefined && !(FAILURE_POLICIES as readonly string[]).includes(request.failure_policy)) {
		throw new Error(`failure_policy must be ${FAILURE_POLICIES.join(" or ")}`);
	}
	const form = requestForm(request.agents);
	const collaborationMode: ResolvedCollaborationMode = (request.collaboration_mode as CollaborationMode | undefined)
		?? (form === "nodes" ? "independent" : "legacy");
	const failurePolicy: FailurePolicy = (request.failure_policy as FailurePolicy | undefined) ?? "independent";
	const nodes = normalizeAgents(request.topology, request.agents, cwd, { source: artifactValidation === "publication" ? "plan_file" : "dispatcher" });
	// Fail closed unless an executable delegate runtime (production adapter or opt-in test stub) is registered.
	const stubEnabled = deps.env[STUB_DELEGATE_FLAG] === "1";
	for (const node of nodes) {
		if (node.kind !== "delegate") continue;
		if (stubEnabled) {
			requireDelegateTranscripts();
			const caps = resolveStubDelegateCapabilities(node, deps.env) ?? stubDelegateAdapter.capabilities;
			if (node.delegate?.revision === "resume" && caps.loop_revision_mode !== "resumable_session") throw new Error(`Node ${node.node_id}: stub delegate has no resumable_session`);
			continue;
		}
		const entry = getDelegateHarnessEntry(node.delegate?.harness);
		if (entry && node.delegate) {
			requireDelegateTranscripts();
			const requestedDecision = request.agents.find(
				agent => agent.decision !== undefined && (agent.node_id ?? agent.persona)?.trim() === node.node_id,
			)?.decision;
			validateDelegateAdapterPlanConfig(entry, node, cwd, requestedDecision);
			const preflightSettings = { auth: resolveDelegateAuth(node.delegate), passthrough_env: node.delegate.passthrough_env };
			const preflight = deps.preflightDelegate
				? deps.preflightDelegate(node.delegate.harness, deps.env, preflightSettings)
				: probeDelegatePreflight(node.delegate.harness, deps.env, preflightSettings);
			if (!preflight.ok) {
				throw new Error(`Node ${node.node_id}: delegate [${preflight.errorClass}]: ${preflight.reason}`);
			}
			continue;
		}
		throw new Error(`Node ${node.node_id}: delegate runtime is not registered`);
	}
	if (artifactValidation !== "defer") validateRequiredArtifactPaths(nodes, cwd, artifactValidation);
	const readyTimeout = request.ready_timeout_ms ?? 60_000;
	if (!Number.isInteger(readyTimeout) || readyTimeout < 100 || readyTimeout > 300_000) throw new Error("ready_timeout_ms must be an integer between 100 and 300000");
	const taskTimeout = optionalTimeoutMs(request.task_timeout_ms, "task_timeout_ms");
	const dependencyWaitTimeout = optionalTimeoutMs(request.dependency_wait_timeout_ms, "dependency_wait_timeout_ms");
	const livenessTimeout = optionalTimeoutMs(request.liveness_timeout_ms, "liveness_timeout_ms");
	const cancelGrace = optionalTimeoutMs(request.cancel_grace_ms, "cancel_grace_ms", 0, 300_000);
	const agentDir = piAgentDir(deps.env, deps.home);
	const globalConfigPath = join(agentDir, "bootstrap.json");
	const projectConfigPath = join(cwd, ".pi", "bootstrap.json");
	const globalConfig = readBootstrapConfig(globalConfigPath);
	const projectConfig = readBootstrapConfig(projectConfigPath);
	const aliases = new Map([
		...readModelAliases(globalConfigPath, globalConfig),
		...readModelAliases(projectConfigPath, projectConfig),
	]);
	const globalLimits = validateGraphLimits(globalConfigPath, globalConfig.graph);
	const projectLimits = validateGraphLimits(projectConfigPath, projectConfig.graph);
	const globalIsolation = validateIsolationConfig(globalConfigPath, globalConfig.isolation);
	const projectIsolation = validateIsolationConfig(projectConfigPath, projectConfig.isolation);
	if (globalConfig.lanes !== undefined) {
		throw new Error(`${globalConfigPath}: "lanes" is only supported in project .pi/bootstrap.json`);
	}
	if (request.write_scope_mode !== undefined && !(WRITE_SCOPE_MODES as readonly unknown[]).includes(request.write_scope_mode)) {
		throw new Error(`write_scope_mode must be ${WRITE_SCOPE_MODES.join(" or ")}`);
	}
	const globalWriteScope = validateWriteScopeConfig(globalConfigPath, globalConfig.writeScope);
	const projectWriteScope = validateWriteScopeConfig(projectConfigPath, projectConfig.writeScope);
	const writeScope = resolveWriteScopeMode({
		explicit: request.write_scope_mode,
		project: projectWriteScope,
		global: globalWriteScope,
	});
	const lanes = validateLaneConfig(projectConfigPath, projectConfig.lanes);
	const launchEvidence = resolveLaunchTimeEvidence({
		cwd,
		constraints,
		includeLearnedConstraints: request.use_learned_constraints === true,
		includeFactoryKnowledge: request.use_factory_knowledge === true,
	});
	const learnedConstraints = launchEvidence.learned_constraints;
	const hasAgentNode = nodes.some(node => node.kind !== "command" && node.kind !== "delegate");
	const inlinePersonas = resolveInlinePersonas(request.personas);
	let available: AgentDef[] | undefined;
	const scannedAgents = () => (available ??= hasAgentNode ? scanAgents(cwd, agentDir) : []);
	const builderLadderTries = new Map<string, number>();
	for (const agent of request.agents) {
		const targetRef = agent.decision?.on_reject;
		if (typeof targetRef !== "string" || !targetRef.trim()) continue;
		const targetNode = nodes.find(node => node.node_id.toLowerCase() === targetRef.trim().toLowerCase());
		if (!targetNode || targetNode.kind === "command" || targetNode.kind === "delegate") continue;
		const inlineDef = inlinePersonas.get(targetNode.persona.toLowerCase());
		const def = inlineDef ?? scannedAgents().find(candidate => candidate.name.toLowerCase() === targetNode.persona.toLowerCase());
		if (!def || def.models === undefined) continue;
		try {
			const ladder = resolveModelLadder(def, aliases);
			if (ladder) builderLadderTries.set(targetNode.node_id, totalLadderTries(ladder));
		} catch {
			// Deferred to resolvePersonaEntry so the persona error keeps its standard label.
		}
	}
	const decisionPlan = planDecisions(request, nodes, projectLimits, globalLimits, undefined, {
		allowMaxTotalAttemptsWithoutDecision: true,
		...(builderLadderTries.size > 0 ? { builderLadderTries } : {}),
	});
	for (const node of nodes) {
		if (node.kind === "delegate" && decisionPlan?.decisions.has(node.node_id)) {
			const caps = deps.env[STUB_DELEGATE_FLAG] === "1"
				? resolveStubDelegateCapabilities(node, deps.env)
				: getDelegateHarnessEntry(node.delegate?.harness)?.capabilities;
			if (caps && (!caps.decision_verdicts || !caps.native_schema_output)) {
				throw new Error(`Node ${node.node_id}: delegate [native_schema_output]: adapter cannot back a Decision node`);
			}
		}
		if (node.intervention?.choices.some(choice => choice.route) && !decisionPlan?.decisions.has(node.node_id)) {
			throw new Error(`Node ${node.node_id}: only an intervention-enabled decision node may offer routing choices`);
		}
	}

	const globalCommon = validateCommonExtensionsConfig(globalConfigPath, globalConfig.commonExtensions);
	const projectCommon = validateCommonExtensionsConfig(projectConfigPath, projectConfig.commonExtensions);
	// The project's installed copy of an `npm:` extension is preferred over the global one, as in Pi. A package the
	// global file lists is the exception: every `npm:` declaration of it loads the global copy, so a checkout cannot supply its
	// code and two differing copies never load together.
	const globalNpmRoot = join(agentDir, "npm", "node_modules");
	const projectFirstNpmRoots = [join(cwd, ".pi", "npm", "node_modules"), globalNpmRoot];
	const npmName = (entry: string) => entry.trim().startsWith("npm:") ? entry.trim().slice("npm:".length).trim() : undefined;
	const globalPackages = new Set(globalCommon.map(npmName));
	const resolveDeclared = (base: string, entries: string[], fallbackDirs: string[]) => entries.flatMap(entry => {
		const name = npmName(entry);
		const npmRoots = name !== undefined && globalPackages.has(name) ? [globalNpmRoot] : projectFirstNpmRoots;
		return resolveExtensionPaths(base, [entry], fallbackDirs, npmRoots).map(path => realpathSync(path));
	});
	const commonDeclarations = [
		// Relative entries resolve only beside the file that lists them, so a project cannot shadow a global entry.
		{ configPath: globalConfigPath, entries: globalCommon, base: agentDir, fallbackDirs: [] },
		{ configPath: projectConfigPath, entries: projectCommon, base: cwd, fallbackDirs: [join(cwd, ".pi", "extensions")] },
	];
	let commonExtensions: string[] | undefined;
	// Resolved on first use, so a plan without agent nodes never depends on them.
	const resolveCommonExtensions = () => commonExtensions ??= [...new Set(commonDeclarations.flatMap(({ configPath, entries, base, fallbackDirs }) => {
		try { return resolveDeclared(base, entries, fallbackDirs); }
		catch (error) { throw new Error(`${configPath}: "commonExtensions": ${errorMessage(error)}`); }
	}))];

	const maxRevisionsCeiling = Math.min(projectLimits.ceilings.maxRevisions ?? Infinity, globalLimits.ceilings.maxRevisions ?? Infinity);
	const resolvePersonaEntry = (label: string, persona: string) => {
		const inlineDef = inlinePersonas.get(persona.toLowerCase());
		const def = inlineDef ?? scannedAgents().find(candidate => candidate.name.toLowerCase() === persona.toLowerCase());
		if (!def) {
			const availableNames = [...new Set([...inlinePersonas.values(), ...scannedAgents()].map(candidate => candidate.name))];
			throw new Error(`${label}: Agent "${persona}" not found. Available: ${availableNames.join(", ") || "none"}`);
		}
		try {
			if (def.allowedSkills?.includes("none")) {
				throw new Error(`${def.file} ("skills"): An empty \`skills:\` field means no skills. A skill named "none" cannot be allowed.`);
			}
			const isolation: ResolvedNodeIsolation = resolveIsolationPolicy(def, projectIsolation, globalIsolation);
			// Project extensions win; a global persona also finds extensions beside its own agents directory.
			const searchDirs = def.source === "inline"
				? [deps.extensionDir]
				: [join(dirname(dirname(def.file)), "extensions"), deps.extensionDir];
			// Resolved first, so a missing global package is reported against the file that lists it.
			const common = resolveCommonExtensions();
			const own = resolveDeclared(cwd, def.extensions ?? [], searchDirs);
			// Common extensions load first, so the persona's footer wins; one the persona declares itself keeps the persona's place.
			const extensions = [...common.filter(path => !own.includes(path)), ...own];
			const modelLadder = resolveModelLadder(def, aliases);
			if (modelLadder) {
				const totalTries = modelLadder.reduce((sum, rung) => sum + rung.tries, 0);
				if (totalTries - 1 > maxRevisionsCeiling) {
					throw new Error(`${def.file} ("models"): model ladder totals ${totalTries} tries (${totalTries - 1} revisions), exceeding the configured maxRevisions ceiling (${maxRevisionsCeiling} revisions, ${maxRevisionsCeiling + 1} tries max); ladders are never trimmed.`);
				}
			}
			const resolvedModel = modelLadder
				? { model: modelLadder[0]!.model, ...(modelLadder[0]!.thinking !== undefined ? { thinking: modelLadder[0]!.thinking } : {}) }
				: resolveModel(def, model, aliases);
			return { def, extensions, resolvedModel, ...(modelLadder ? { modelLadder } : {}), isolation };
		} catch (error) { throw new Error(`${label}: ${errorMessage(error)}`); }
	};

	const mapped = nodes.map((node): PreparedNodeEntry => {
		if (node.kind === "command" || node.kind === "delegate") {
			return {
				node,
				def: { name: node.node_id, description: "", tools: "", systemPrompt: "", file: "", source: undefined, allowedSkills: undefined, extensions: undefined },
				extensions: [],
				resolvedModel: { model: "(none)", thinking: undefined },
				isolation: COMMAND_NODE_ISOLATION,
			};
		}
		return { node, ...resolvePersonaEntry(`Node ${node.node_id}`, node.persona) };
	});
	const fallbackSpecs = new Map<string, PreparedFallbackSpec>();
	if (decisionPlan) {
		for (const [reviewerNodeId, decision] of decisionPlan.decisions) {
			if (!decision.fallback) continue;
			const resolved = resolvePersonaEntry(`Node ${reviewerNodeId} fallback`, decision.fallback.persona);
			const systemPromptSha256 = createHash("sha256").update(resolved.def.systemPrompt).digest("hex");
			const contentSha256 = personaContentSha256(resolved.def);
			const uniqueExtensions = [...new Set(resolved.extensions)];
			const tools = parseToolList(resolved.def.tools);
			const resolvedSkills = effectiveAllowedSkills(resolved.def.allowedSkills, resolved.isolation);
			decision.fallback = {
				persona: resolved.def.name,
				persona_file: resolved.def.file,
				...(resolved.def.source !== undefined ? { persona_source: resolved.def.source } : {}),
				persona_content_sha256: contentSha256,
				model: resolved.resolvedModel.model,
				...(resolved.resolvedModel.thinking !== undefined ? { thinking: resolved.resolvedModel.thinking } : {}),
				...(resolved.modelLadder ? { model_ladder: resolved.modelLadder } : {}),
				tools,
				extensions: uniqueExtensions,
				...(resolvedSkills !== undefined ? { allowed_skills: resolvedSkills } : {}),
				inherit_extensions: resolved.isolation.inheritExtensions,
				inherit_mcp: resolved.isolation.inheritMcp,
				inherit_skills: resolved.isolation.inheritSkills,
				context_files: resolved.isolation.contextFiles,
				system_prompt_sha256: systemPromptSha256,
			};
			fallbackSpecs.set(reviewerNodeId, {
				reviewerNodeId,
				targetNodeId: decision.on_reject,
				...resolved,
				extensions: uniqueExtensions,
				systemPromptSha256,
				personaContentSha256: contentSha256,
			});
		}
	}
	const coms = hasAgentNode || artifactValidation === "publication" ? resolveComsExtension(deps.extensionDir, cwd, request.coms_extension) : "";
	const worker = realpathSync(join(deps.extensionDir, "bootstrap", "worker.ts"));
	accessSync(worker, constants.R_OK);
	const hasCommandNode = nodes.some(node => node.kind === "command");
	const hasDelegateNode = nodes.some(node => node.kind === "delegate");
	if (hasCommandNode) accessSync(realpathSync(join(deps.extensionDir, "bootstrap", "command-runner.ts")), constants.R_OK);
	if (hasDelegateNode) {
		accessSync(realpathSync(join(deps.extensionDir, "bootstrap", "node-runner.ts")), constants.R_OK);
		if (stubEnabled) executableOnPath("bootstrap-fake-delegate", deps.env);
	}
	const commandNodeBinary = hasCommandNode || hasDelegateNode ? resolveNodeBinary(deps.env, deps.execPath, cwd) : "";
	const piBinary = hasAgentNode ? executableOnPath("pi", deps.env) : "";
	if (nodes.some(node => (resolveRunnerCapabilities(node)?.launch_mode ?? "host_terminal") === "host_terminal")) deps.checkHostAvailable(false);
	// The worker instance is derived from the node (unique), never from the persona (which may repeat).
	const instances = mapped.map(({ node }, i) => instanceForNode(node.node_id, i));
	const instanceByNodeId = new Map(mapped.map(({ node }, i) => [node.node_id, instances[i]]));
	const inbound = mapped.map(({ node }) => node.inbound_edges.map(sourceId => instanceByNodeId.get(sourceId)!));
	const outbound = mapped.map(({ node }) => plannedOutboundEdges(nodes, node.node_id).map(destId => instanceByNodeId.get(destId)!));
	const attempts = instances.map(instance => `${instance}.1`);
	const ownershipSchedule = computeOwnershipSchedule(mapped.map(({ node }, i) => ({
		node_id: node.node_id,
		instance_id: instances[i],
		read_paths: node.read_paths,
		write_paths: node.write_paths,
	})));
	const allowedSkills = mapped.some(({ node, def }) => node.kind !== "command" && def.allowedSkills !== undefined)
		? mapped.map(({ node, def }) => node.kind === "command" ? null : (def.allowedSkills ?? null))
		: undefined;
	const thinking = mapped.map(({ node, resolvedModel }) => node.kind === "command" ? null : (resolvedModel.thinking ?? null));
	const isolation = mapped.some(({ node, isolation }) => node.kind !== "command" && hasNonDefaultIsolation(isolation))
		? mapped.map(({ node, isolation }) => node.kind === "command" ? null : { inheritExtensions: isolation.inheritExtensions, inheritMcp: isolation.inheritMcp, inheritSkills: isolation.inheritSkills, contextFiles: isolation.contextFiles })
		: undefined;
	const hasFallbackLadder = [...fallbackSpecs.values()].some(spec => spec.modelLadder !== undefined);
	const hasModelLadder = mapped.some(entry => entry.modelLadder !== undefined) || hasFallbackLadder;
	if (!hasModelLadder && !decisionPlan && request.max_total_attempts !== undefined) {
		throw new Error("max_total_attempts requires a decision node");
	}
	let ladderBudget: PreparedPlan["ladderBudget"];
	if (hasModelLadder) {
		const loopBuilderIds = new Set(decisionPlan ? [...decisionPlan.decisions.values()].map(d => d.on_reject) : []);
		const extraLadderTries = mapped.reduce(
			(sum, entry) => sum + (entry.modelLadder && !loopBuilderIds.has(entry.node.node_id) ? totalLadderTries(entry.modelLadder) - 1 : 0),
			0,
		);
		const loopAndFallbackNeed = decisionPlan ? computeLoopAndFallbackBudget(decisionPlan.decisions.values()) : 0;
		const uncappedNeed = nodes.length + loopAndFallbackNeed + extraLadderTries;
		const resolvedBudget = resolveConfiguredLimit("maxTotalAttempts", "max_total_attempts", request.max_total_attempts, uncappedNeed, projectLimits, globalLimits);
		if (resolvedBudget.value < nodes.length) {
			throw new Error(`max_total_attempts (${resolvedBudget.value} from ${resolvedBudget.source}) cannot cover every node's first attempt (${nodes.length} required)`);
		}
		if (decisionPlan) {
			const fallbackDecision = [...decisionPlan.decisions.values()].find(d => d.fallback !== undefined);
			if (fallbackDecision) {
				const fbTries = fallbackTriesOf(fallbackDecision.fallback);
				const minRequired = nodes.length + fallbackDecision.max_revisions * fallbackDecision.loop_body.length + 2 * fbTries;
				if (resolvedBudget.value < minRequired) {
					throw new Error(`max_total_attempts (${resolvedBudget.value} from ${resolvedBudget.source}) cannot cover initial attempts, loop revisions, and the fallback attempts (${minRequired} required)`);
				}
			}
			decisionPlan.max_total_attempts = resolvedBudget.value;
			decisionPlan.max_total_attempts_source = resolvedBudget.source;
		}
		ladderBudget = {
			max_total_attempts: resolvedBudget.value,
			max_total_attempts_source: resolvedBudget.source,
			node_count: nodes.length,
		};
	}
	return {
		topology: request.topology, task: request.task, cwd, cleanup, cleanupSettleMs, goal, acceptance_criteria, constraints,
		form, collaborationMode, failurePolicy, writeScope, nodes, readyTimeout, taskTimeout, dependencyWaitTimeout, livenessTimeout, cancelGrace,
		mapped, coms, worker, piBinary, commandNodeBinary, instances, inbound, outbound, attempts, ownershipSchedule,
		decisionPlan, ...(ladderBudget ? { ladderBudget } : {}), ...(fallbackSpecs.size > 0 ? { fallbackSpecs } : {}), lanes, launchEvidence, learnedConstraints, allowedSkills, thinking, isolation,
		...(commonExtensions?.length ? { commonExtensions } : {}),
	};
}

/** Whether the plan asks for anything the previous release could not do: a dependency that requires a successful predecessor. */
function usesOutcomes(nodes: PlannedNode[]): boolean {
	return nodes.some(node => node.dependency_policy === "require_success");
}

/**
 * Fingerprint of the plan's meaning, independent of JSON key order and of omitted-vs-explicit defaults,
 * so an equivalent retry with the same request_id is recognized as the same plan. A plan whose node IDs are
 * all its persona names and sets no thinking levels keeps the exact fingerprint the
 * previous release wrote, so old request IDs still find their runs after an upgrade.
 */
function computePlanFingerprint(
	request: GenerateRequest,
	cwd: string,
	nodes: PlannedNode[],
	readyTimeout: number,
	thinking: (string | null)[],
	model?: { provider: string; id: string },
	withOutcomes = true,
	collaborationMode?: ResolvedCollaborationMode,
	failurePolicy?: FailurePolicy,
	withTeamPolicies = true,
	allowedSkills?: Array<string[] | null>,
	decisionPlan?: DecisionPlan,
	lanes?: LaneConfig,
	launchEvidence?: LaunchTimeEvidence,
	isolation?: Array<IsolationPolicy | null>,
	legacyCommandModel = false,
	writeScopeMode: WriteScopeMode = DEFAULT_WRITE_SCOPE_MODE,
	commonExtensions?: string[],
	modelLadders?: Array<ResolvedModelRung[] | null>,
): string {
	if (!legacyCommandModel && nodes.every(node => node.kind === "command")) model = undefined;
	const learnedConstraints = launchEvidence?.learned_constraints;
	const factoryKnowledge = launchEvidence?.factory_knowledge;
	const hasOwnershipPaths = nodes.some(node => node.read_paths !== undefined || node.write_paths !== undefined);
	const hasBriefOrContract = request.goal !== undefined || request.acceptance_criteria !== undefined || request.constraints !== undefined
		|| learnedConstraints !== undefined
		|| factoryKnowledge !== undefined
		|| hasOwnershipPaths
		|| nodes.some(node => node.role !== undefined || node.ownership !== undefined || node.acceptance_criteria !== undefined
			|| node.constraints !== undefined || node.output_contract !== undefined || node.required_checks !== undefined);
	// Only a plan that sets dependency policies says so: every plan that behaves as the previous release did keeps its earlier fingerprint.
	const outcomes = withOutcomes && usesOutcomes(nodes) ? { outcomes: nodes.map(node => node.dependency_policy ?? null) } : {};
	const hasDeadlines = request.task_timeout_ms !== undefined || request.dependency_wait_timeout_ms !== undefined
		|| request.liveness_timeout_ms !== undefined || request.cancel_grace_ms !== undefined
		|| nodes.some(node => node.task_timeout_ms !== undefined || node.dependency_wait_timeout_ms !== undefined);
	const deadlines = hasDeadlines ? {
		deadlines: {
			task_timeout_ms: request.task_timeout_ms ?? null,
			dependency_wait_timeout_ms: request.dependency_wait_timeout_ms ?? null,
			liveness_timeout_ms: request.liveness_timeout_ms ?? null,
			cancel_grace_ms: request.cancel_grace_ms ?? null,
			nodes: nodes.map(node => ({ task_timeout_ms: node.task_timeout_ms ?? null, dependency_wait_timeout_ms: node.dependency_wait_timeout_ms ?? null })),
		},
	} : {};
	const teamPolicies: Record<string, unknown> = {};
	// Legacy mode ("legacy") keeps the previous release's fingerprint; explicit/defaulted "independent" or "collaborative" modes are part of the plan.
	if (withTeamPolicies && collaborationMode && collaborationMode !== "legacy") teamPolicies.collaboration_mode = collaborationMode;
	if (withTeamPolicies && failurePolicy && failurePolicy !== "independent") teamPolicies.failure_policy = failurePolicy;
	const personaKeyed = nodes.every(node => node.node_id.toLowerCase() === node.persona.toLowerCase());
	const effectiveThinking = thinking.some(level => level !== null) ? { thinking } : {};
	const canonical = hasBriefOrContract ? {
		v: 4, topology: request.topology, task: request.task, goal: request.goal ?? null,
		acceptance_criteria: request.acceptance_criteria ?? null, constraints: request.constraints ?? null,
		project_cwd: cwd, ready_timeout_ms: readyTimeout,
		coms_extension: request.coms_extension ? resolve(cwd, request.coms_extension) : null,
		agents: nodes.map(node => ({
			node_id: node.node_id.toLowerCase(), persona: node.persona.toLowerCase(), sub_task: node.sub_task, step: node.step ?? null,
			role: node.role ?? null, ownership: node.ownership ?? null,
			...(hasOwnershipPaths ? { read_paths: node.read_paths ?? null, write_paths: node.write_paths ?? null } : {}),
			acceptance_criteria: node.acceptance_criteria ?? null, constraints: node.constraints ?? null,
			output_contract: node.output_contract ?? null, required_checks: node.required_checks ?? null,
		})),
		model: model ? `${model.provider}/${model.id}` : null,
		...outcomes,
		...deadlines,
		...teamPolicies,
		...effectiveThinking,
	} : {
		v: personaKeyed ? 2 : 3, topology: request.topology, task: request.task, project_cwd: cwd, ready_timeout_ms: readyTimeout,
		coms_extension: request.coms_extension ? resolve(cwd, request.coms_extension) : null,
		agents: nodes.map(node => personaKeyed ? [node.persona.toLowerCase(), node.sub_task, node.step ?? null] : [node.node_id.toLowerCase(), node.persona.toLowerCase(), node.sub_task, node.step ?? null]),
		model: model ? `${model.provider}/${model.id}` : null,
		...outcomes,
		...deadlines,
		...teamPolicies,
		...effectiveThinking,
	};
	const cleanupDefaults = request.topology === "graph" ? "on_success" : "manual";
	const cleanupOptions = {
		...(request.cleanup !== undefined && request.cleanup !== cleanupDefaults ? { cleanup: request.cleanup } : {}),
		...(request.cleanup_settle_ms !== undefined && request.cleanup_settle_ms !== DEFAULT_CLEANUP_SETTLE_MS ? { cleanup_settle_ms: request.cleanup_settle_ms } : {}),
	};
	const commandNodes = nodes.some(node => node.kind === "command")
		? {
			command_nodes: nodes.map(node => node.kind === "command"
				? { node_id: node.node_id.toLowerCase(), command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd }
				: null),
		}
		: {};
	const launchEvidenceCanonical = launchEvidence ? launchTimeEvidenceFingerprintFields(launchEvidence) : {};
	// `inherit_skills` is recorded only when true and `context_files` only when false so fingerprints written before they existed still match.
	const isolationCanonical = isolation?.some(entry => entry !== null && hasNonDefaultIsolation(entry))
		? {
			isolation: isolation.map(entry => entry
				? {
					inherit_extensions: entry.inheritExtensions,
					inherit_mcp: entry.inheritMcp,
					...(entry.inheritSkills ? { inherit_skills: true } : {}),
					...(!entry.contextFiles ? { context_files: false } : {}),
				}
				: null),
		}
		: {};
	const delegateNodes = nodes.some(node => node.kind === "delegate") ? { delegate_nodes: nodes.map(node => node.delegate ?? null) } : {};
	const modelLaddersCanonical = modelLadders?.some(entry => entry !== null)
		? {
			model_ladders: modelLadders,
			...(!decisionPlan && request.max_total_attempts !== undefined ? { max_total_attempts: request.max_total_attempts } : {}),
		}
		: {};
	const resolved = { ...canonical, ...commandNodes, ...delegateNodes, ...(allowedSkills ? { allowed_skills: allowedSkills } : {}), ...cleanupOptions, ...launchEvidenceCanonical, ...isolationCanonical, ...(writeScopeMode !== DEFAULT_WRITE_SCOPE_MODE ? { write_scope_mode: writeScopeMode } : {}), ...(commonExtensions ? { common_extensions: commonExtensions } : {}), ...modelLaddersCanonical };
	if (request.topology === "graph") {
		const graphCanonical = {
			...resolved,
			v: 5,
			graph_edges: nodes.map(node => ({
				node_id: node.node_id.toLowerCase(),
				inbound_edges: node.inbound_edges.map(dep => dep.toLowerCase()),
				dependency_policy: node.dependency_policy ?? null,
				...(node.join_policy !== undefined ? { join_policy: node.join_policy } : {}),
			})),
			...(decisionPlan ? (() => {
				const { decisions, ...limits } = decisionPlan;
				return {
					...limits,
					...(lanes ? { lanes } : {}),
					decisions: nodes.map(node => {
						const decision = decisions.get(node.node_id);
						return decision ? {
							...decision, on_reject: decision.on_reject.toLowerCase(),
							loop_body: decision.loop_body.map(id => id.toLowerCase()),
						} : null;
					}),
				};
			})() : {}),
		};
		return createHash("sha256").update(canonicalJson(graphCanonical)).digest("hex");
	}
	if (decisionPlan) {
		const { decisions, ...limits } = decisionPlan;
		return createHash("sha256").update(canonicalJson({
			...resolved, v: 5, ...limits,
			...(lanes ? { lanes } : {}),
			decisions: nodes.map(node => {
				const decision = decisions.get(node.node_id);
				return decision ? {
					...decision, on_reject: decision.on_reject.toLowerCase(),
					loop_body: decision.loop_body.map(id => id.toLowerCase()),
				} : null;
			}),
		})).digest("hex");
	}
	return createHash("sha256").update(hasBriefOrContract ? canonicalJson(resolved) : JSON.stringify(resolved)).digest("hex");
}

function preparedFingerprint(
	request: GenerateRequest,
	model: { provider: string; id: string } | undefined,
	{ cwd, nodes, readyTimeout, thinking, collaborationMode, failurePolicy, allowedSkills, decisionPlan, lanes, launchEvidence, isolation, writeScope, commonExtensions, mapped }: PreparedPlan,
	legacyCommandModel = false,
): string {
	const modelLadders = mapped.some(entry => entry.modelLadder !== undefined)
		? mapped.map(entry => entry.modelLadder ?? null)
		: undefined;
	return computePlanFingerprint(request, cwd, nodes, readyTimeout, thinking, model, true, collaborationMode, failurePolicy, true, allowedSkills, decisionPlan, lanes, launchEvidence, isolation, legacyCommandModel, writeScope.mode, commonExtensions, modelLadders);
}

/** Fingerprint written before canonical fingerprints existed; only a legacy-form request can match one. */
function oldestFingerprint(request: GenerateRequest, cwd: string, nodes: PlannedNode[], model?: { provider: string; id: string }): string | undefined {
	if (requestForm(request.agents) !== "legacy") return undefined;
	const original = (node: PlannedNode) => request.agents.find(agent => agent.name!.trim().toLowerCase() === node.node_id.toLowerCase())!;
	const agents = request.topology === "team" ? request.agents.map(agent => ({ ...agent, name: agent.name!.trim() }))
		: nodes.map(node => ({ ...original(node), name: node.node_id, step: node.step, predecessor: node.inbound_edges[0], successor: plannedOutboundEdges(nodes, node.node_id)[0] }));
	const { cleanup: _cleanup, cleanup_settle_ms: _settle, ...legacyRequest } = request;
	return createHash("sha256").update(JSON.stringify({ ...legacyRequest, project_cwd: cwd, agents, request_id: undefined, model })).digest("hex");
}

export function buildPlanPreview(
	request: GenerateRequest,
	prepared: PreparedPlan,
	model?: { provider: string; id: string },
): PlanPreview {
	const { cwd, cleanup, cleanupSettleMs, goal, acceptance_criteria, constraints, collaborationMode, failurePolicy, nodes, mapped, coms, instances, inbound, outbound, attempts, readyTimeout, taskTimeout, dependencyWaitTimeout, livenessTimeout, cancelGrace, ownershipSchedule, decisionPlan, ladderBudget, lanes, launchEvidence, learnedConstraints } = prepared;
	const showCleanup = request.cleanup !== undefined || request.cleanup_settle_ms !== undefined || request.topology === "graph";
	const warnings = [
		...closedLanePlanningWarnings(nodes, decisionPlan?.decisions, lanes, { factoryManaged: false }),
		...sharedCheckoutPlanningWarnings(nodes, decisionPlan?.decisions, lanes, ownershipSchedule.conflicts),
		...readOnlyWriteToolWarnings(mapped),
	];
	const effectiveConstraints = mergeBriefConstraints(constraints, learnedConstraints);
	const evidenceSummary = summarizeLaunchTimeEvidence(launchEvidence);
	const factoryKnowledge = launchEvidence.factory_knowledge;
	const hasModelLadder = mapped.some(entry => entry.modelLadder !== undefined)
		|| [...(prepared.fallbackSpecs?.values() ?? [])].some(spec => spec.modelLadder !== undefined);
	const loopBuilderIds = new Set(decisionPlan ? [...decisionPlan.decisions.values()].map(d => d.on_reject) : []);
	const extraLadderTries = hasModelLadder
		? mapped.reduce((sum, entry) => sum + (entry.modelLadder && !loopBuilderIds.has(entry.node.node_id) ? totalLadderTries(entry.modelLadder) - 1 : 0), 0)
		: 0;
	const loopAndFallbackNeed = decisionPlan ? computeLoopAndFallbackBudget(decisionPlan.decisions.values()) : 0;
	const uncappedNeed = nodes.length + loopAndFallbackNeed + extraLadderTries;
	const effectiveBudget = decisionPlan ?? ladderBudget;
	const worstCaseAttempts = hasModelLadder
		? (effectiveBudget && effectiveBudget.max_total_attempts_source !== "built-in"
			? Math.min(uncappedNeed, effectiveBudget.max_total_attempts)
			: uncappedNeed)
		: undefined;
	return {
		...(showCleanup ? { cleanup, cleanup_settle_ms: cleanupSettleMs } : {}),
		...(showCleanup || decisionPlan || learnedConstraints || factoryKnowledge || hasModelLadder || nodes.some(node => node.kind === "command") ? { fingerprint: preparedFingerprint(request, model, prepared) } : {}),
		...(effectiveBudget ? {
			max_total_attempts: effectiveBudget.max_total_attempts,
			max_total_attempts_source: effectiveBudget.max_total_attempts_source,
		} : {}),
		...(worstCaseAttempts !== undefined ? { worst_case_attempts: worstCaseAttempts } : {}),
		...(lanes ? { lanes } : {}),
		...(evidenceSummary.learned_constraints ? { learned_constraints: evidenceSummary.learned_constraints } : {}),
		...(evidenceSummary.factory_knowledge ? { factory_knowledge: evidenceSummary.factory_knowledge } : {}),
		...(warnings.length ? { warnings } : {}),
		...(prepared.commonExtensions ? { common_extensions: prepared.commonExtensions } : {}),
		topology: request.topology, workspace_strategy: WORKSPACE_STRATEGY, collaboration_mode: collaborationMode, failure_policy: failurePolicy,
		...(prepared.writeScope.mode !== DEFAULT_WRITE_SCOPE_MODE || prepared.writeScope.source !== "built-in" ? { write_scope_mode: prepared.writeScope.mode, write_scope_mode_source: prepared.writeScope.source } : {}),
		task: request.task,
		...(goal !== undefined ? { goal } : {}),
		...(acceptance_criteria !== undefined ? { acceptance_criteria } : {}),
		...(effectiveConstraints !== undefined ? { constraints: effectiveConstraints } : {}),
		project_cwd: cwd, coms_extension: coms, ready_timeout_ms: readyTimeout,
		...(taskTimeout !== undefined ? { task_timeout_ms: taskTimeout } : {}),
		...(dependencyWaitTimeout !== undefined ? { dependency_wait_timeout_ms: dependencyWaitTimeout } : {}),
		...(livenessTimeout !== undefined ? { liveness_timeout_ms: livenessTimeout } : {}),
		...(cancelGrace !== undefined ? { cancel_grace_ms: cancelGrace } : {}),
		ownership_conflicts: ownershipSchedule.conflicts,
		agents: mapped.map(({ node, def, extensions, resolvedModel, modelLadder, isolation }, i) => {
			const decision = decisionPlan?.decisions.get(node.node_id);
			const effectiveTaskTimeout = node.task_timeout_ms ?? taskTimeout;
			const effectiveDepWait = node.inbound_edges.length > 0 ? (node.dependency_wait_timeout_ms ?? dependencyWaitTimeout) : undefined;
			const identityFields = node.kind === "command"
				? {
					kind: "command" as const,
					command: node.command!,
					args: node.args ?? [],
					working_directory: node.working_directory ?? cwd,
				}
				: {
					persona_name: def.name,
					persona_file: def.file,
					persona_source: def.source,
					model: resolvedModel.model,
					...(resolvedModel.thinking !== undefined ? { thinking: resolvedModel.thinking } : {}),
					...(modelLadder ? {
						model_ladder: modelLadder,
						max_attempts: modelLadder.reduce((sum, rung) => sum + rung.tries, 0),
					} : {}),
					tools: parseToolList(def.tools),
					extensions: [...new Set(extensions)],
					...(effectiveAllowedSkills(def.allowedSkills, isolation) !== undefined ? { allowed_skills: effectiveAllowedSkills(def.allowedSkills, isolation) } : {}),
					inherit_extensions: isolation.inheritExtensions,
					inherit_mcp: isolation.inheritMcp,
					inherit_skills: isolation.inheritSkills,
					context_files: isolation.contextFiles,
				};
			return {
				node_id: node.node_id, attempt_id: attempts[i], instance_id: instances[i],
				...identityFields,
				...(node.role !== undefined ? { role: node.role } : {}),
				...(node.ownership !== undefined ? { ownership: node.ownership } : {}),
				...(node.read_paths !== undefined ? { read_paths: node.read_paths } : {}),
				...(node.write_paths !== undefined ? { write_paths: node.write_paths } : {}),
				ownership_wait_for: ownershipSchedule.waitsFor.get(instances[i]) ?? [],
				...(node.acceptance_criteria !== undefined ? { acceptance_criteria: node.acceptance_criteria } : {}),
				...(node.constraints !== undefined ? { constraints: node.constraints } : {}),
				...(node.output_contract !== undefined ? { output_contract: node.output_contract } : {}),
				...(decision ? { decision } : {}),
				...(node.required_checks !== undefined ? { required_checks: node.required_checks } : {}),
				step: node.step,
				predecessor: inbound[i][0], successor: outbound[i][0],
				...(request.topology === "graph" ? { inbound_edges: node.inbound_edges, outbound_edges: plannedOutboundEdges(nodes, node.node_id) } : {}),
				dependency_policy: node.dependency_policy,
				...(node.join_policy !== undefined ? { join_policy: node.join_policy } : {}),
				...(effectiveTaskTimeout !== undefined ? { task_timeout_ms: effectiveTaskTimeout } : {}),
				...(effectiveDepWait !== undefined ? { dependency_wait_timeout_ms: effectiveDepWait } : {}),
				sub_task: node.sub_task,
			};
		}),
	};
}

/** Dry run: the complete resolved plan (personas, models, tools, extensions, links) without creating anything. */
export function planPreview(
	deps: Pick<PlanningDeps, "env" | "home" | "execPath" | "extensionDir" | "checkHostAvailable" | "preflightDelegate">,
	request: GenerateRequest,
	model?: { provider: string; id: string },
): PlanPreview {
	const prepared = preparePlan(deps, request, model, false, "standalone");
	return buildPlanPreview(request, prepared, model);
}

function stagedPlansDir(indexRoot: string): string {
	return join(indexRoot, "staged-plans");
}

function stagedPlanPath(indexRoot: string, planId: unknown): { dir: string; file: string; id: string } {
	const id = assertSimpleIdentifier(planId, "plan_id");
	if (id.includes("/") || id.includes("\\") || id.includes("..") || isAbsolute(id)) {
		throw new Error("plan_id must be a simple identifier");
	}
	const dir = stagedPlansDir(indexRoot);
	const file = join(dir, `${id}.json`);
	if (dirname(file) !== dir || !isLexicallyContainedPath(dir, `${id}.json`)) {
		throw new Error("plan_id escapes staged-plans directory");
	}
	return { dir, file, id };
}

function stagedPrereqDigest(prepared: PreparedPlan): string {
	const evidenceSummary = summarizeLaunchTimeEvidence(prepared.launchEvidence);
	const summary = {
		cwd: prepared.cwd,
		cleanup: prepared.cleanup,
		cleanup_settle_ms: prepared.cleanupSettleMs,
		max_total_attempts: prepared.decisionPlan?.max_total_attempts ?? prepared.ladderBudget?.max_total_attempts ?? null,
		lanes: prepared.lanes ?? null,
		...(prepared.writeScope.mode !== DEFAULT_WRITE_SCOPE_MODE ? { write_scope_mode: prepared.writeScope.mode } : {}),
		learned_constraints: evidenceSummary.learned_constraints ?? null,
		factory_knowledge: evidenceSummary.factory_knowledge ?? null,
		nodes: prepared.mapped.map(({ node, def, extensions, resolvedModel, modelLadder, isolation }) => ({
			node_id: node.node_id,
			kind: node.kind ?? "agent",
			persona: def.name,
			persona_file: def.file,
			persona_content_sha256: node.kind !== "command" ? personaContentSha256(def) : null,
			model: resolvedModel.model,
			thinking: resolvedModel.thinking ?? null,
			...(modelLadder ? { model_ladder: modelLadder } : {}),
			tools: def.tools,
			extensions: [...new Set(extensions)],
			allowed_skills: def.allowedSkills ?? null,
			inherit_extensions: node.kind === "command" ? null : isolation.inheritExtensions,
			inherit_mcp: node.kind === "command" ? null : isolation.inheritMcp,
			inherit_skills: node.kind === "command" ? null : isolation.inheritSkills,
			context_files: node.kind === "command" ? null : isolation.contextFiles,
			command: node.command ?? null,
			args: node.args ?? null,
			working_directory: node.working_directory ?? null,
		})),
		...(prepared.fallbackSpecs?.size ? {
			fallbacks: [...prepared.fallbackSpecs.entries()].map(([reviewerNodeId, spec]) => ({
				reviewer_node_id: reviewerNodeId,
				target_node_id: spec.targetNodeId,
				persona: spec.def.name,
				persona_file: spec.def.file,
				persona_content_sha256: spec.personaContentSha256,
				model: spec.resolvedModel.model,
				thinking: spec.resolvedModel.thinking ?? null,
				...(spec.modelLadder ? { model_ladder: spec.modelLadder } : {}),
				tools: spec.def.tools,
				extensions: spec.extensions,
				allowed_skills: spec.def.allowedSkills ?? null,
				inherit_extensions: spec.isolation.inheritExtensions,
				inherit_mcp: spec.isolation.inheritMcp,
				inherit_skills: spec.isolation.inheritSkills,
				context_files: spec.isolation.contextFiles,
			})),
		} : {}),
	};
	return createHash("sha256").update(canonicalJson(summary)).digest("hex");
}

function isValidStagedWindow(createdMs: number, expiresMs: number, now: number): boolean {
	return Number.isFinite(createdMs)
		&& Number.isFinite(expiresMs)
		&& createdMs <= now + STAGED_PLAN_MAX_CLOCK_SKEW_MS
		&& expiresMs > createdMs
		&& (expiresMs - createdMs) <= STAGED_PLAN_TTL_MS;
}

function pruneExpiredStagedPlans(indexRoot: string, nowFn: () => number, excludePlanId?: string): void {
	const dir = stagedPlansDir(indexRoot);
	if (!pathEntryExists(dir)) return;
	let dirStat;
	try {
		assertNoSymlinkPath(dir);
		dirStat = lstatSync(dir);
	} catch {
		return;
	}
	if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	const now = nowFn();
	for (const entry of entries) {
		if (entry.isSymbolicLink() || !entry.isFile()) continue;
		const candidate = join(dir, entry.name);
		if (dirname(candidate) !== dir) continue;
		if (entry.name.endsWith(".tmp")) {
			try {
				const st = lstatSync(candidate);
				if (st.isFile() && !st.isSymbolicLink() && now - st.mtimeMs >= STAGED_PLAN_TTL_MS) {
					rmSync(candidate, { force: true });
				}
			} catch { /* Concurrent pruner removed it or entry is unreadable; ignore. */ }
			continue;
		}
		if (!entry.name.endsWith(".json")) continue;
		const id = entry.name.slice(0, -".json".length);
		if (excludePlanId && id === excludePlanId) continue;
		if (!SIMPLE_ID_PATTERN.test(id) || id.includes("..")) continue;
		try {
			const raw = readStartupJson<unknown>(candidate, `staged plan ${id}`, STAGED_PLAN_MAX_BYTES);
			const createdMs = isRecord(raw) && typeof raw.created_at === "string" ? Date.parse(raw.created_at) : NaN;
			const expiresMs = isRecord(raw) && typeof raw.expires_at === "string" ? Date.parse(raw.expires_at) : NaN;
			if (!isValidStagedWindow(createdMs, expiresMs, now) || now >= expiresMs) {
				rmSync(candidate, { force: true });
			}
		} catch {
			try {
				const st = lstatSync(candidate);
				if (st.isFile() && !st.isSymbolicLink() && now - st.mtimeMs >= STAGED_PLAN_TTL_MS) {
					rmSync(candidate, { force: true });
				}
			} catch { /* Concurrent pruner removed it or entry is unreadable; ignore. */ }
		}
	}
}

function readStagedPlan(indexRoot: string, nowFn: () => number, planId: unknown): StagedPlanRecord {
	const { dir, file, id } = stagedPlanPath(indexRoot, planId);
	assertNoSymlinkPath(dir);
	if (!pathEntryExists(file)) {
		throw new Error(`Staged plan "${id}" not found or expired; re-run bootstrap_generate with dry_run: true.`);
	}
	let raw: unknown;
	try {
		raw = readStartupJson<unknown>(file, `staged plan ${id}`, STAGED_PLAN_MAX_BYTES);
	} catch (error) {
		throw new Error(`Unusable staged plan "${id}": ${errorMessage(error)}. Re-run bootstrap_generate with dry_run: true.`);
	}
	if (!isRecord(raw) || raw.version !== STAGED_PLAN_VERSION || raw.plan_id !== id) {
		throw new Error(`Corrupt staged plan "${id}": invalid version or plan_id mismatch. Re-run bootstrap_generate with dry_run: true.`);
	}
	if (typeof raw.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(raw.fingerprint)) {
		throw new Error(`Corrupt staged plan "${id}": invalid fingerprint. Re-run bootstrap_generate with dry_run: true.`);
	}
	if (typeof raw.prereq_digest !== "string" || !/^[0-9a-f]{64}$/.test(raw.prereq_digest)) {
		throw new Error(`Corrupt staged plan "${id}": missing or invalid prerequisite digest. Re-run bootstrap_generate with dry_run: true.`);
	}
	if (typeof raw.created_at !== "string" || typeof raw.expires_at !== "string") {
		throw new Error(`Corrupt staged plan "${id}": missing timestamps. Re-run bootstrap_generate with dry_run: true.`);
	}
	const createdMs = Date.parse(raw.created_at);
	const expiresMs = Date.parse(raw.expires_at);
	const now = nowFn();
	if (!isValidStagedWindow(createdMs, expiresMs, now)) {
		throw new Error(`Corrupt staged plan "${id}": invalid TTL window. Re-run bootstrap_generate with dry_run: true.`);
	}
	if (now >= expiresMs) {
		try { rmSync(file, { force: true }); } catch { /* ignore concurrent cleanup */ }
		throw new Error(`Staged plan "${id}" has expired; re-run bootstrap_generate with dry_run: true.`);
	}
	if (!isRecord(raw.request) || "plan_id" in raw.request || "dry_run" in raw.request) {
		throw new Error(`Corrupt staged plan "${id}": invalid staged request payload. Re-run bootstrap_generate with dry_run: true.`);
	}
	return raw as unknown as StagedPlanRecord;
}

/** Validate a dry-run request, prune expired staged plans, and persist a short-lived staged plan. */
export function stagePlan(
	deps: Pick<PlanningDeps, "env" | "home" | "execPath" | "extensionDir" | "store" | "now" | "checkHostAvailable">,
	request: GenerateRequest,
	model?: { provider: string; id: string },
): { plan: PlanPreview; plan_id: string; expires_at: string } {
	if (request.personas !== undefined) {
		throw new Error('Inline "personas" are only supported on Factory drafts; direct runs and dry-run staging must use Persona files in .pi/agents/ or ~/.pi/agent/agents/.');
	}
	if (request.restart !== undefined) {
		throw new Error("restart applies only to factory definitions; direct runs and dry-run staging do not support restart.");
	}
	pruneExpiredStagedPlans(deps.store.indexRoot, deps.now);
	const { dry_run: _dryRun, plan_id: _planId, request_id: _requestId, ...cleanRequest } = request as GenerateRequest & { dry_run?: unknown; plan_id?: unknown };
	const prepared = preparePlan(deps, cleanRequest as GenerateRequest, model, false, "standalone");
	const plan = buildPlanPreview(cleanRequest as GenerateRequest, prepared, model);
	const fingerprint = preparedFingerprint(cleanRequest as GenerateRequest, model, prepared);
	const prereq_digest = stagedPrereqDigest(prepared);
	const planId = `plan-${randomBytes(16).toString("hex")}`;
	const { dir, file } = stagedPlanPath(deps.store.indexRoot, planId);
	assertNoSymlinkPath(dir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	assertNoSymlinkPath(file);
	const createdMs = deps.now();
	const created_at = new Date(createdMs).toISOString();
	const expires_at = new Date(createdMs + STAGED_PLAN_TTL_MS).toISOString();
	const record: StagedPlanRecord = {
		version: STAGED_PLAN_VERSION,
		plan_id: planId,
		created_at,
		expires_at,
		fingerprint,
		prereq_digest,
		request: cleanRequest as GenerateRequest,
	};
	const serialized = JSON.stringify(record, null, 2) + "\n";
	if (Buffer.byteLength(serialized, "utf8") > STAGED_PLAN_MAX_BYTES) {
		throw new Error(`Staged plan exceeds maximum size (${STAGED_PLAN_MAX_BYTES} bytes)`);
	}
	atomicText(file, serialized);
	return { plan, plan_id: planId, expires_at };
}

/** Resolve a version for publication, without generating run identities, writing state or contacting Host. */
export function prepareFactoryDefinition(
	deps: Pick<PlanningDeps, "env" | "home" | "execPath" | "extensionDir" | "checkHostAvailable" | "preflightDelegate">,
	request: GenerateRequest,
	sessionModel?: { provider: string; id: string; thinkingLevel?: string },
): RetainedFactoryDefinition {
	const prepared = preparePlan(deps, request, sessionModel, true, "publication");
	const { cwd, cleanup, cleanupSettleMs, goal, acceptance_criteria, constraints, form, collaborationMode, failurePolicy, writeScope, readyTimeout, taskTimeout, dependencyWaitTimeout, livenessTimeout, cancelGrace, mapped, coms, decisionPlan, ladderBudget, fallbackSpecs, lanes } = prepared;
	validateFirstAttempts(prepared);
	const restart = normalizeRestartPolicy(request.restart);
	const warnings = closedLanePlanningWarnings(prepared.nodes, decisionPlan?.decisions, lanes, { factoryManaged: true });
	const resolvePublishedThinking = (modelId: string, explicit: string | undefined, label: string): string => {
		if (!/^[^\s/:\0]+\/[^\s/\0]+(?:\/[^\s/\0]+)*$/.test(modelId)) {
			throw new Error(`${label}: model must resolve to a full provider/model ID (got ${JSON.stringify(modelId)})`);
		}
		const level = explicit ?? (sessionModel && modelId === `${sessionModel.provider}/${sessionModel.id}` ? sessionModel.thinkingLevel : null);
		if (!isThinkingLevel(level)) {
			throw new Error(`${label}: model ${modelId} has no valid resolved thinking level; declare a thinking level in the persona or model alias before publishing`);
		}
		return level;
	};
	return {
		topology: request.topology, request_form: form, workspace_strategy: WORKSPACE_STRATEGY,
		project_cwd: cwd, task: request.task, goal: goal ?? request.task, acceptance_criteria, constraints,
		collaboration_mode: collaborationMode, failure_policy: failurePolicy, coms_extension: coms,
		cleanup, cleanup_settle_ms: cleanupSettleMs, ready_timeout_ms: readyTimeout,
		task_timeout_ms: taskTimeout ?? null, dependency_wait_timeout_ms: dependencyWaitTimeout ?? DEFAULT_DEPENDENCY_WAIT_MS,
		liveness_timeout_ms: livenessTimeout ?? DEFAULT_LIVENESS_MS, cancel_grace_ms: cancelGrace ?? DEFAULT_CANCEL_GRACE_MS,
		max_total_attempts: decisionPlan?.max_total_attempts ?? ladderBudget?.max_total_attempts ?? mapped.length,
		max_total_attempts_source: decisionPlan?.max_total_attempts_source ?? ladderBudget?.max_total_attempts_source ?? "built-in",
		write_scope_mode: writeScope.mode,
		write_scope_mode_source: writeScope.source,
		...(restart ? { restart } : {}),
		...(warnings.length ? { warnings } : {}),
		agents: mapped.map<RetainedFactoryNode>(({ node, def, extensions, resolvedModel, modelLadder, isolation }) => {
			if (node.kind === "command") {
				const decision = decisionPlan?.decisions.get(node.node_id);
				return { kind: "command", node, ...(decision ? { decision } : {}) };
			}
			if (node.kind === "delegate") {
				const decision = decisionPlan?.decisions.get(node.node_id);
				return { kind: "delegate", node, ...(decision ? { decision } : {}) };
			}
			const tools = parseToolList(def.tools);
			// These values will be individual POSIX launcher arguments, not shell source.
			if (def.allowedSkills?.some(skill => skill.includes("\0"))) throw new Error(`Node ${node.node_id}: skills cannot contain NUL characters`);
			const frozenLadder = modelLadder?.map((rung, idx) => ({
				model: rung.model,
				thinking: resolvePublishedThinking(rung.model, rung.thinking, `Node ${node.node_id} rung ${idx + 1}`),
				tries: rung.tries,
			}));
			const frozenModel = frozenLadder ? frozenLadder[0]!.model : resolvedModel.model;
			const thinking = frozenLadder
				? frozenLadder[0]!.thinking
				: resolvePublishedThinking(resolvedModel.model, resolvedModel.thinking, `Node ${node.node_id}`);
			const skillNames = effectiveAllowedSkills(def.allowedSkills, isolation);
			let decision = decisionPlan?.decisions.get(node.node_id);
			let fallback_spec: RetainedFactoryFallback | undefined;
			if (decision?.fallback) {
				const fbSpec = fallbackSpecs?.get(node.node_id);
				if (!fbSpec) {
					throw new Error(`Node ${node.node_id}: missing resolved fallback specification for ${decision.fallback.persona}`);
				}
				if (fbSpec.def.allowedSkills?.some(skill => skill.includes("\0"))) {
					throw new Error(`Node ${node.node_id} fallback: skills cannot contain NUL characters`);
				}
				const fbTools = parseToolList(fbSpec.def.tools);
				const fbLadder = fbSpec.modelLadder?.map((rung, idx) => ({
					model: rung.model,
					thinking: resolvePublishedThinking(rung.model, rung.thinking, `Node ${node.node_id} fallback rung ${idx + 1}`),
					tries: rung.tries,
				}));
				const fbModel = fbLadder ? fbLadder[0]!.model : fbSpec.resolvedModel.model;
				const fbThinking = fbLadder
					? fbLadder[0]!.thinking
					: resolvePublishedThinking(fbSpec.resolvedModel.model, fbSpec.resolvedModel.thinking, `Node ${node.node_id} fallback`);
				const fbSkills = effectiveAllowedSkills(fbSpec.def.allowedSkills, fbSpec.isolation);
				const fbExtensions = [...new Set(fbSpec.extensions)];
				decision = {
					...decision,
					fallback: {
						...decision.fallback,
						persona: fbSpec.def.name,
						persona_file: fbSpec.def.file,
						...(fbSpec.def.source !== undefined ? { persona_source: fbSpec.def.source } : {}),
						persona_content_sha256: fbSpec.personaContentSha256,
						model: fbModel,
						thinking: fbThinking,
						...(fbLadder ? { model_ladder: fbLadder } : {}),
						tools: fbTools,
						extensions: fbExtensions,
						...(fbSkills !== undefined ? { allowed_skills: fbSkills } : {}),
						inherit_extensions: fbSpec.isolation.inheritExtensions,
						inherit_mcp: fbSpec.isolation.inheritMcp,
						inherit_skills: fbSpec.isolation.inheritSkills,
						context_files: fbSpec.isolation.contextFiles,
						system_prompt_sha256: fbSpec.systemPromptSha256,
					},
				};
				fallback_spec = {
					persona_name: fbSpec.def.name,
					persona_file: fbSpec.def.file,
					...(fbSpec.def.source !== undefined ? { persona_source: fbSpec.def.source } : {}),
					persona_content_sha256: fbSpec.personaContentSha256,
					system_prompt: fbSpec.def.systemPrompt,
					system_prompt_sha256: fbSpec.systemPromptSha256,
					model: fbModel,
					thinking: fbThinking,
					...(fbLadder ? { model_ladder: fbLadder.map(r => ({ ...r })) } : {}),
					tools: fbTools.length ? { mode: "declared", names: fbTools } : { mode: "inherit" },
					skills: fbSkills === undefined ? { mode: "inherit" } : { mode: "declared", names: fbSkills },
					extensions: {
						mode: fbSpec.isolation.inheritExtensions ? "inherit" : "isolated",
						declared: fbSpec.def.extensions ?? [],
						paths: fbExtensions,
					},
					mcp: {
						mode: fbSpec.isolation.inheritMcp ? "inherit" : "disabled",
					},
					context_files: {
						mode: fbSpec.isolation.contextFiles ? "inherit" : "disabled",
					},
				};
			}
			return {
				node, decision, ...(fallback_spec ? { fallback_spec } : {}), persona_name: def.name, persona_file: def.file,
				system_prompt: def.systemPrompt, model: frozenModel,
				thinking,
				...(frozenLadder ? { model_ladder: frozenLadder } : {}),
				tools: tools.length ? { mode: "declared", names: tools } : { mode: "inherit" },
				skills: skillNames === undefined ? { mode: "inherit" } : { mode: "declared", names: skillNames },
				extensions: {
					mode: isolation.inheritExtensions ? "inherit" : "isolated",
					declared: def.extensions ?? [],
					paths: [...new Set(extensions)],
				},
				mcp: {
					mode: isolation.inheritMcp ? "inherit" : "disabled",
				},
				context_files: {
					mode: isolation.contextFiles ? "inherit" : "disabled",
				},
			};
		}),
	};
}

/** Validate a retained factory definition against live prerequisites and ceilings without re-resolving aliases, personas, or defaults. */
export function prepareFromRetainedDefinition(
	deps: Pick<PlanningDeps, "env" | "home" | "execPath" | "extensionDir" | "checkHostAvailable" | "preflightDelegate">,
	definition: RetainedFactoryDefinition,
	options: { checkHerdrEnv?: boolean } = {},
): PreparedPlan {
	if (definition.restart !== undefined) {
		if (!isRecord(definition.restart) || Object.keys(definition.restart).some(key => key !== "max_restarts")) {
			throw new Error("Retained factory restart policy is invalid; expected { max_restarts: 1..3 }");
		}
		const maxRestarts = definition.restart.max_restarts;
		if (typeof maxRestarts !== "number" || !Number.isInteger(maxRestarts) || maxRestarts < 1 || maxRestarts > 3) {
			throw new Error(`Retained factory restart.max_restarts must be an integer from 1 to 3 (got ${JSON.stringify(maxRestarts)})`);
		}
	}
	if (process.platform === "win32") throw new Error("Bootstrap currently requires POSIX /bin/sh; Windows launching is not supported");
	if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
		throw new Error("Invalid retained factory definition");
	}
	if (definition.topology !== "chain" && definition.topology !== "team" && definition.topology !== "graph") {
		throw new Error("Invalid retained factory topology");
	}
	if (definition.workspace_strategy !== WORKSPACE_STRATEGY) {
		throw new Error(`Unsupported retained workspace_strategy ${JSON.stringify(definition.workspace_strategy)}`);
	}
	if (definition.cleanup !== "on_success" && definition.cleanup !== "manual") {
		throw new Error("Invalid retained cleanup policy");
	}
	const cleanupSettleMs = optionalTimeoutMs(definition.cleanup_settle_ms, "cleanup_settle_ms", 0, MAX_CLEANUP_SETTLE_MS) ?? DEFAULT_CLEANUP_SETTLE_MS;
	const readyTimeout = definition.ready_timeout_ms;
	if (!Number.isInteger(readyTimeout) || readyTimeout < 100 || readyTimeout > 300_000) {
		throw new Error("Invalid retained ready_timeout_ms");
	}
	const taskTimeout = definition.task_timeout_ms === null ? undefined : optionalTimeoutMs(definition.task_timeout_ms, "task_timeout_ms");
	const dependencyWaitTimeout = optionalTimeoutMs(definition.dependency_wait_timeout_ms, "dependency_wait_timeout_ms");
	const livenessTimeout = optionalTimeoutMs(definition.liveness_timeout_ms, "liveness_timeout_ms");
	const cancelGrace = optionalTimeoutMs(definition.cancel_grace_ms, "cancel_grace_ms", 0, 300_000);
	requiredString(definition.task, "task");
	const goal = optionalString(definition.goal, "goal");
	const acceptance_criteria = optionalStringList(definition.acceptance_criteria, "acceptance_criteria", 32);
	const constraints = optionalStringList(definition.constraints, "constraints", 32);
	const form = definition.request_form === "legacy" || definition.request_form === "nodes" ? definition.request_form : "nodes";
	const collaborationMode = definition.collaboration_mode;
	if (![...COLLABORATION_MODES, "legacy"].includes(collaborationMode)) {
		throw new Error(`Invalid retained collaboration_mode ${JSON.stringify(collaborationMode)}`);
	}
	const failurePolicy = definition.failure_policy;
	if (!(FAILURE_POLICIES as readonly string[]).includes(failurePolicy)) {
		throw new Error(`Invalid retained failure_policy ${JSON.stringify(failurePolicy)}`);
	}
	if (!isAbsolute(requiredString(definition.project_cwd, "project_cwd"))) {
		throw new Error("Retained project_cwd must be absolute");
	}
	let cwd: string;
	try { cwd = realpathSync(definition.project_cwd); }
	catch (error) { throw new Error(`project_cwd: ${errorMessage(error)}`); }
	if (cwd !== definition.project_cwd) {
		throw new Error(`Canonical checkout mismatch: retained ${definition.project_cwd} now resolves to ${cwd}`);
	}
	if (!statSync(cwd).isDirectory()) throw new Error("project_cwd must be a directory");
	assertManagedSessionParent(cwd);
	if (!Array.isArray(definition.agents) || definition.agents.length < 1 || definition.agents.length > 32) {
		throw new Error("Retained definition requires between 1 and 32 agents");
	}
	const nodes: PlannedNode[] = definition.agents.map(entry => {
		if (!entry?.node || typeof entry.node !== "object") throw new Error("Retained agent is missing node definition");
		return entry.node;
	});
	const seenNodes = new Set<string>();
	for (const node of nodes) {
		if (!NODE_ID_PATTERN.test(node.node_id) || !NODE_ID_PATTERN.test(node.persona)) {
			throw new Error(`Invalid retained node or persona ID: ${node.node_id}`);
		}
		if (seenNodes.has(node.node_id.toLowerCase())) throw new Error(`Duplicate retained node ID: ${node.node_id}`);
		seenNodes.add(node.node_id.toLowerCase());
		if (node.kind === "command") {
			validateCommandString(node.command, `retained command for ${node.node_id}`);
			validateCommandArgs(node.args, `retained args for ${node.node_id}`);
			node.working_directory = resolveCommandWorkingDirectory(cwd, node.working_directory ?? cwd, `retained working_directory for ${node.node_id}`);
		} else if (node.kind === "delegate") {
			assertDelegateRequiredChecksUnsupported(node.node_id, node.required_checks, node.output_contract);
			const retainedDecision = definition.agents.find(entry => entry.node.node_id === node.node_id)?.decision;
			const hasDecision = retainedDecision !== undefined;
			if (deps.env[STUB_DELEGATE_FLAG] === "1") {
				requireDelegateTranscripts();
				const stubCaps = resolveStubDelegateCapabilities(node, deps.env);
				if (!stubCaps) throw new Error(`Node ${node.node_id}: delegate runtime is not registered`);
				node.delegate = normalizeDelegateConfig(node.delegate, node.node_id, {
					intervention: node.intervention !== undefined,
					decision: hasDecision,
					parent: (node as { delegation?: unknown }).delegation !== undefined,
				}, { source: "plan_file", capabilities: Object.fromEntries(Object.keys(DELEGATE_HARNESS_CAPABILITIES).map(harness => [harness, stubCaps])) as typeof DELEGATE_HARNESS_CAPABILITIES });
			} else {
				const entry = getDelegateHarnessEntry(node.delegate?.harness);
				if (!entry || !node.delegate) {
					throw new Error(`Node ${node.node_id}: delegate runtime is not registered`);
				}
				requireDelegateTranscripts();
				node.delegate = normalizeDelegateConfig(node.delegate, node.node_id, {
					intervention: node.intervention !== undefined,
					decision: hasDecision,
					parent: (node as { delegation?: unknown }).delegation !== undefined,
				}, { source: "plan_file", capabilities: DELEGATE_HARNESS_CAPABILITIES });
				validateDelegateAdapterPlanConfig(entry, node, cwd, retainedDecision);
				const preflightSettings = { auth: resolveDelegateAuth(node.delegate), passthrough_env: node.delegate.passthrough_env };
				const preflight = deps.preflightDelegate
					? deps.preflightDelegate(node.delegate.harness, deps.env, preflightSettings)
					: probeDelegatePreflight(node.delegate.harness, deps.env, preflightSettings);
				if (!preflight.ok) {
					throw new Error(`Node ${node.node_id}: delegate [${preflight.errorClass}]: ${preflight.reason}`);
				}
			}
		} else if (node.kind !== undefined && node.kind !== "agent") {
			throw new Error(`Invalid retained node kind for ${node.node_id}: ${JSON.stringify(node.kind)}`);
		}
		requiredString(node.sub_task, `sub_task for ${node.node_id}`);
		if (node.output_contract !== undefined) validateOutputContractSyntax(node.output_contract, node.node_id);
		if (node.intervention !== undefined) {
			if (!resolveRunnerCapabilities(node)?.direction_requests) throw new Error(`Node ${node.node_id}: retained ${node.kind} node cannot declare intervention`);
			validateInterventionPolicy(node.intervention, node.node_id);
		}
	}
	validateRequiredArtifactPaths(nodes, cwd, "publication");

	// Live configuration ceilings and external prerequisites must pass without re-resolving aliases, personas, or defaults.
	const agentDir = piAgentDir(deps.env, deps.home);
	const globalConfigPath = join(agentDir, "bootstrap.json");
	const projectConfigPath = join(cwd, ".pi", "bootstrap.json");
	const globalConfig = readBootstrapConfig(globalConfigPath);
	const projectConfig = readBootstrapConfig(projectConfigPath);
	const globalLimits = validateGraphLimits(globalConfigPath, globalConfig.graph);
	const projectLimits = validateGraphLimits(projectConfigPath, projectConfig.graph);
	validateIsolationConfig(globalConfigPath, globalConfig.isolation);
	validateIsolationConfig(projectConfigPath, projectConfig.isolation);
	// Checked but not resolved: the version's extension paths were fixed at publication.
	validateCommonExtensionsConfig(globalConfigPath, globalConfig.commonExtensions);
	validateCommonExtensionsConfig(projectConfigPath, projectConfig.commonExtensions);
	if (globalConfig.lanes !== undefined) {
		throw new Error(`${globalConfigPath}: "lanes" is only supported in project .pi/bootstrap.json`);
	}
	const lanes = validateLaneConfig(projectConfigPath, projectConfig.lanes);
	const liveWriteScope = resolveWriteScopeMode({
		project: validateWriteScopeConfig(projectConfigPath, projectConfig.writeScope),
		global: validateWriteScopeConfig(globalConfigPath, globalConfig.writeScope),
	});
	const frozenWriteScopeMode = definition.write_scope_mode ?? DEFAULT_WRITE_SCOPE_MODE;
	if (!(WRITE_SCOPE_MODES as readonly unknown[]).includes(frozenWriteScopeMode)) {
		throw new Error(`Invalid retained write_scope_mode ${JSON.stringify(frozenWriteScopeMode)}`);
	}
	const frozenWriteScopeSource = definition.write_scope_mode_source ?? "built-in";
	if (!(WRITE_SCOPE_MODE_SOURCES as readonly unknown[]).includes(frozenWriteScopeSource)) {
		throw new Error(`Invalid retained write_scope_mode_source ${JSON.stringify(frozenWriteScopeSource)}`);
	}
	const writeScope: ResolvedWriteScopeMode = frozenWriteScopeMode === "blocking"
		? { mode: "blocking", source: frozenWriteScopeSource }
		: liveWriteScope.mode === "blocking"
			? { mode: "blocking", source: liveWriteScope.source }
			: { mode: frozenWriteScopeMode, source: frozenWriteScopeSource };
	const launchEvidence = resolveLaunchTimeEvidence({
		cwd,
		constraints,
		includeLearnedConstraints: true,
		includeFactoryKnowledge: true,
	});
	const learnedConstraints = launchEvidence.learned_constraints;
	const maxRevisionsCeiling = Math.min(projectLimits.ceilings.maxRevisions ?? Infinity, globalLimits.ceilings.maxRevisions ?? Infinity);
	const maxTotalAttemptsCeiling = Math.min(projectLimits.ceilings.maxTotalAttempts ?? Infinity, globalLimits.ceilings.maxTotalAttempts ?? Infinity);

	const decisions = new Map<string, PlannedDecision>();
	let fallbackCount = 0;
	for (const entry of definition.agents) {
		const rawFallbackSpec = (entry as { fallback_spec?: unknown }).fallback_spec;
		if (!entry.decision) {
			if (rawFallbackSpec !== undefined) {
				throw new Error(`Node ${entry.node.node_id}: retained fallback_spec requires decision.fallback`);
			}
			continue;
		}
		if (entry.decision.fallback !== undefined) {
			if (entry.node.kind === "command" || entry.node.kind === "delegate") {
				throw new Error(`Node ${entry.node.node_id}: fallback is only supported on agent decision nodes`);
			}
			if (!isRecord(entry.decision.fallback) || typeof entry.decision.fallback.persona !== "string" || !entry.decision.fallback.persona.trim()) {
				throw new Error(`Node ${entry.node.node_id}: retained decision.fallback must name a persona`);
			}
			if (entry.decision.structured_review !== true) {
				throw new Error(`Node ${entry.node.node_id}: decision.fallback requires decision.structured_review: true`);
			}
			if (!Array.isArray(entry.decision.loop_body) || entry.decision.loop_body.length !== 2) {
				throw new Error(`Node ${entry.node.node_id}: decision.fallback requires a two-agent loop body (got ${entry.decision.loop_body.join(" → ")})`);
			}
			const targetNode = nodes.find(candidate => candidate.node_id === entry.decision!.on_reject);
			if (!targetNode || !resolveRunnerCapabilities(targetNode)?.persona_fallback) {
				throw new Error(`Node ${entry.node.node_id}: decision.fallback target ${entry.decision.on_reject} cannot be a ${targetNode?.kind ?? "missing"} node`);
			}
			fallbackCount += 1;
			if (fallbackCount > 1) {
				throw new Error("at most one escalating loop (decision.fallback) is supported per run; other review loops stay ordinary");
			}
		} else if (rawFallbackSpec !== undefined) {
			throw new Error(`Node ${entry.node.node_id}: retained fallback_spec requires decision.fallback`);
		}
		if (entry.decision.structured_review !== undefined) {
			if (entry.node.kind === "command" || entry.node.kind === "delegate") {
				throw new Error(`Node ${entry.node.node_id}: structured_review is only supported on agent decision nodes`);
			}
			if (typeof entry.decision.structured_review !== "boolean") {
				throw new Error(`Node ${entry.node.node_id}: retained decision has invalid structured_review`);
			}
			if (entry.decision.structured_review === true) {
				if (entry.decision.field === "findings") {
					throw new Error(`Node ${entry.node.node_id}: retained decision.field cannot be "findings" when structured_review is enabled`);
				}
				if (entry.node.output_contract?.required_fields?.includes("findings")) {
					throw new Error(`Node ${entry.node.node_id}: retained output_contract cannot declare reserved field "findings" when structured_review is enabled`);
				}
				if (entry.node.output_contract?.properties && Object.hasOwn(entry.node.output_contract.properties, "findings")) {
					throw new Error(`Node ${entry.node.node_id}: retained output_contract.properties cannot declare reserved field "findings" when structured_review is enabled`);
				}
			}
		}
		if (entry.decision.reject_exit_codes !== undefined) {
			if (entry.node.kind !== "command") {
				throw new Error(`Node ${entry.node.node_id}: retained agent node cannot declare reject_exit_codes`);
			}
			if (!Array.isArray(entry.decision.reject_exit_codes) || entry.decision.reject_exit_codes.length === 0 ||
				!entry.decision.reject_exit_codes.every(c => typeof c === "number" && Number.isInteger(c) && c >= 1 && c <= 255) ||
				new Set(entry.decision.reject_exit_codes).size !== entry.decision.reject_exit_codes.length) {
				throw new Error(`Node ${entry.node.node_id}: retained decision has invalid reject_exit_codes`);
			}
		}
		if (entry.decision.max_revisions > maxRevisionsCeiling) {
			throw new Error(
				`Retained max_revisions for ${entry.node.node_id} (${entry.decision.max_revisions}) exceeds live configured ceiling (${maxRevisionsCeiling})`,
			);
		}
		decisions.set(entry.node.node_id, entry.decision);
	}
	for (const node of nodes) {
		if (node.intervention?.choices.some(choice => choice.route) && !decisions.has(node.node_id)) {
			throw new Error(`Node ${node.node_id}: only an intervention-enabled decision node may offer routing choices`);
		}
	}
	let decisionPlan: DecisionPlan | undefined;
	if (decisions.size > 0) {
		const maxTotal = definition.max_total_attempts;
		if (!Number.isSafeInteger(maxTotal) || maxTotal < nodes.length) {
			throw new Error("Retained max_total_attempts must cover the first attempt of every planned node");
		}
		if (maxTotal > maxTotalAttemptsCeiling) {
			throw new Error(`Retained max_total_attempts (${maxTotal}) exceeds live configured ceiling (${maxTotalAttemptsCeiling})`);
		}
		decisionPlan = {
			decisions,
			max_total_attempts: maxTotal,
			max_total_attempts_source: definition.max_total_attempts_source ?? "built-in",
		};
	}

	const coms = requiredString(definition.coms_extension, "coms_extension");
	try {
		if (!isAbsolute(coms) || !statSync(coms).isFile()) throw new Error("not a file");
		accessSync(coms, constants.R_OK);
	} catch {
		throw new Error(`Required retained Coms extension not found or unreadable: ${coms}`);
	}
	const worker = realpathSync(join(deps.extensionDir, "bootstrap", "worker.ts"));
	accessSync(worker, constants.R_OK);
	const hasCommandNode = nodes.some(node => node.kind === "command");
	const hasDelegateNode = nodes.some(node => node.kind === "delegate");
	if (hasCommandNode) {
		accessSync(realpathSync(join(deps.extensionDir, "bootstrap", "command-runner.ts")), constants.R_OK);
	}
	if (hasDelegateNode) {
		accessSync(realpathSync(join(deps.extensionDir, "bootstrap", "node-runner.ts")), constants.R_OK);
		if (deps.env[STUB_DELEGATE_FLAG] === "1") executableOnPath("bootstrap-fake-delegate", deps.env);
	}
	const commandNodeBinary = hasCommandNode || hasDelegateNode ? resolveNodeBinary(deps.env, deps.execPath, cwd) : "";
	const hasAgentNode = nodes.some(node => node.kind !== "command" && node.kind !== "delegate");
	const piBinary = hasAgentNode ? executableOnPath("pi", deps.env) : "";
	if (nodes.some(node => (resolveRunnerCapabilities(node)?.launch_mode ?? "host_terminal") === "host_terminal")) {
		deps.checkHostAvailable(!!options.checkHerdrEnv);
	}

	const instances = nodes.map((node, i) => instanceForNode(node.node_id, i));
	const instanceByNodeId = new Map(nodes.map((node, i) => [node.node_id, instances[i]]));
	const inbound = nodes.map(node => node.inbound_edges.map(sourceId => instanceByNodeId.get(sourceId)!));
	const outbound = nodes.map(node => plannedOutboundEdges(nodes, node.node_id).map(destId => instanceByNodeId.get(destId)!));
	const attempts = instances.map(instance => `${instance}.1`);
	const ownershipSchedule = computeOwnershipSchedule(nodes.map((node, i) => ({
		node_id: node.node_id,
		instance_id: instances[i],
		read_paths: node.read_paths,
		write_paths: node.write_paths,
	})));

	const validateRetainedLadder = (rawLadder: unknown, label: string, expectedModel: string, expectedThinking: string): ResolvedModelRung[] => {
		if (!Array.isArray(rawLadder) || rawLadder.length === 0 || rawLadder.length > 5) {
			throw new Error(`${label}: retained model_ladder must be a non-empty array of at most 5 rungs`);
		}
		let totalTries = 0;
		const parsed = rawLadder.map((rung, idx) => {
			if (!isRecord(rung) || typeof rung.model !== "string" || !/^[^\s/:\0]+\/[^\s/\0]+(?:\/[^\s/\0]+)*$/.test(rung.model)) {
				throw new Error(`${label}: retained model_ladder rung ${idx + 1} has invalid model`);
			}
			if (!isThinkingLevel(rung.thinking)) {
				throw new Error(`${label}: retained model_ladder rung ${idx + 1} has invalid thinking level ${JSON.stringify(rung.thinking)}`);
			}
			if (typeof rung.tries !== "number" || !Number.isSafeInteger(rung.tries) || rung.tries < 1 || rung.tries > 10) {
				throw new Error(`${label}: retained model_ladder rung ${idx + 1} has invalid tries ${JSON.stringify(rung.tries)}`);
			}
			totalTries += rung.tries;
			return { model: rung.model, thinking: rung.thinking, tries: rung.tries };
		});
		if (totalTries > 10) {
			throw new Error(`${label}: retained model_ladder exceeds 10 total tries (${totalTries})`);
		}
		if (totalTries - 1 > maxRevisionsCeiling) {
			throw new Error(`Retained model ladder for ${label} totals ${totalTries} tries (${totalTries - 1} revisions), exceeding live configured maxRevisions ceiling (${maxRevisionsCeiling})`);
		}
		if (parsed[0]!.model !== expectedModel || parsed[0]!.thinking !== expectedThinking) {
			throw new Error(`${label}: retained model_ladder rung 1 must match retained model/thinking`);
		}
		return parsed;
	};
	const fallbackSpecs = new Map<string, PreparedFallbackSpec>();
	const mapped = definition.agents.map((entry): PreparedNodeEntry => {
		const isCommand = entry.node.kind === "command" || (entry as { kind?: string }).kind === "command";
		const isDelegate = entry.node.kind === "delegate" || (entry as { kind?: string }).kind === "delegate";
		if (isCommand || isDelegate) {
			const agentRec = entry as unknown as Record<string, unknown>;
			const nonAgentLabel = isDelegate ? "delegate" : "command";
			for (const forbidden of ["model", "model_ladder", "thinking", "tools", "skills", "extensions", "mcp", "context_files", "system_prompt", "fallback_spec"] as const) {
				if (agentRec[forbidden] !== undefined) {
					throw new Error(`Node ${entry.node.node_id}: retained ${nonAgentLabel} node cannot carry ${forbidden}`);
				}
			}
			return {
				node: entry.node,
				def: { name: entry.node.node_id, description: "", tools: "", systemPrompt: "", file: "", allowedSkills: undefined },
				extensions: [],
				resolvedModel: { model: "(none)", thinking: undefined },
				isolation: COMMAND_NODE_ISOLATION,
			};
		}
		const agentEntry = entry as RetainedFactoryAgent;
		if (typeof agentEntry.system_prompt !== "string") throw new Error(`Node ${agentEntry.node.node_id}: missing retained system_prompt`);
		if (!/^[^\s/:\0]+\/[^\s/\0]+(?:\/[^\s/\0]+)*$/.test(agentEntry.model)) {
			throw new Error(`Node ${agentEntry.node.node_id}: invalid retained model ${JSON.stringify(agentEntry.model)}`);
		}
		if (!isThinkingLevel(agentEntry.thinking)) {
			throw new Error(`Node ${agentEntry.node.node_id}: invalid retained thinking level ${JSON.stringify(agentEntry.thinking)}`);
		}
		const modelLadder = agentEntry.model_ladder !== undefined
			? validateRetainedLadder(agentEntry.model_ladder, `Node ${agentEntry.node.node_id}`, agentEntry.model, agentEntry.thinking)
			: undefined;
		const toolsList = agentEntry.tools.mode === "declared" ? agentEntry.tools.names : [];
		const allowedSkills = agentEntry.skills.mode === "declared" ? agentEntry.skills.names : undefined;
		if (allowedSkills?.some(skill => skill.includes("\0") || skill === "none")) {
			throw new Error(`Node ${agentEntry.node.node_id}: invalid retained allowed skills`);
		}
		const rawExtMode = (agentEntry.extensions as { mode?: unknown } | undefined)?.mode;
		if (rawExtMode !== undefined && rawExtMode !== "isolated" && rawExtMode !== "inherit" && rawExtMode !== "inherit_with_additions") {
			throw new Error(`Node ${agentEntry.node.node_id}: invalid retained extensions mode ${JSON.stringify(rawExtMode)}`);
		}
		const rawMcp = (agentEntry as { mcp?: unknown }).mcp;
		let mcpMode: "disabled" | "inherit" | undefined;
		if (rawMcp !== undefined) {
			if (!isRecord(rawMcp) || (rawMcp.mode !== "disabled" && rawMcp.mode !== "inherit")) {
				throw new Error(`Node ${agentEntry.node.node_id}: invalid retained mcp policy`);
			}
			mcpMode = rawMcp.mode;
		}
		const rawContextFiles: unknown = agentEntry.context_files;
		let contextFilesMode: "disabled" | "inherit" | undefined;
		if (rawContextFiles !== undefined) {
			if (!isRecord(rawContextFiles) || (rawContextFiles.mode !== "disabled" && rawContextFiles.mode !== "inherit")) {
				throw new Error(`Node ${agentEntry.node.node_id}: invalid retained context_files policy`);
			}
			contextFilesMode = rawContextFiles.mode;
		}
		// Exact pre-change bound factory versions lack explicit isolation/mcp/context_files fields (`inherit_with_additions` or omitted extensions, with no mcp/context_files field).
		// Reject mixed shapes (e.g. modern extensions mode with absent mcp, or legacy inherit_with_additions combined with mcp/context_files).
		const isPreChange = (rawExtMode === undefined || rawExtMode === "inherit_with_additions") && mcpMode === undefined && contextFilesMode === undefined;
		if (!isPreChange) {
			if ((rawExtMode === "isolated" || rawExtMode === "inherit") && mcpMode === undefined) {
				throw new Error(`Node ${agentEntry.node.node_id}: retained mcp policy is required when extensions.mode is ${JSON.stringify(rawExtMode)}`);
			}
			if (rawExtMode === "inherit_with_additions" && (mcpMode !== undefined || contextFilesMode !== undefined)) {
				throw new Error(`Node ${agentEntry.node.node_id}: retained definition cannot mix extensions.mode "inherit_with_additions" with explicit ${mcpMode !== undefined ? "mcp" : "context_files"} policy`);
			}
			if (rawExtMode === undefined && (mcpMode !== undefined || contextFilesMode !== undefined)) {
				throw new Error(`Node ${agentEntry.node.node_id}: retained definition has explicit ${mcpMode !== undefined ? "mcp" : "context_files"} policy without extensions.mode`);
			}
		}
		const isolation: ResolvedNodeIsolation = isPreChange
			? { inheritExtensions: true, inheritMcp: true, inheritSkills: allowedSkills === undefined, contextFiles: true, legacyUnisolated: true }
			: {
				inheritExtensions: rawExtMode === "inherit",
				inheritMcp: mcpMode === "inherit",
				inheritSkills: allowedSkills === undefined,
				contextFiles: contextFilesMode === undefined ? true : contextFilesMode === "inherit",
				legacyUnisolated: false,
			};
		const extensionPaths = agentEntry.extensions?.paths ?? [];
		for (const extPath of extensionPaths) {
			try {
				if (!isAbsolute(extPath) || !statSync(extPath).isFile()) throw new Error("not a file");
				accessSync(extPath, constants.R_OK);
			} catch {
				throw new Error(`Node ${agentEntry.node.node_id}: required retained extension not found or unreadable: ${extPath}`);
			}
		}
		if (agentEntry.decision?.fallback) {
			const fb = agentEntry.fallback_spec;
			const fbLabel = `Node ${agentEntry.node.node_id} fallback`;
			if (!fb || !isRecord(fb)) {
				throw new Error(`${fbLabel}: missing retained fallback_spec`);
			}
			if (typeof fb.persona_name !== "string" || fb.persona_name !== agentEntry.decision.fallback.persona) {
				throw new Error(`${fbLabel}: retained fallback_spec persona_name does not match decision.fallback.persona`);
			}
			if (typeof fb.system_prompt !== "string") {
				throw new Error(`${fbLabel}: missing retained system_prompt`);
			}
			const computedPromptSha = createHash("sha256").update(fb.system_prompt).digest("hex");
			if (fb.system_prompt_sha256 !== computedPromptSha) {
				throw new Error(`${fbLabel}: retained system_prompt_sha256 does not match system_prompt`);
			}
			if (agentEntry.decision.fallback.system_prompt_sha256 !== undefined && agentEntry.decision.fallback.system_prompt_sha256 !== computedPromptSha) {
				throw new Error(`${fbLabel}: decision.fallback.system_prompt_sha256 does not match retained fallback_spec`);
			}
			if (typeof fb.persona_content_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(fb.persona_content_sha256)) {
				throw new Error(`${fbLabel}: invalid retained persona_content_sha256`);
			}
			if (!/^[^\s/:\0]+\/[^\s/\0]+(?:\/[^\s/\0]+)*$/.test(fb.model)) {
				throw new Error(`${fbLabel}: invalid retained model ${JSON.stringify(fb.model)}`);
			}
			if (!isThinkingLevel(fb.thinking)) {
				throw new Error(`${fbLabel}: invalid retained thinking level ${JSON.stringify(fb.thinking)}`);
			}
			if (agentEntry.decision.fallback.model !== undefined && agentEntry.decision.fallback.model !== fb.model) {
				throw new Error(`${fbLabel}: decision.fallback.model does not match retained fallback_spec`);
			}
			if (agentEntry.decision.fallback.thinking !== undefined && agentEntry.decision.fallback.thinking !== fb.thinking) {
				throw new Error(`${fbLabel}: decision.fallback.thinking does not match retained fallback_spec`);
			}
			const fbLadder = fb.model_ladder !== undefined
				? validateRetainedLadder(fb.model_ladder, fbLabel, fb.model, fb.thinking)
				: undefined;
			const decLadder = agentEntry.decision.fallback.model_ladder;
			if (Boolean(fbLadder) !== Boolean(decLadder) || (fbLadder && decLadder && canonicalJson(fbLadder) !== canonicalJson(decLadder))) {
				throw new Error(`${fbLabel}: decision.fallback.model_ladder does not match retained fallback_spec`);
			}
			const fbToolsList = fb.tools.mode === "declared" ? fb.tools.names : [];
			const fbSkills = fb.skills.mode === "declared" ? fb.skills.names : undefined;
			if (fbSkills?.some(skill => skill.includes("\0") || skill === "none")) {
				throw new Error(`${fbLabel}: invalid retained allowed skills`);
			}
			const fbExtMode = fb.extensions?.mode;
			if (fbExtMode !== "isolated" && fbExtMode !== "inherit") {
				throw new Error(`${fbLabel}: invalid retained extensions mode ${JSON.stringify(fbExtMode)}`);
			}
			if (!isRecord(fb.mcp) || (fb.mcp.mode !== "disabled" && fb.mcp.mode !== "inherit")) {
				throw new Error(`${fbLabel}: invalid retained mcp policy`);
			}
			if (fb.context_files !== undefined && (!isRecord(fb.context_files) || (fb.context_files.mode !== "disabled" && fb.context_files.mode !== "inherit"))) {
				throw new Error(`${fbLabel}: invalid retained context_files policy`);
			}
			const fbExtPaths = [...new Set(fb.extensions?.paths ?? [])];
			for (const extPath of fbExtPaths) {
				try {
					if (!isAbsolute(extPath) || !statSync(extPath).isFile()) throw new Error("not a file");
					accessSync(extPath, constants.R_OK);
				} catch {
					throw new Error(`${fbLabel}: required retained extension not found or unreadable: ${extPath}`);
				}
			}
			fallbackSpecs.set(agentEntry.node.node_id, {
				reviewerNodeId: agentEntry.node.node_id,
				targetNodeId: agentEntry.decision.on_reject,
				def: {
					name: fb.persona_name,
					description: "",
					tools: fbToolsList.join(","),
					systemPrompt: fb.system_prompt,
					file: fb.persona_file,
					...(fb.persona_source !== undefined ? { source: fb.persona_source } : {}),
					allowedSkills: fbSkills,
				},
				extensions: fbExtPaths,
				resolvedModel: { model: fb.model, thinking: fb.thinking },
				...(fbLadder ? { modelLadder: fbLadder } : {}),
				isolation: {
					inheritExtensions: fbExtMode === "inherit",
					inheritMcp: fb.mcp.mode === "inherit",
					inheritSkills: fbSkills === undefined,
					contextFiles: fb.context_files === undefined ? true : fb.context_files.mode === "inherit",
					legacyUnisolated: false,
				},
				systemPromptSha256: fb.system_prompt_sha256,
				personaContentSha256: fb.persona_content_sha256,
			});
		}
		return {
			node: agentEntry.node,
			def: {
				name: agentEntry.persona_name,
				description: "",
				tools: toolsList.join(","),
				systemPrompt: agentEntry.system_prompt,
				file: agentEntry.persona_file,
				allowedSkills,
			},
			extensions: extensionPaths,
			resolvedModel: { model: agentEntry.model, thinking: agentEntry.thinking },
			...(modelLadder ? { modelLadder } : {}),
			isolation,
		};
	});
	const ladderByNodeId = new Map(mapped.filter(entry => entry.modelLadder !== undefined).map(entry => [entry.node.node_id, entry.modelLadder!]));
	if (decisionPlan) {
		for (const [nodeId, decision] of decisionPlan.decisions) {
			const targetLadder = ladderByNodeId.get(decision.on_reject);
			const expectedTries = targetLadder ? totalLadderTries(targetLadder) : undefined;
			if (decision.builder_ladder_tries !== expectedTries) {
				throw new Error(`Node ${nodeId}: retained decision builder_ladder_tries (${decision.builder_ladder_tries ?? "none"}) does not match target ${decision.on_reject} model ladder (${expectedTries ?? "none"})`);
			}
			if (expectedTries !== undefined && decision.max_revisions !== expectedTries - 1) {
				throw new Error(`Node ${nodeId}: retained decision max_revisions (${decision.max_revisions}) does not match target ${decision.on_reject} model ladder tries (${expectedTries})`);
			}
		}
		const fallbackDecision = [...decisionPlan.decisions.values()].find(d => d.fallback !== undefined);
		if (fallbackDecision) {
			const fbTries = fallbackTriesOf(fallbackDecision.fallback);
			const minRequired = nodes.length + fallbackDecision.max_revisions * fallbackDecision.loop_body.length + 2 * fbTries;
			if (decisionPlan.max_total_attempts < minRequired) {
				throw new Error(`Retained max_total_attempts (${decisionPlan.max_total_attempts} from ${decisionPlan.max_total_attempts_source}) cannot cover initial attempts, loop revisions, and the fallback attempts (${minRequired} required)`);
			}
		}
	}
	const hasFallbackLadder = [...fallbackSpecs.values()].some(spec => spec.modelLadder !== undefined);
	const hasModelLadder = ladderByNodeId.size > 0 || hasFallbackLadder;
	let ladderBudget: PreparedPlan["ladderBudget"];
	if (hasModelLadder) {
		const maxTotal = definition.max_total_attempts;
		if (!Number.isSafeInteger(maxTotal) || maxTotal < nodes.length) {
			throw new Error("Retained max_total_attempts must cover the first attempt of every planned node");
		}
		if (maxTotal > maxTotalAttemptsCeiling) {
			throw new Error(`Retained max_total_attempts (${maxTotal}) exceeds live configured ceiling (${maxTotalAttemptsCeiling})`);
		}
		ladderBudget = {
			max_total_attempts: maxTotal,
			max_total_attempts_source: definition.max_total_attempts_source ?? "built-in",
			node_count: nodes.length,
		};
	}
	const allowedSkills = mapped.some(({ node, def }) => node.kind !== "command" && def.allowedSkills !== undefined)
		? mapped.map(({ node, def }) => node.kind === "command" ? null : (def.allowedSkills ?? null))
		: undefined;
	const thinking = mapped.map(({ node, resolvedModel }) => node.kind === "command" ? null : (resolvedModel.thinking ?? null));
	const isolation = mapped.some(({ node, isolation }) => node.kind !== "command" && hasNonDefaultIsolation(isolation))
		? mapped.map(({ node, isolation }) => node.kind === "command" ? null : { inheritExtensions: isolation.inheritExtensions, inheritMcp: isolation.inheritMcp, inheritSkills: isolation.inheritSkills, contextFiles: isolation.contextFiles })
		: undefined;

	return {
		topology: definition.topology,
		task: definition.task,
		cwd,
		cleanup: definition.cleanup,
		cleanupSettleMs,
		goal,
		acceptance_criteria,
		constraints,
		form,
		collaborationMode,
		failurePolicy,
		writeScope,
		nodes,
		readyTimeout,
		taskTimeout,
		dependencyWaitTimeout,
		livenessTimeout,
		cancelGrace,
		mapped,
		coms,
		worker,
		piBinary,
		commandNodeBinary,
		instances,
		inbound,
		outbound,
		attempts,
		ownershipSchedule,
		decisionPlan,
		...(ladderBudget ? { ladderBudget } : {}),
		...(fallbackSpecs.size > 0 ? { fallbackSpecs } : {}),
		lanes,
		launchEvidence,
		learnedConstraints,
		allowedSkills,
		thinking,
		isolation,
	};
}

export function replayPlanMismatchError(
	store: SessionStore,
	existing: { task_id: string; learned_constraints_digest?: string; factory_knowledge_digest?: string },
	currentDigest?: string,
	currentKnowledgeDigest?: string,
): Error {
	let previousDigest = existing.learned_constraints_digest;
	if (previousDigest === undefined) {
		try { previousDigest = store.load(existing.task_id).learned_constraints?.digest; } catch { /* ignore */ }
	}
	if ((previousDigest ?? null) !== (currentDigest ?? null)) {
		return new Error(
			`request_id was already used for a different bootstrap plan (learned constraints digest changed from ${previousDigest ?? "none"} to ${currentDigest ?? "none"})`,
		);
	}
	let previousKnowledgeDigest = existing.factory_knowledge_digest;
	if (previousKnowledgeDigest === undefined) {
		try { previousKnowledgeDigest = store.load(existing.task_id).factory_knowledge?.digest; } catch { /* ignore */ }
	}
	if ((previousKnowledgeDigest ?? null) !== (currentKnowledgeDigest ?? null)) {
		return new Error(
			`request_id was already used for a different bootstrap plan (factory knowledge digest changed from ${previousKnowledgeDigest ?? "none"} to ${currentKnowledgeDigest ?? "none"})`,
		);
	}
	return new Error("request_id was already used for a different bootstrap plan");
}

/** Validate and prepare a direct-run launch request (including optional staged-plan drift verification). */
export function prepareDirectLaunch(
	deps: Pick<PlanningDeps, "env" | "home" | "execPath" | "extensionDir" | "store" | "checkHostAvailable" | "assertNotFactoryRequestId">,
	request: GenerateRequest,
	model?: { provider: string; id: string },
	signal?: AbortSignal,
	expectedStaged?: { plan_id: string; fingerprint: string; prereq_digest: string },
): PreparedLaunchData {
	checkAbort(signal);
	if (request.personas !== undefined) {
		throw new Error('Inline "personas" are only supported on Factory drafts; direct runs must use Persona files in .pi/agents/ or ~/.pi/agent/agents/.');
	}
	if (request.restart !== undefined) {
		throw new Error("restart applies only to factory definitions; direct runs do not support restart.");
	}
	if (request.request_id !== undefined) {
		requiredString(request.request_id, "request_id");
		deps.assertNotFactoryRequestId(request.request_id);
	}
	const prepared = preparePlan(deps, request, model, false, "defer");
	const { cwd, cleanup, cleanupSettleMs, nodes, readyTimeout, collaborationMode, failurePolicy, decisionPlan, allowedSkills, thinking } = prepared;
	const reviewPlan: ReviewPlan | undefined = decisionPlan && {
		max_total_attempts: decisionPlan.max_total_attempts,
		max_total_attempts_source: decisionPlan.max_total_attempts_source,
		node_count: nodes.length,
		loops: [...decisionPlan.decisions].map(([id, decision]) => {
			const reviewer = prepared.instances[nodes.findIndex(node => node.node_id === id)];
			const target = prepared.instances[nodes.findIndex(node => node.node_id === decision.on_reject)];
			return {
				...decision,
				...(decision.fallback ? { fallback: { ...decision.fallback, instance_id: fallbackInstanceForTarget(target) } } : {}),
				reviewer,
				target,
				members: decision.loop_body.map(memberId => prepared.instances[nodes.findIndex(node => node.node_id === memberId)]),
			};
		}),
	};
	validateFirstAttempts(prepared);
	const fingerprint = preparedFingerprint(request, model, prepared);
	if (expectedStaged) {
		if (fingerprint !== expectedStaged.fingerprint) {
			throw new Error(`Staged plan "${expectedStaged.plan_id}" drifted since dry_run (plan fingerprint changed); re-run bootstrap_generate with dry_run: true.`);
		}
		if (stagedPrereqDigest(prepared) !== expectedStaged.prereq_digest) {
			throw new Error(`Staged plan "${expectedStaged.plan_id}" drifted since dry_run (resolved persona, model, or prerequisite configuration changed); re-run bootstrap_generate with dry_run: true.`);
		}
	}
	const isGraph = request.topology === "graph";
	// Fingerprints from before isolation overrides or common extensions cannot describe a plan that has either.
	const hasIsolationOrCommonExtensions = prepared.isolation !== undefined || prepared.commonExtensions !== undefined;
	// Old pure-command reservations hashed the dispatcher model. Match them only with the original model.
	const legacyCommandFingerprint = model && request.request_id && nodes.every(node => node.kind === "command")
		? preparedFingerprint(request, model, prepared, true) : undefined;
	// A reservation predating canonical fingerprints has neither a thinking level nor allowed skills.
	const legacyFingerprint = !hasIsolationOrCommonExtensions && cleanup === "manual" && cleanupSettleMs === DEFAULT_CLEANUP_SETTLE_MS && !reviewPlan && !isGraph && allowedSkills === undefined && thinking.every(level => level === null) ? oldestFingerprint(request, cwd, nodes, model) : undefined;
	// Pre-09 node-form runs lacked collaboration_mode/failure_policy (and pre-04 runs also lacked dependency_policy).
	const usesDefaultTeamPolicies = !hasIsolationOrCommonExtensions && !reviewPlan && !isGraph && collaborationMode === "independent" && failurePolicy === "independent" && !nodes.some(node => node.read_paths !== undefined || node.write_paths !== undefined);
	const pre09Fingerprint = usesDefaultTeamPolicies ? computePlanFingerprint(request, cwd, nodes, readyTimeout, thinking, model, true, collaborationMode, failurePolicy, false, allowedSkills) : undefined;
	const pre04Fingerprint = usesDefaultTeamPolicies && usesOutcomes(nodes) ? computePlanFingerprint(request, cwd, nodes, readyTimeout, thinking, model, false, collaborationMode, failurePolicy, false, allowedSkills) : undefined;
	const launchedBeforeTeamPolicies = (taskId: string): boolean => {
		try { const loaded = deps.store.load(taskId); return loaded.collaboration_mode === undefined && loaded.failure_policy === undefined; } catch { return false; }
	};
	const launchedBeforePolicies = (taskId: string): boolean => {
		try { return deps.store.load(taskId).pane_manifest.every(entry => entry.dependency_policy === undefined); } catch { return false; }
	};
	const samePlan = (existing: { fingerprint: string; task_id: string; plan_id?: string }) =>
		(expectedStaged === undefined || existing.plan_id === undefined || existing.plan_id === expectedStaged.plan_id)
		&& (existing.fingerprint === fingerprint || existing.fingerprint === legacyFingerprint
			|| (legacyCommandFingerprint !== undefined && existing.fingerprint === legacyCommandFingerprint)
			|| (pre09Fingerprint !== undefined && existing.fingerprint === pre09Fingerprint && launchedBeforeTeamPolicies(existing.task_id))
			|| (pre04Fingerprint !== undefined && existing.fingerprint === pre04Fingerprint && launchedBeforePolicies(existing.task_id)));
	return {
		prepared,
		fingerprint,
		samePlan,
		requestId: request.request_id,
		planId: expectedStaged?.plan_id,
		artifactValidation: "standalone",
		hasExplicitCleanupPolicy: request.topology === "graph" || request.cleanup !== undefined || request.cleanup_settle_ms !== undefined,
	};
}

/** Resolve a staged plan by `plan_id`, replaying an existing request reservation or returning prepared launch data. */
export async function resolveStagedPlanForLaunch(
	deps: PlanningDeps,
	params: {
		planId: string;
		requestId: string | undefined;
		model?: { provider: string; id: string };
		signal?: AbortSignal;
	},
): Promise<{ kind: "replayed"; manifest: BootstrapManifest } | { kind: "launch"; launchData: PreparedLaunchData }> {
	const { planId, requestId, model, signal } = params;
	checkAbort(signal);
	const { id, file } = stagedPlanPath(deps.store.indexRoot, planId);
	const effectiveRequestId = requestId ?? `staged:${id}`;
	requiredString(effectiveRequestId, "request_id");
	deps.assertNotFactoryRequestId(effectiveRequestId);
	const requestKey = createHash("sha256").update(effectiveRequestId).digest("hex");
	const requestPath = join(deps.store.indexRoot, `request-${requestKey}.json`);
	if (existsSync(requestPath)) {
		const replayed = await withRunLock(join(deps.store.indexRoot, requestKey), async () => {
			if (!existsSync(requestPath)) return undefined;
			const existing = readJson<{ fingerprint: string; task_id: string; plan_id?: string; project_cwd?: string; learned_constraints_digest?: string; factory_managed?: unknown }>(requestPath);
			let stagedMeta: { fingerprint: string; project_cwd?: string } | undefined;
			if (pathEntryExists(file)) {
				try {
					const raw = readStartupJson<unknown>(file, `staged plan ${id}`, STAGED_PLAN_MAX_BYTES);
					if (isRecord(raw) && raw.version === STAGED_PLAN_VERSION && raw.plan_id === id && typeof raw.fingerprint === "string" && /^[0-9a-f]{64}$/.test(raw.fingerprint)) {
						const project_cwd = isRecord(raw.request) && typeof raw.request.project_cwd === "string" ? raw.request.project_cwd : undefined;
						stagedMeta = { fingerprint: raw.fingerprint, project_cwd };
					}
				} catch { /* Treat unreadable/corrupt staged plan as absent for legacy fallback checks below. */ }
			}
			const existingCwd = typeof existing.project_cwd === "string" ? existing.project_cwd : stagedMeta?.project_cwd;
			if (existing.factory_managed !== undefined || deps.isFactoryManagedRun(existing.task_id, existingCwd)) {
				throw new Error(`Refusing direct replay of factory-managed request_id (run ${existing.task_id})`);
			}
			if (typeof existing.plan_id === "string") {
				// Plan-backed reservations replay only when the same plan_id is presented (TTL/drift independent).
				if (existing.plan_id !== id) return undefined;
			} else {
				// Legacy/non-plan reservations without plan_id never replay blindly unless the staged file is readable and matches fingerprint.
				if (!stagedMeta) return undefined;
				if (existing.fingerprint !== stagedMeta.fingerprint) {
					throw replayPlanMismatchError(deps.store, existing);
				}
			}
			return withRunLock(join(deps.store.indexRoot, existing.task_id), async () => deps.reconcileRun(deps.store.load(existing.task_id), true), undefined, signal);
		}, undefined, signal);
		if (replayed) return { kind: "replayed", manifest: replayed };
	}
	pruneExpiredStagedPlans(deps.store.indexRoot, deps.now, id);
	const staged = readStagedPlan(deps.store.indexRoot, deps.now, id);
	const launchData = prepareDirectLaunch(
		deps,
		{ ...staged.request, request_id: effectiveRequestId },
		model,
		signal,
		{ plan_id: staged.plan_id, fingerprint: staged.fingerprint, prereq_digest: staged.prereq_digest },
	);
	return { kind: "launch", launchData };
}
