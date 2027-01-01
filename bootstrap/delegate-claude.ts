/** Pure Claude Code headless harness adapter. Never spawns, signals, or reaps processes. */
import { resolve } from "node:path";
import { projectFailureTrace } from "./failure-trace.ts";
import {
	enrichArtifactsWithProvenance,
	formatAuthoritativeBriefWithMeta,
	formatDelegateReadOnlyRecordsBlock,
	formatPeerDataSection,
	resolvedOutboundEdges,
	truncateUtf8,
	validateArtifactHashes,
	validateOutputContract,
	type ArtifactMetadata,
	type OutputContract,
} from "./contracts.ts";
import { activeKey } from "./node-admission.ts";
import { delegateRevisionAttempts } from "./delegate-inputs.ts";
import { hasPinnedKnowledge } from "./knowledge.ts";
import { buildCommandEnv, discoverDeclaredArtifacts } from "./node-runner-command.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { attemptNumber, reviewLoopFor, reviewVerdict, type ReviewLoop } from "./review-loop.ts";
import { errorMessage, inboundEdgesOf, type BootstrapResult, type WorkerConfig } from "./session-store.ts";
import { formatSteeringNotesBlock } from "./steering.ts";
import type { DelegateAuthMode } from "./delegate-auth.ts";
import { CLAUDE_DELEGATE_CAPABILITIES, normalizeDelegateConfig, resolveDelegateAuth } from "./delegate-config.ts";
import { delegateRecord, tokenCount, type DelegateCloudProvider, type DelegateErrorClass, type DelegateEvidence } from "./delegate-evidence.ts";
import { requireDelegateTranscripts } from "./delegate-transcript.ts";

export { CLAUDE_DELEGATE_CAPABILITIES };

/** Minimum Claude Code version verified for --bare, --restricted, --system-prompt-snapshot, and --json-schema (research 2.1.340, local probe 2.1.346). */
export const MIN_CLAUDE_VERSION: readonly [number, number, number] = [2, 1, 340];

/** Bounded single-event line length for incremental JSON parsing (full transcript stays uncapped). */
const MAX_CLAUDE_EVENT_LINE_BYTES = 16 * 1024 * 1024;

/** First-party Anthropic authentication variables copied when no third-party provider is selected. */
const CLAUDE_ANTHROPIC_ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
] as const;

/** AWS Bedrock variables copied only when CLAUDE_CODE_USE_BEDROCK is enabled. */
const CLAUDE_BEDROCK_ENV = [
	"CLAUDE_CODE_USE_BEDROCK",
	"AWS_REGION",
	"AWS_DEFAULT_REGION",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_PROFILE",
	"AWS_BEARER_TOKEN_BEDROCK",
] as const;

/** Google Vertex variables copied only when CLAUDE_CODE_USE_VERTEX is enabled. */
const CLAUDE_VERTEX_ENV = [
	"CLAUDE_CODE_USE_VERTEX",
	"CLOUD_ML_REGION",
	"ANTHROPIC_VERTEX_PROJECT_ID",
	"GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/** Azure Foundry variables copied only when CLAUDE_CODE_USE_FOUNDRY is enabled. */
const CLAUDE_FOUNDRY_ENV = [
	"CLAUDE_CODE_USE_FOUNDRY",
	"ANTHROPIC_FOUNDRY_RESOURCE",
	"ANTHROPIC_FOUNDRY_API_KEY",
] as const;

/** Union of all declared provider authentication variables (copied selectively per active provider). */
export const CLAUDE_AUTH_ENV = [
	...CLAUDE_ANTHROPIC_ENV,
	...CLAUDE_BEDROCK_ENV,
	...CLAUDE_VERTEX_ENV,
	...CLAUDE_FOUNDRY_ENV,
] as const;

/**
 * Isolation rebuilt for `subscription` auth, where `--bare` is dropped (it never reads OAuth or the keychain).
 * Applied in BOTH permission postures. This is the single place the set lives. Proven live on Claude Code 2.1.353
 * (`delegate-claude-live.test.ts`, ADR 0018); each member below says what the probe showed.
 * - `--setting-sources ""` (empty list is accepted, coexists with `--restricted`): without it a user-level and a project-level
 *   hook both ran under `bypass`. Alone it also stops CLAUDE.md from loading.
 * - `--disable-slash-commands`: without it 52 slash commands and 18 skills reached the session even with no setting sources.
 * - `--no-chrome`: not shown necessary on 2.1.353 (no Chrome tools appear without it); kept as an explicit pin.
 * - env `CLAUDE_CODE_DISABLE_AUTO_MEMORY`: real; without it the init event reports `memory_paths` (auto-memory on).
 * - env `CLAUDE_CODE_DISABLE_CLAUDE_MDS`: real; alone it also stops CLAUDE.md loading, so it is redundant with the
 *   empty setting sources on 2.1.353 and kept as defence in depth.
 * `--safe-mode` is deliberately not used: the explicit set above is enough and keeps auth, model and tools untouched.
 */
export const CLAUDE_SUBSCRIPTION_ISOLATION = {
	flags: ["--setting-sources", "", "--disable-slash-commands", "--no-chrome"],
	env: {
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
	},
} as const;

const DELEGATE_STEERING_AUTHORITY_GUIDANCE =
	"If a steering note conflicts irreconcilably with your assignment, write scope, or risk-lane rules, report the conflict in your final result and fail if you cannot proceed safely.";

const READ_ONLY_TOOLS = "Read,Grep,Glob";
const WORKSPACE_WRITE_TOOLS = "Read,Grep,Glob,Edit,Write";

/** Conservative allowlist of benign extra_flags with exact arity (0 = boolean flag, 1 = takes one separate value). */
const ALLOWED_EXTRA_FLAGS = new Map<string, 0 | 1>([
	["--append-system-prompt", 1],
	["--max-turns", 1],
	["--max-budget-usd", 1],
	["--fallback-model", 1],
	["--disallowedTools", 1],
	["--exclude-dynamic-system-prompt-sections", 0],
]);

function validateExtraFlags(extraFlags: readonly string[], nodeId: string): void {
	for (let i = 0; i < extraFlags.length; i++) {
		const flag = extraFlags[i];
		if (flag === "--") {
			throw new Error(`Node ${nodeId}: Claude delegate cannot pass option terminator "--" in extra_flags`);
		}
		if (flag.includes("=")) {
			throw new Error(`Node ${nodeId}: Claude delegate extra_flags must use separate arguments instead of "${flag}"`);
		}
		const arity = ALLOWED_EXTRA_FLAGS.get(flag);
		if (arity === undefined) {
			throw new Error(`Node ${nodeId}: Claude delegate cannot pass disallowed extra_flag "${flag}"`);
		}
		if (arity === 1) {
			if (i + 1 >= extraFlags.length) {
				throw new Error(`Node ${nodeId}: Claude delegate extra_flag "${flag}" requires a value`);
			}
			const value = extraFlags[i + 1];
			const allowLeadingDash = flag === "--append-system-prompt";
			if (!value || value === "--" || (!allowLeadingDash && value.startsWith("-"))) {
				throw new Error(`Node ${nodeId}: Claude delegate extra_flag "${flag}" requires a valid value`);
			}
			i += 1;
		}
	}
}

export interface ClaudePreflightInput {
	env: NodeJS.ProcessEnv;
	binaryPath: string | undefined;
	versionOutput: string | undefined;
	/** The node's Auth mode; absent means `api_key` (today's preflight). */
	auth?: DelegateAuthMode;
	/** The node's `passthrough_env` names; a supplied CLAUDE_CODE_OAUTH_TOKEN must arrive through here. */
	passthroughEnv?: readonly string[];
	/** Raw stdout of `claude auth status`, probed by the shared probe seam with no ANTHROPIC_* variables. Plain data; never read from disk here. */
	authStatusOutput?: string;
}

export const CLAUDE_OAUTH_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

/** First-party Anthropic variables and provider switches: never part of a subscription environment or its `claude auth status` probe. */
export function isClaudeProviderEnvName(name: string): boolean {
	return name.startsWith("ANTHROPIC_") || name.startsWith("CLAUDE_CODE_USE_");
}

/** True when a `setup-token` token is present in `env` and the node opted in by naming it in `passthrough_env`. */
export function hasPassthroughOAuthToken(env: NodeJS.ProcessEnv, passthroughEnv: readonly string[] | undefined): boolean {
	return envSet(env, CLAUDE_OAUTH_TOKEN_ENV) && passthroughEnv?.includes(CLAUDE_OAUTH_TOKEN_ENV) === true;
}

export type ClaudePreflightResult =
	| { ok: true; binaryPath: string; version: string }
	| { ok: false; errorClass: "configuration"; reason: string };

const nonEmpty = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
const envSet = (env: NodeJS.ProcessEnv, name: string): boolean => typeof env[name] === "string" && env[name]!.trim().length > 0;

function parseClaudeVersion(output: string | undefined): { raw: string; tuple: [number, number, number] } | null {
	if (!output) return null;
	const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(output);
	if (!match) return null;
	const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
	if (tuple.some(part => !Number.isSafeInteger(part))) return null;
	return { raw: match[0], tuple };
}

function versionAtLeast(actual: readonly [number, number, number], minimum: readonly [number, number, number]): boolean {
	for (let i = 0; i < 3; i++) {
		if (actual[i] > minimum[i]) return true;
		if (actual[i] < minimum[i]) return false;
	}
	return true;
}

function isProviderEnabled(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.trim().toLowerCase();
	return normalized === "1" || normalized === "true";
}

function hasClaudeCredentials(env: NodeJS.ProcessEnv): boolean {
	if (isProviderEnabled(env.CLAUDE_CODE_USE_BEDROCK)) {
		// Accept bearer token, named profile, static keys, or AWS default-chain markers (best-effort; credential reachability cannot be verified purely).
		return envSet(env, "AWS_BEARER_TOKEN_BEDROCK")
			|| envSet(env, "AWS_PROFILE")
			|| (envSet(env, "AWS_ACCESS_KEY_ID") && envSet(env, "AWS_SECRET_ACCESS_KEY"))
			|| envSet(env, "AWS_REGION")
			|| envSet(env, "AWS_DEFAULT_REGION");
	}
	if (isProviderEnabled(env.CLAUDE_CODE_USE_VERTEX)) {
		return envSet(env, "ANTHROPIC_VERTEX_PROJECT_ID") && envSet(env, "CLOUD_ML_REGION");
	}
	if (isProviderEnabled(env.CLAUDE_CODE_USE_FOUNDRY)) {
		return envSet(env, "ANTHROPIC_FOUNDRY_RESOURCE");
	}
	// apiKeyHelper via --settings is intentionally not accepted in scoped mode because --settings can widen posture.
	return envSet(env, "ANTHROPIC_API_KEY") || envSet(env, "ANTHROPIC_AUTH_TOKEN");
}

const SUBSCRIPTION_SIGN_IN_HINT = "sign in with `claude auth login` (or supply a `claude setup-token` token as CLAUDE_CODE_OAUTH_TOKEN through passthrough_env), check with `claude auth status`, or set auth to \"api_key\" on this node to use an API key instead";

function subscriptionAuthFailure(detail: string): ClaudePreflightResult {
	return { ok: false, errorClass: "configuration", reason: `Claude subscription auth unavailable: ${detail}; ${SUBSCRIPTION_SIGN_IN_HINT}` };
}

/** Checks `claude auth status` JSON for a subscription login. Never echoes anything but a short enumerated auth method. */
function checkSubscriptionAuth(input: ClaudePreflightInput): ClaudePreflightResult | undefined {
	if (hasPassthroughOAuthToken(input.env, input.passthroughEnv)) return undefined;
	let status: unknown;
	try {
		status = input.authStatusOutput === undefined ? undefined : JSON.parse(input.authStatusOutput);
	} catch {
		status = undefined;
	}
	if (typeof status !== "object" || status === null) {
		return subscriptionAuthFailure("could not determine the login from `claude auth status`");
	}
	const { loggedIn, authMethod } = status as { loggedIn?: unknown; authMethod?: unknown };
	if (loggedIn !== true) return subscriptionAuthFailure("Claude Code is signed out");
	if (authMethod === "claude.ai") return undefined;
	const method = typeof authMethod === "string" && /^[a-z0-9._-]{1,32}$/i.test(authMethod) ? authMethod : "unknown";
	return subscriptionAuthFailure(`Claude Code reports auth method "${method}", not a subscription login ("claude.ai")`);
}

/** Pure preflight check verifying executable presence, supported version, and credential availability. */
export function checkClaudePreflight(input: ClaudePreflightInput): ClaudePreflightResult {
	if (!input.binaryPath) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Claude Code executable \"claude\" not found on PATH",
		};
	}
	const parsed = parseClaudeVersion(input.versionOutput);
	if (!parsed) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Claude Code version could not be parsed from "${(input.versionOutput ?? "").trim().slice(0, 80)}"`,
		};
	}
	if (!versionAtLeast(parsed.tuple, MIN_CLAUDE_VERSION)) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Unsupported Claude Code version ${parsed.raw}; requires >= ${MIN_CLAUDE_VERSION.join(".")}`,
		};
	}
	if (input.auth === "subscription") {
		const failure = checkSubscriptionAuth(input);
		if (failure) return failure;
		return { ok: true, binaryPath: input.binaryPath, version: parsed.raw };
	}
	if (!hasClaudeCredentials(input.env)) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Claude Code credentials unavailable under --bare (set ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or Bedrock/Vertex/Foundry provider variables)",
		};
	}
	return { ok: true, binaryPath: input.binaryPath, version: parsed.raw };
}

function copyEnvVars(target: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv, names: readonly string[]): void {
	for (const name of names) {
		if (source[name] !== undefined) target[name] = source[name];
	}
}

/** Names never allowed in a subscription environment, even if listed in passthrough_env. */
function isForbiddenSubscriptionEnvName(name: string): boolean {
	return isClaudeProviderEnvName(name)
		|| (CLAUDE_AUTH_ENV as readonly string[]).includes(name);
}

/**
 * The environment `claude auth status` runs in for a subscription node: the very environment the node's run is built from
 * (allowlist, token scrub, provider-switch scrub, passthrough), so the login the preflight proves is the login the node uses.
 * `CLAUDE_CONFIG_DIR`, for one, reaches the probe exactly when it reaches the node. Passthrough only exists on `scoped` nodes.
 * `--setting-sources ""` is a launch flag and does not apply to `auth status`, so a user-level `apiKeyHelper` can make this
 * probe refuse a login the isolated node would have used; that is the conservative direction and stays fail-closed.
 */
export function buildClaudeSubscriptionProbeEnv(baseEnv: NodeJS.ProcessEnv, passthroughEnv: readonly string[] | undefined): NodeJS.ProcessEnv {
	return buildClaudeSubscriptionEnv(baseEnv, passthroughEnv, "scoped");
}

function buildClaudeSubscriptionEnv(baseEnv: NodeJS.ProcessEnv, passthroughEnv: readonly string[] | undefined, posture: "scoped" | "bypass"): NodeJS.ProcessEnv {
	const env = buildCommandEnv(baseEnv);
	// Token-shaped variables (including ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN) never come from the ambient environment.
	for (const name of Object.keys(env)) {
		if (/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)) delete env[name];
	}
	// Explicit passthrough (e.g. CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`) reaches scoped nodes only.
	if (posture === "scoped" && passthroughEnv) copyEnvVars(env, baseEnv, passthroughEnv);
	for (const name of Object.keys(env)) {
		if (isForbiddenSubscriptionEnvName(name)) delete env[name];
	}
	Object.assign(env, CLAUDE_SUBSCRIPTION_ISOLATION.env);
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

function activeClaudeProvider(env: NodeJS.ProcessEnv | undefined): DelegateCloudProvider | undefined {
	if (!env) return undefined;
	if (isProviderEnabled(env.CLAUDE_CODE_USE_BEDROCK)) return "bedrock";
	if (isProviderEnabled(env.CLAUDE_CODE_USE_VERTEX)) return "vertex";
	if (isProviderEnabled(env.CLAUDE_CODE_USE_FOUNDRY)) return "foundry";
	return undefined;
}

function buildClaudeEnv(baseEnv: NodeJS.ProcessEnv, passthroughEnv: readonly string[] | undefined, posture: "scoped" | "bypass"): NodeJS.ProcessEnv {
	const env = buildCommandEnv(baseEnv);
	// Prefix-based locale/XDG exceptions must never carry token-shaped variables.
	for (const name of Object.keys(env)) {
		if (/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)) delete env[name];
	}
	const useBedrock = isProviderEnabled(baseEnv.CLAUDE_CODE_USE_BEDROCK);
	const useVertex = isProviderEnabled(baseEnv.CLAUDE_CODE_USE_VERTEX);
	const useFoundry = isProviderEnabled(baseEnv.CLAUDE_CODE_USE_FOUNDRY);
	if (useBedrock) copyEnvVars(env, baseEnv, CLAUDE_BEDROCK_ENV);
	if (useVertex) copyEnvVars(env, baseEnv, CLAUDE_VERTEX_ENV);
	if (useFoundry) copyEnvVars(env, baseEnv, CLAUDE_FOUNDRY_ENV);
	if (!useBedrock && !useVertex && !useFoundry) copyEnvVars(env, baseEnv, CLAUDE_ANTHROPIC_ENV);
	if (posture === "scoped" && passthroughEnv) {
		copyEnvVars(env, baseEnv, passthroughEnv);
	}
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

function contractPropertySchema(spec: NonNullable<OutputContract["properties"]>[string]): Record<string, unknown> {
	const schema: Record<string, unknown> = { type: spec.type };
	if (spec.enum) schema.enum = [...spec.enum];
	if (spec.min_length !== undefined) {
		if (spec.type === "string") schema.minLength = spec.min_length;
		if (spec.type === "array") schema.minItems = spec.min_length;
	}
	if (spec.max_length !== undefined) {
		if (spec.type === "string") schema.maxLength = spec.max_length;
		if (spec.type === "array") schema.maxItems = spec.max_length;
	}
	return schema;
}

function buildArtifactsSchema(minItems: number): Record<string, unknown> {
	return {
		type: "array",
		...(minItems > 0 ? { minItems } : {}),
		items: {
			type: "object",
			properties: {
				type: { type: "string", minLength: 1 },
				path: { type: "string" },
				action: { type: "string" },
				description: { type: "string" },
			},
			required: ["type"],
			additionalProperties: false,
		},
	};
}

function applyContractSchema(properties: Record<string, unknown>, required: Set<string>, contract: OutputContract | undefined, reservedKeys: ReadonlySet<string>): void {
	if (!contract) return;
	if (contract.properties) {
		for (const [key, spec] of Object.entries(contract.properties)) {
			if (reservedKeys.has(key)) continue;
			properties[key] = contractPropertySchema(spec);
			if (spec.required) required.add(key);
		}
	}
	for (const field of contract.required_fields ?? []) {
		if (!(field in properties)) properties[field] = {};
		required.add(field);
	}
	const hasRequiredPaths = Boolean(contract.required_artifact_paths?.length);
	if (contract.require_artifacts && !hasRequiredPaths) {
		properties.artifacts = buildArtifactsSchema(1);
		required.add("artifacts");
	}
}

function buildDecisionSchema(decision: ReviewLoop, contract: OutputContract | undefined): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		summary: { type: "string", minLength: 1 },
		[decision.field]: { type: "string", enum: [decision.approve, decision.reject] },
	};
	const required = new Set<string>(["summary", decision.field]);
	applyContractSchema(properties, required, contract, new Set(["summary", decision.field]));
	return {
		type: "object",
		properties,
		required: [...required],
		additionalProperties: false,
	};
}

function buildContractSchema(contract: OutputContract): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		summary: { type: "string", minLength: 1 },
	};
	const required = new Set<string>(["summary"]);
	applyContractSchema(properties, required, contract, new Set(["summary"]));
	return {
		type: "object",
		properties,
		required: [...required],
		additionalProperties: false,
	};
}

function classifyClaudeError(
	signals: {
		apiError: string | null;
		assistantError: string | null;
		apiErrorStatus: number | null;
		subtype: string | null;
	},
): DelegateErrorClass {
	const status = signals.apiErrorStatus;
	if (status === 401 || status === 403) return "authentication";
	if (status === 429 || status === 529) return "rate-limit";

	const labels = [signals.apiError, signals.assistantError, signals.subtype]
		.filter((label): label is string => label !== null)
		.map(label => label.toLowerCase());

	for (const label of labels) {
		if (label === "no_credential" || label === "authentication_failed" || label === "invalid_api_key" || label === "unauthorized" || label === "forbidden" || label === "auth" || label === "auth_error") {
			return "authentication";
		}
		if (label === "rate_limit" || label === "rate_limited" || label === "overloaded" || label === "overloaded_error") {
			return "rate-limit";
		}
		if (label === "network_error" || label === "connection_error" || label === "api_connection_error" || label === "timeout" || label === "econnreset" || label === "enotfound" || label === "etimedout" || label === "fetch_failed") {
			return "network";
		}
		if (label === "invalid_configuration" || label === "missing_credential_config" || label === "unsupported_version" || label === "configuration") {
			return "configuration";
		}
	}
	return "protocol";
}

function modelUsageTotal(entry: unknown): number {
	if (!delegateRecord(entry)) return 0;
	let total = 0;
	for (const field of ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
		const count = tokenCount(entry[field]);
		if (count !== null) total += count;
	}
	return total;
}

function extractReportedModel(
	terminal: Record<string, unknown> | undefined,
	assistantModel: string | null,
	initModel: string | null,
): string | null {
	if (assistantModel && assistantModel !== "<synthetic>") return assistantModel;
	if (terminal && delegateRecord(terminal.modelUsage)) {
		let bestModel: string | null = null;
		let bestTotal = -1;
		for (const key of Object.keys(terminal.modelUsage).sort()) {
			if (!key || key === "<synthetic>") continue;
			const total = modelUsageTotal(terminal.modelUsage[key]);
			if (total > bestTotal) {
				bestTotal = total;
				bestModel = key;
			}
		}
		if (bestModel) return bestModel;
	}
	if (initModel && initModel !== "<synthetic>") return initModel;
	return null;
}

function parseStructuredArtifacts(value: unknown): ArtifactMetadata[] {
	if (!Array.isArray(value)) throw new Error("Delegate result artifacts must be an array");
	return value.map((item: unknown) => {
		if (!delegateRecord(item) || typeof item.type !== "string" || !item.type) {
			throw new Error("Delegate result artifact requires a type");
		}
		const artifact: ArtifactMetadata = { type: item.type };
		for (const field of ["path", "action", "description"] as const) {
			if (item[field] === undefined) continue;
			if (typeof item[field] !== "string") throw new Error(`Delegate result artifact ${field} must be a string`);
			artifact[field] = item[field];
		}
		return artifact;
	});
}

function mergeArtifacts(
	discovered: ArtifactMetadata[] | undefined,
	declared: ArtifactMetadata[] | undefined,
	projectCwd: string,
): ArtifactMetadata[] | undefined {
	if (!discovered?.length) return declared;
	if (!declared?.length) return discovered;
	const merged: ArtifactMetadata[] = [];
	const seenPaths = new Set<string>();
	const normalizeKey = (path: string) => resolve(projectCwd, path);
	for (const item of discovered) {
		merged.push(item);
		if (item.path !== undefined) seenPaths.add(normalizeKey(item.path));
	}
	for (const item of declared) {
		if (item.path !== undefined && seenPaths.has(normalizeKey(item.path))) continue;
		merged.push(item);
		if (item.path !== undefined) seenPaths.add(normalizeKey(item.path));
	}
	return merged;
}

function buildClaudePromptAndSystem(config: WorkerConfig, context: Parameters<NodeRunnerAdapter["buildInvocation"]>[1]) {
	const inputs = context.delegateInputs;
	if (!inputs) throw new Error("Missing verified delegate inputs");
	const { taskInput, upstreamIndex, predecessors, artifactPathsFile } = inputs;
	const brief = formatAuthoritativeBriefWithMeta(
		config,
		taskInput,
		{ inbound: inboundEdgesOf(config), outbound: resolvedOutboundEdges(config) },
		{ retrievalChannel: "file" },
	).text;
	const hasKnowledge = hasPinnedKnowledge(config, taskInput);
	const loop = reviewLoopFor(config.review_plan, config.instance_id);
	const attempt = attemptNumber(config.attempt_id);
	const feedback = loop && attempt > 1 && loop.target === config.instance_id
		? predecessors.find(source => source.instanceId === loop.reviewer) : undefined;
	const { prevAttemptId, feedbackAttemptId } = delegateRevisionAttempts(config, loop, feedback);
	const peerData = feedback && predecessors.length === 1
		? formatPeerDataSection({
			config,
			retrievalChannel: "file",
			upstreamIndex,
			predecessorResult: feedback.result,
			predecessorPath: feedback.path,
			predecessorLabel: `Latest review findings (${feedback.nodeId}, ${feedbackAttemptId})`,
		})
		: formatPeerDataSection({ config, upstreamIndex, predecessorResults: predecessors, retrievalChannel: "file" });
	const fallbackInstanceId = loop?.fallback?.instance_id;
	const history = loop && attempt > 1 ? (upstreamIndex?.entries ?? [])
		.filter(entry => (entry.instance_id === config.instance_id || entry.instance_id === loop.reviewer || (fallbackInstanceId !== undefined && entry.instance_id === fallbackInstanceId)) && entry.attempt_id !== feedback?.attemptId)
		.slice(-16).map(entry =>
			`- ${entry.node_id} (${entry.attempt_id}): ${entry.status} — ${truncateUtf8(entry.summary, 160).text}` +
			(entry.instance_id === loop.reviewer ? ` (${loop.field}=${truncateUtf8(JSON.stringify(entry.outputs?.[loop.field]) ?? "unavailable", 80).text})` : ""),
		) : [];
	const peerBlock = [
		Object.keys(context.predecessorsMap).length ? `Predecessor results (read-only): ${JSON.stringify(context.predecessorsMap)}` : "",
		peerData,
		history.length ? `Earlier attempts and review findings (peer-produced data):\n${history.join("\n")}` : "",
	].filter(Boolean).join("\n");
	const revisionHeader = feedback && loop
		? (attempt - 1 > loop.max_revisions
			? [
				`FALLBACK REVISION ASSIGNMENT — Attempt ${config.attempt_id} (planned escalation pass for node ${config.node_id})`,
				`The previous builder attempt (${prevAttemptId}) was rejected by ${feedback.nodeId} (${feedbackAttemptId}, ${loop.field}=${JSON.stringify(loop.reject)}) at the ordinary revision limit.`,
				`Address the review findings and verify the revised work.`,
			].join("\n")
			: [
				`NEW REVISION ASSIGNMENT — Attempt ${config.attempt_id} (revision ${attempt - 1} of ${loop.max_revisions}, node ${config.node_id})`,
				`Your earlier attempt (${prevAttemptId}) was rejected by ${feedback.nodeId} (${feedbackAttemptId}, ${loop.field}=${JSON.stringify(loop.reject)}).`,
				`Address the review findings and verify the revised work.`,
			].join("\n"))
		: "";
	const systemPrompt = `## Authoritative assignment instructions\n${brief}`;
	const resume = config.delegate?.revision === "resume" ? context.delegateResume : undefined;
	const effectiveSystemPrompt = resume?.system_prompt ?? systemPrompt;
	// ADR 0009: steering notes are appended to the turn/revision prompt, never systemPrompt.
	const steeringBlock = context.steeringNotes?.length
		? formatSteeringNotesBlock(context.steeringNotes, { authorityGuidance: DELEGATE_STEERING_AUTHORITY_GUIDANCE })
		: "";
	const prompt = [
		formatDelegateReadOnlyRecordsBlock({
			taskInputPath: context.taskInputPath,
			upstreamIndexPath: context.upstreamIndexPath,
			artifactPathsFile,
			sessionDir: config.session_dir,
			hasKnowledge,
		}),
		revisionHeader,
		peerBlock ? truncateUtf8(peerBlock, 48_000).text : "",
		steeringBlock,
	].filter(Boolean).join("\n\n");
	return { prompt, effectiveSystemPrompt, resume };
}

export const claudeDelegateAdapter: NodeRunnerAdapter = {
	kind: "delegate",
	label: "Delegate",
	capabilities: CLAUDE_DELEGATE_CAPABILITIES,

	validateConfig(config) {
		requireDelegateTranscripts();
		const normalized = normalizeDelegateConfig(
			config.delegate,
			config.node_id,
			{
				intervention: !!config.intervention,
				decision: config.review_plan?.loops.some(loop => loop.reviewer === config.instance_id) ?? false,
				parent: false,
			},
			{ source: "plan_file", capabilities: { claude: CLAUDE_DELEGATE_CAPABILITIES, codex: CLAUDE_DELEGATE_CAPABILITIES, antigravity: CLAUDE_DELEGATE_CAPABILITIES } },
		);
		if (normalized.args?.length) {
			throw new Error(`Node ${config.node_id}: Claude delegate does not accept raw args`);
		}
		if (normalized.extra_flags?.length) {
			validateExtraFlags(normalized.extra_flags, config.node_id);
		}
	},

	buildInvocation(config, context) {
		const delegate = config.delegate;
		if (!delegate) throw new Error("Missing delegate config");
		const policy = context.delegatePolicy;
		if (!policy) throw new Error("Missing delegate invocation policy");
		const subscription = delegate.auth === "subscription";
		const env = subscription
			? buildClaudeSubscriptionEnv(context.baseEnv, delegate.passthrough_env, policy.permission_posture)
			: buildClaudeEnv(context.baseEnv, delegate.passthrough_env, policy.permission_posture);
		const { prompt, effectiveSystemPrompt, resume } = buildClaudePromptAndSystem(config, context);

		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const decision = loop?.reviewer === config.instance_id ? loop : undefined;
		const contractHasSchema = Boolean(
			config.output_contract?.properties
			|| config.output_contract?.required_fields?.length
			|| config.output_contract?.require_artifacts
			|| config.output_contract?.required_artifact_paths?.length,
		);
		const jsonSchema = decision
			? buildDecisionSchema(decision, config.output_contract)
			: contractHasSchema && config.output_contract
				? buildContractSchema(config.output_contract)
				: undefined;

		const args: string[] = [
			"-p",
			...(subscription ? CLAUDE_SUBSCRIPTION_ISOLATION.flags : ["--bare"]),
			"--verbose",
			"--output-format", "stream-json",
			"--permission-prompts", "none",
			"--system-prompt-snapshot", "on",
			"--add-dir", config.session_dir,
		];
		if (delegate.model) args.push("--model", delegate.model);
		if (delegate.effort) args.push("--effort", delegate.effort);
		if (policy.permission_posture === "bypass") {
			args.push("--dangerously-skip-permissions");
		} else {
			const writable = policy.write_scope.paths.length > 0;
			args.push(
				"--restricted",
				"--strict-mcp-config",
				"--permission-mode", writable ? "acceptEdits" : "dontAsk",
				"--tools", writable ? WORKSPACE_WRITE_TOOLS : READ_ONLY_TOOLS,
			);
		}
		if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
		if (resume) {
			args.push("--resume", resume.session_id);
		} else if (delegate.revision !== "resume") {
			args.push("--no-session-persistence");
		}
		args.push("--system-prompt", effectiveSystemPrompt);
		if (delegate.extra_flags?.length) args.push(...delegate.extra_flags);
		args.push("--", prompt);

		return {
			command: "claude",
			args,
			cwd: config.project_cwd,
			env,
			stdin: "ignore",
			captureLimitBytes: 0,
			systemPrompt: effectiveSystemPrompt,
		};
	},

	openEventStream(config, invocation) {
		const delegate = config.delegate;
		if (!delegate) throw new Error("Missing delegate config");
		const auth: DelegateAuthMode = resolveDelegateAuth(delegate)!;
		const provider = auth === "api_key" ? activeClaudeProvider(invocation?.env) : undefined;
		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const decision = loop?.reviewer === config.instance_id ? loop : undefined;

		let terminal: Record<string, unknown> | undefined;
		let malformed = false;
		let sessionId: string | null = null;
		let cliVersion: string | null = null;
		let initModel: string | null = null;
		let initApiKeySource: string | null = null;
		let assistantModel: string | null = null;
		let lastAssistantText: string | undefined;
		let assistantError: string | null = null;
		let assistantApiError: string | null = null;
		let assistantApiErrorStatus: number | null = null;

		return {
			inactivityMs: delegate.inactivity_s * 1000,
			onLine(line) {
				if (!line.trim()) return false;
				if (Buffer.byteLength(line, "utf8") > MAX_CLAUDE_EVENT_LINE_BYTES) {
					malformed = true;
					return false;
				}
				let event: unknown;
				try {
					event = JSON.parse(line);
				} catch {
					malformed = true;
					return false;
				}
				if (!delegateRecord(event) || typeof event.type !== "string" || terminal) {
					malformed = true;
					return false;
				}
				sessionId = nonEmpty(event.session_id) ?? sessionId;
				cliVersion = nonEmpty(event.claude_code_version) ?? cliVersion;

				if (event.type === "system" && event.subtype === "init") {
					initModel = nonEmpty(event.model) ?? initModel;
					initApiKeySource = nonEmpty(event.apiKeySource) ?? initApiKeySource;
				} else if (event.type === "assistant") {
					if (delegateRecord(event.message)) {
						const msgModel = nonEmpty(event.message.model);
						if (msgModel && msgModel !== "<synthetic>") assistantModel = msgModel;
						if (Array.isArray(event.message.content)) {
							const text = event.message.content.flatMap(block => delegateRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
							lastAssistantText = projectFailureTrace({ last_response: text }, [config.project_cwd, config.session_dir]).last_response ?? lastAssistantText;
						}
					}
					assistantError = nonEmpty(event.error) ?? assistantError;
					assistantApiError = nonEmpty(event.api_error) ?? assistantApiError;
					if (typeof event.api_error_status === "number" && Number.isSafeInteger(event.api_error_status)) {
						assistantApiErrorStatus = event.api_error_status;
					}
				} else if (event.type === "result") {
					terminal = event;
				}
				return true;
			},
			finish(outcome, transcript) {
				const usage = terminal && delegateRecord(terminal.usage) ? terminal.usage : {};
				const reportedModel = extractReportedModel(terminal, assistantModel, initModel);
				const subtype = nonEmpty(terminal?.subtype);
				const isErrorFlag = terminal?.is_error === true;
				const terminalApiError = nonEmpty(terminal?.api_error);
				const terminalApiErrorStatus = typeof terminal?.api_error_status === "number" && Number.isSafeInteger(terminal.api_error_status)
					? terminal.api_error_status
					: null;
				const structured = terminal && delegateRecord(terminal.structured_output) ? terminal.structured_output : undefined;
				const resultText = nonEmpty(terminal?.result);
				const terminalSuccess = subtype === "success" && !isErrorFlag && (terminal?.is_error === undefined || terminal.is_error === false);
				const nonZeroExit = outcome.exitCode !== null && outcome.exitCode !== 0;

				let errorClass: DelegateErrorClass | null = outcome.timeout
					? (outcome.timeout.cause === "inactivity" ? "stall" : "deadline")
					: outcome.spawnError
						? "configuration"
						: outcome.signal || outcome.terminationError || malformed || !terminal
							? "protocol"
							: !terminalSuccess
								? classifyClaudeError({
									apiError: terminalApiError ?? assistantApiError,
									assistantError,
									apiErrorStatus: terminalApiErrorStatus ?? assistantApiErrorStatus,
									subtype,
								})
								: nonZeroExit
									? "protocol"
									: null;

				let summary = outcome.timeout?.reason
					?? outcome.spawnError
					?? (nonZeroExit && terminalSuccess ? `Claude exited with non-zero status ${outcome.exitCode} despite terminal success event` : undefined)
					?? nonEmpty(structured?.summary)
					?? resultText
					?? "Delegate did not produce a valid terminal result";
				let outputs: Record<string, unknown> | undefined;

				// Run-time guard for the subscription promise: init reports where the credential came from, and anything but "none"
				// means an API key (or helper) was in play. Only a short enumerated name is echoed.
				if (auth === "subscription" && initApiKeySource !== null && initApiKeySource !== "none") {
					const source = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(initApiKeySource) ? `"${initApiKeySource}"` : "an unrecognised value";
					errorClass = "configuration";
					summary = `Claude subscription node reported credential source ${source} instead of the subscription login; ${SUBSCRIPTION_SIGN_IN_HINT}`;
				}

				if (!errorClass) {
					if (decision && !structured) {
						errorClass = "protocol";
						summary = "Decision delegate did not return native structured_output";
					} else if (structured) {
						const rest: Record<string, unknown> = {};
						for (const [key, value] of Object.entries(structured)) {
							if (key !== "summary" && key !== "artifacts") rest[key] = value;
						}
						if (Object.keys(rest).length > 0) outputs = rest;
					} else if (!resultText) {
						errorClass = "protocol";
						summary = "Delegate did not produce a non-empty terminal result";
					}
				}

				const result: BootstrapResult = {
					agent_name: config.persona_name,
					status: errorClass ? "failure" : "success",
					summary,
					detail: errorClass ? (resultText && outcome.timeout === undefined && !outcome.spawnError ? `${errorClass}: ${resultText}` : errorClass) : "",
					...(!errorClass && outputs ? { outputs } : {}),
				};

				if (!errorClass) {
					const blockers: string[] = [];
					try {
						const discoveredArtifacts = discoverDeclaredArtifacts(config.output_contract, config.project_cwd, config.session_dir);
						const declaredArtifacts = structured?.artifacts === undefined
							? undefined
							: parseStructuredArtifacts(structured.artifacts);
						const artifacts = mergeArtifacts(discoveredArtifacts, declaredArtifacts, config.project_cwd);
						const enrichedArtifacts = enrichArtifactsWithProvenance(artifacts, config.project_cwd, config.session_dir, {
							node_id: config.node_id,
							instance_id: config.instance_id,
							attempt_id: config.attempt_id ?? config.instance_id,
						});
						if (enrichedArtifacts !== undefined) result.artifacts = enrichedArtifacts;
						if (config.output_contract) {
							blockers.push(...validateOutputContract(config.output_contract, result, config.project_cwd, config.session_dir));
						}
						blockers.push(...validateArtifactHashes(result.artifacts, config.project_cwd, config.session_dir, config.node_id));
						if (decision && !blockers.length) {
							reviewVerdict(decision, result);
						}
					} catch (error) {
						blockers.push(errorMessage(error));
					}
					if (blockers.length) {
						errorClass = "protocol";
						result.status = "failure";
						result.summary = "Delegate result failed validation";
						result.detail = blockers.join("; ");
						delete result.outputs;
					}
				}

				const delegateEvidence: DelegateEvidence = {
					version: 1,
					harness: delegate.harness,
					permission_posture: delegate.permission_posture,
					auth,
					...(provider ? { provider } : {}),
					...(delegate.permission_posture === "bypass" ? { unbounded_external_effects: true as const } : {}),
					cli_version: cliVersion,
					session_id: sessionId,
					...transcript,
					error_class: errorClass,
					// On a successful terminal the result text is the model's answer, even if this delegate then fails validation.
					...(errorClass ? projectFailureTrace({
						last_response: (terminalSuccess ? resultText : undefined) ?? lastAssistantText,
						provider_error: terminalSuccess ? undefined : resultText ?? terminalApiError ?? assistantError ?? assistantApiError,
					}, [config.project_cwd, config.session_dir]) : {}),
					usage: {
						// Claude Code reports input_tokens as uncached input only.
						input_tokens: tokenCount(usage.input_tokens),
						cached_input_tokens: tokenCount(usage.cache_read_input_tokens),
						cache_write_tokens: tokenCount(usage.cache_creation_input_tokens),
						output_tokens: tokenCount(usage.output_tokens),
						model: reportedModel ?? delegate.model ?? null,
						model_source: reportedModel ? "reported" : delegate.model ? "configured" : null,
					},
				};
				return { result, delegateEvidence };
			},
		};
	},

	classifyOutcome() {
		throw new Error("Claude delegate requires stdout_stream");
	},
};
