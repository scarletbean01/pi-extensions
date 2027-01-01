/** Pure Codex CLI headless harness adapter. Never spawns, signals, or reaps processes. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
import {
	assertNoSymlinkPath,
	assertSimpleIdentifier,
	errorMessage,
	inboundEdgesOf,
	type BootstrapResult,
	type WorkerConfig,
} from "./session-store.ts";
import { formatSteeringNotesBlock } from "./steering.ts";
import { CODEX_DELEGATE_CAPABILITIES, normalizeDelegateConfig } from "./delegate-config.ts";
import { delegateRecord, tokenCount, type DelegateErrorClass, type DelegateEvidence } from "./delegate-evidence.ts";
import { requireDelegateTranscripts } from "./delegate-transcript.ts";

export { CODEX_DELEGATE_CAPABILITIES };

/** Minimum Codex CLI version verified locally via --version / exec --help / exec resume --help (codex-cli 0.177.4). */
export const MIN_CODEX_VERSION: readonly [number, number, number] = [0, 177, 4];

/** Bounded single-event line length for incremental JSONL parsing (full transcript stays uncapped). */
const MAX_CODEX_EVENT_LINE_BYTES = 16 * 1024 * 1024;

/** Maximum bytes read from the Codex -o last-message file (matches bounded single-event line limit). */
const MAX_CODEX_LAST_MESSAGE_BYTES = MAX_CODEX_EVENT_LINE_BYTES;

/** Provider-specific authentication variables for Codex CLI (`codex exec` 0.177.4 accepts CODEX_API_KEY; OPENAI_API_KEY alone fails "Not logged in"). */
export const CODEX_AUTH_ENV = [
	"CODEX_API_KEY",
] as const;

const DELEGATE_STEERING_AUTHORITY_GUIDANCE =
	"If a steering note conflicts irreconcilably with your assignment, write scope, or risk-lane rules, report the conflict in your final result and fail if you cannot proceed safely.";

/**
 * Conservative allowlist of benign extra_flags with exact arity (0 = boolean flag, 1 = takes one separate value).
 * Every flag here is accepted by both `codex exec` and `codex exec resume` (0.177.4), is not already emitted by
 * the adapter, and cannot move execution remote, change session identity, widen permissions/tools/sandbox/directories,
 * or enable uncontrolled MCP.
 */
const ALLOWED_EXTRA_FLAGS = new Map<string, 0 | 1>([
	["--strict-config", 0],
]);

/** Validate Codex plan-only `extra_flags` strictly against the allowlist with exact arity and no duplicates. */
export function validateCodexExtraFlags(extraFlags: readonly string[], nodeId: string): void {
	const seen = new Set<string>();
	for (let i = 0; i < extraFlags.length; i++) {
		const flag = extraFlags[i];
		if (flag === "--") {
			throw new Error(`Node ${nodeId}: Codex delegate cannot pass option terminator "--" in extra_flags`);
		}
		if (flag.includes("=")) {
			throw new Error(`Node ${nodeId}: Codex delegate extra_flags must use separate arguments instead of "${flag}"`);
		}
		const arity = ALLOWED_EXTRA_FLAGS.get(flag);
		if (arity === undefined) {
			throw new Error(`Node ${nodeId}: Codex delegate cannot pass disallowed extra_flag "${flag}"`);
		}
		if (seen.has(flag)) {
			throw new Error(`Node ${nodeId}: Codex delegate cannot pass duplicate extra_flag "${flag}"`);
		}
		seen.add(flag);
		if (arity === 1) {
			if (i + 1 >= extraFlags.length) {
				throw new Error(`Node ${nodeId}: Codex delegate extra_flag "${flag}" requires a value`);
			}
			const value = extraFlags[i + 1];
			if (!value || value === "--" || value.startsWith("-")) {
				throw new Error(`Node ${nodeId}: Codex delegate extra_flag "${flag}" requires a valid value`);
			}
			i += 1;
		}
	}
}

export interface CodexPreflightInput {
	env: NodeJS.ProcessEnv;
	binaryPath: string | undefined;
	versionOutput: string | undefined;
	storedAuthAvailable?: boolean;
}

export type CodexPreflightResult =
	| { ok: true; binaryPath: string; version: string }
	| { ok: false; errorClass: "configuration"; reason: string };

const nonEmpty = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
const envSet = (env: NodeJS.ProcessEnv, name: string): boolean => typeof env[name] === "string" && env[name]!.trim().length > 0;

function parseCodexVersion(output: string | undefined): { raw: string; tuple: [number, number, number] } | null {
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

function hasCodexCredentials(input: CodexPreflightInput): boolean {
	return envSet(input.env, "CODEX_API_KEY") || input.storedAuthAvailable === true;
}

/** Pure preflight check verifying executable presence, verified version floor, and credential availability. */
export function checkCodexPreflight(input: CodexPreflightInput): CodexPreflightResult {
	if (!input.binaryPath) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Codex CLI executable \"codex\" not found on PATH",
		};
	}
	const parsed = parseCodexVersion(input.versionOutput);
	if (!parsed) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Codex CLI version could not be parsed from "${(input.versionOutput ?? "").trim().slice(0, 80)}"`,
		};
	}
	if (!versionAtLeast(parsed.tuple, MIN_CODEX_VERSION)) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Unsupported Codex CLI version ${parsed.raw}; requires >= ${MIN_CODEX_VERSION.join(".")}`,
		};
	}
	if (!hasCodexCredentials(input)) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Codex CLI credentials unavailable (set CODEX_API_KEY or sign in with codex login)",
		};
	}
	return { ok: true, binaryPath: input.binaryPath, version: parsed.raw };
}

function copyEnvVars(target: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv, names: readonly string[]): void {
	for (const name of names) {
		if (source[name] !== undefined) target[name] = source[name];
	}
}

function buildCodexEnv(
	baseEnv: NodeJS.ProcessEnv,
	passthroughEnv: readonly string[] | undefined,
	posture: "scoped" | "bypass",
): NodeJS.ProcessEnv {
	const env = buildCommandEnv(baseEnv);
	// Prefix-based locale/XDG exceptions must never carry token-shaped variables.
	for (const name of Object.keys(env)) {
		if (/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)) delete env[name];
	}
	copyEnvVars(env, baseEnv, CODEX_AUTH_ENV);
	if (envSet(baseEnv, "CODEX_HOME")) env.CODEX_HOME = baseEnv.CODEX_HOME;
	if (posture === "scoped" && passthroughEnv) {
		copyEnvVars(env, baseEnv, passthroughEnv);
	}
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

function isContractPropertyRequired(
	contract: OutputContract | undefined,
	key: string,
	spec: NonNullable<OutputContract["properties"]>[string],
): boolean {
	return Boolean(spec.required || contract?.required_fields?.includes(key));
}

function contractPropertySchema(
	spec: NonNullable<OutputContract["properties"]>[string],
	isRequired: boolean,
): Record<string, unknown> {
	// OpenAI strict JSON schema requires every object property in `required`, so optional fields are represented as nullable.
	// Length/item-count keywords (minLength, maxLength, minItems, maxItems) are omitted because OpenAI strict structured
	// outputs do not support them; validateOutputContract enforces them authoritatively after completion.
	const schema: Record<string, unknown> = {
		type: isRequired ? spec.type : [spec.type, "null"],
	};
	if (spec.enum) {
		schema.enum = isRequired ? [...spec.enum] : [...spec.enum, null];
	}
	if (spec.description) {
		schema.description = spec.description;
	}
	return schema;
}

function buildArtifactsSchema(): Record<string, unknown> {
	return {
		type: "array",
		items: {
			type: "object",
			properties: {
				type: { type: "string" },
				path: { type: ["string", "null"] },
				action: { type: ["string", "null"] },
				description: { type: ["string", "null"] },
			},
			required: ["type", "path", "action", "description"],
			additionalProperties: false,
		},
	};
}

function validateCodexOutputContract(
	contract: OutputContract | undefined,
	nodeId: string,
	reservedKeys: ReadonlySet<string>,
): void {
	if (!contract) return;
	if (contract.properties) {
		for (const [key, spec] of Object.entries(contract.properties)) {
			if (reservedKeys.has(key)) continue;
			if (spec.type === "array") {
				throw new Error(
					`Node ${nodeId}: Codex delegate [verification_evidence]: output_contract.properties.${key} with type "array" is not supported for strict JSON schema output (OutputFieldSpec has no item schema)`,
				);
			}
			if (spec.type === "object") {
				throw new Error(
					`Node ${nodeId}: Codex delegate [verification_evidence]: output_contract.properties.${key} with type "object" is not supported for strict JSON schema output (OutputFieldSpec has no nested object schema)`,
				);
			}
		}
	}
	if (!contract.required_fields?.length) return;
	for (const field of contract.required_fields) {
		if (reservedKeys.has(field)) continue;
		if (!contract.properties || !Object.hasOwn(contract.properties, field)) {
			throw new Error(
				`Node ${nodeId}: Codex delegate [verification_evidence]: output_contract.required_fields entry "${field}" must have a typed entry in output_contract.properties for strict JSON schema output`,
			);
		}
	}
}

function applyContractSchema(
	properties: Record<string, unknown>,
	required: Set<string>,
	contract: OutputContract | undefined,
	reservedKeys: ReadonlySet<string>,
	nodeId: string,
): void {
	if (!contract) return;
	validateCodexOutputContract(contract, nodeId, reservedKeys);
	if (contract.properties) {
		for (const [key, spec] of Object.entries(contract.properties)) {
			if (reservedKeys.has(key)) continue;
			properties[key] = contractPropertySchema(spec, isContractPropertyRequired(contract, key, spec));
			// OpenAI strict mode requires every property to appear in `required`.
			required.add(key);
		}
	}
	const hasRequiredPaths = Boolean(contract.required_artifact_paths?.length);
	if (contract.require_artifacts && !hasRequiredPaths) {
		properties.artifacts = buildArtifactsSchema();
		required.add("artifacts");
	}
}

function buildDecisionSchema(decision: ReviewLoop, contract: OutputContract | undefined, nodeId: string): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		summary: { type: "string" },
		[decision.field]: { type: "string", enum: [decision.approve, decision.reject] },
	};
	const required = new Set<string>(["summary", decision.field]);
	applyContractSchema(properties, required, contract, new Set(["summary", decision.field]), nodeId);
	return {
		type: "object",
		properties,
		required: [...required],
		additionalProperties: false,
	};
}

function buildContractSchema(contract: OutputContract, nodeId: string): Record<string, unknown> {
	const properties: Record<string, unknown> = {
		summary: { type: "string" },
	};
	const required = new Set<string>(["summary"]);
	applyContractSchema(properties, required, contract, new Set(["summary"]), nodeId);
	return {
		type: "object",
		properties,
		required: [...required],
		additionalProperties: false,
	};
}

function contractHasStructuredSchema(contract: OutputContract | undefined): boolean {
	return Boolean(
		contract?.properties
		|| contract?.required_fields?.length
		|| contract?.require_artifacts
		|| contract?.required_artifact_paths?.length,
	);
}

function codexSchemaPath(sessionDir: string, key: string): string {
	assertSimpleIdentifier(key, "codex attempt key");
	return join(sessionDir, `${key}.codex-schema.json`);
}

function codexLastMessagePath(sessionDir: string, key: string): string {
	assertSimpleIdentifier(key, "codex attempt key");
	return join(sessionDir, `${key}.codex-last-message.txt`);
}

function readLastMessageFile(sessionDir: string, key: string): string | null {
	const path = codexLastMessagePath(sessionDir, key);
	if (!existsSync(path)) return null;
	try {
		assertNoSymlinkPath(path);
		const content = readFileSync(path);
		if (content.byteLength === 0 || content.byteLength > MAX_CODEX_LAST_MESSAGE_BYTES) return null;
		const text = content.toString("utf8").trim();
		return text.length > 0 ? text : null;
	} catch {
		return null;
	}
}

function classifyCodexError(signals: {
	code: string | null;
	message: string | null;
	status: number | null;
}): DelegateErrorClass {
	if (signals.status === 401 || signals.status === 403) return "authentication";
	if (signals.status === 429 || signals.status === 529) return "rate-limit";

	const code = (signals.code ?? "").toLowerCase();
	const msg = (signals.message ?? "").toLowerCase();
	const combined = `${code} ${msg}`;

	if (
		code === "invalid_api_key"
		|| code === "unauthorized"
		|| code === "forbidden"
		|| code === "authentication_failed"
		|| code === "missing_bearer"
		|| code === "no_credential"
		|| code === "auth_error"
		|| code === "auth"
		|| /\b(401|403|unauthorized|invalid[_ ]api[_ ]key|authentication[_ ]failed|not logged in|no[_ ]credential|missing bearer)\b/.test(combined)
	) {
		return "authentication";
	}
	if (
		code === "rate_limit"
		|| code === "rate_limited"
		|| code === "rate_limit_exceeded"
		|| code === "insufficient_quota"
		|| code === "quota_exceeded"
		|| code === "overloaded"
		|| code === "overloaded_error"
		|| /\b(429|529|rate[_ ]limit|too many requests|quota exceeded|insufficient[_ ]quota|overloaded)\b/.test(combined)
	) {
		return "rate-limit";
	}
	if (
		code === "network_error"
		|| code === "connection_error"
		|| code === "econnreset"
		|| code === "enotfound"
		|| code === "etimedout"
		|| code === "fetch_failed"
		|| /\b(network[_ ]error|connection[_ ]error|connection refused|stream disconnected|econnreset|enotfound|etimedout|fetch failed)\b/.test(combined)
	) {
		return "network";
	}
	if (
		code === "invalid_configuration"
		|| code === "unsupported_version"
		|| code === "configuration"
	) {
		return "configuration";
	}
	return "protocol";
}

function parseStructuredArtifacts(value: unknown): ArtifactMetadata[] {
	if (!Array.isArray(value)) throw new Error("Delegate result artifacts must be an array");
	return value.map((item: unknown) => {
		if (!delegateRecord(item) || typeof item.type !== "string" || !item.type) {
			throw new Error("Delegate result artifact requires a type");
		}
		const artifact: ArtifactMetadata = { type: item.type };
		for (const field of ["path", "action", "description"] as const) {
			if (item[field] === undefined || item[field] === null) continue;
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
	const normalizeKey = (path: string) => resolve(projectCwd, path);
	const merged: ArtifactMetadata[] = [];
	const seenPaths = new Set<string>();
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

function buildCodexPromptAndSystem(config: WorkerConfig, context: Parameters<NodeRunnerAdapter["buildInvocation"]>[1]) {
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

export const codexDelegateAdapter: NodeRunnerAdapter = {
	kind: "delegate",
	label: "Delegate",
	capabilities: CODEX_DELEGATE_CAPABILITIES,

	validateConfig(config) {
		requireDelegateTranscripts();
		const decisionLoop = config.review_plan?.loops.find(loop => loop.reviewer === config.instance_id);
		const normalized = normalizeDelegateConfig(
			config.delegate,
			config.node_id,
			{
				intervention: !!config.intervention,
				decision: decisionLoop !== undefined,
				parent: false,
			},
			{ source: "plan_file", capabilities: { claude: CODEX_DELEGATE_CAPABILITIES, codex: CODEX_DELEGATE_CAPABILITIES, antigravity: CODEX_DELEGATE_CAPABILITIES } },
		);
		if (normalized.args?.length) {
			throw new Error(`Node ${config.node_id}: Codex delegate does not accept raw args`);
		}
		if (normalized.extra_flags?.length) {
			validateCodexExtraFlags(normalized.extra_flags, config.node_id);
		}
		const reservedKeys = new Set<string>(["summary"]);
		if (decisionLoop) reservedKeys.add(decisionLoop.field);
		validateCodexOutputContract(config.output_contract, config.node_id, reservedKeys);
	},

	buildInvocation(config, context) {
		const delegate = config.delegate;
		if (!delegate) throw new Error("Missing delegate config");
		const policy = context.delegatePolicy;
		if (!policy) throw new Error("Missing delegate invocation policy");
		const env = buildCodexEnv(context.baseEnv, delegate.passthrough_env, policy.permission_posture);
		const { prompt, effectiveSystemPrompt, resume } = buildCodexPromptAndSystem(config, context);

		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const decision = loop?.reviewer === config.instance_id ? loop : undefined;
		const jsonSchema = decision
			? buildDecisionSchema(decision, config.output_contract, config.node_id)
			: contractHasStructuredSchema(config.output_contract) && config.output_contract
				? buildContractSchema(config.output_contract, config.node_id)
				: undefined;

		let schemaPath: string | undefined;
		if (jsonSchema) {
			schemaPath = codexSchemaPath(config.session_dir, context.key);
			assertNoSymlinkPath(config.session_dir);
			writeFileSync(schemaPath, JSON.stringify(jsonSchema, null, 2), { encoding: "utf8", mode: 0o600 });
		}
		const lastMessagePath = codexLastMessagePath(config.session_dir, context.key);

		const writable = policy.write_scope.paths.length > 0;
		const sandboxMode = writable ? "workspace-write" : "read-only";

		const args: string[] = resume ? ["exec", "resume"] : ["exec"];
		args.push("--json");
		if (!resume) args.push("--color", "never");
		args.push("--skip-git-repo-check", "--ignore-user-config", "--ignore-rules");
		if (!resume) args.push("-C", config.project_cwd);
		args.push("-o", lastMessagePath);
		if (delegate.model) args.push("-m", delegate.model);
		if (delegate.effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(delegate.effort)}`);
		args.push("-c", `developer_instructions=${JSON.stringify(effectiveSystemPrompt)}`);
		if (schemaPath) args.push("--output-schema", schemaPath);
		if (!resume && delegate.revision !== "resume") args.push("--ephemeral");
		if (policy.permission_posture === "bypass") {
			args.push("--dangerously-bypass-approvals-and-sandbox");
		} else if (resume) {
			// `codex exec resume` (0.177.4) has no -s/--sandbox flag; express the mode via -c sandbox_mode.
			args.push("-c", `sandbox_mode=${JSON.stringify(sandboxMode)}`);
		} else {
			args.push("-s", sandboxMode);
		}
		if (delegate.extra_flags?.length) args.push(...delegate.extra_flags);
		if (resume) {
			args.push("--", resume.session_id, prompt);
		} else {
			args.push("--", prompt);
		}

		return {
			command: "codex",
			args,
			cwd: config.project_cwd,
			env,
			stdin: "ignore",
			captureLimitBytes: 0,
			systemPrompt: effectiveSystemPrompt,
		};
	},

	openEventStream(config) {
		const delegate = config.delegate;
		if (!delegate) throw new Error("Missing delegate config");
		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const decision = loop?.reviewer === config.instance_id ? loop : undefined;
		const requiresStructuredJson = Boolean(decision || contractHasStructuredSchema(config.output_contract));
		const attemptKeyValue = activeKey(config);

		let sawTurnCompleted = false;
		let sawTurnFailed = false;
		let sawErrorDiagnostic = false;
		let malformed = false;
		let sessionId: string | null = null;
		let cliVersion: string | null = null;
		let reportedModel: string | null = null;
		let lastAgentMessage: string | null = null;
		let errorMessageText: string | null = null;
		let errorCode: string | null = null;
		let errorStatus: number | null = null;

		let totalInputSum = 0;
		let totalCachedSum = 0;
		let totalUncachedSum = 0;
		let totalCacheWriteSum = 0;
		let totalOutputSum = 0;
		let hasInput = false;
		let hasCached = false;
		let hasCacheWrite = false;
		let hasOutput = false;
		let sawUncachedWithMissingCached = false;

		return {
			inactivityMs: delegate.inactivity_s * 1000,
			onLine(line) {
				if (!line.trim()) return false;
				if (Buffer.byteLength(line, "utf8") > MAX_CODEX_EVENT_LINE_BYTES) {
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
				if (!delegateRecord(event) || typeof event.type !== "string" || sawTurnFailed) {
					malformed = true;
					return false;
				}

				if (event.type === "thread.started") {
					sessionId = nonEmpty(event.thread_id) ?? sessionId;
					cliVersion = nonEmpty(event.cli_version) ?? nonEmpty(event.codex_version) ?? cliVersion;
					reportedModel = nonEmpty(event.model) ?? reportedModel;
				} else if (event.type === "turn.started") {
					reportedModel = nonEmpty(event.model) ?? reportedModel;
				} else if (event.type === "item.completed" && delegateRecord(event.item)) {
					if (event.item.type === "agent_message") {
						const text = nonEmpty(event.item.text);
						if (text !== null) lastAgentMessage = text;
					} else if (event.item.type === "error") {
						errorMessageText = nonEmpty(event.item.message) ?? errorMessageText;
						errorCode = nonEmpty(event.item.code) ?? errorCode;
					}
				} else if (event.type === "turn.completed") {
					sawTurnCompleted = true;
					reportedModel = nonEmpty(event.model) ?? reportedModel;
					if (delegateRecord(event.usage)) {
						const rawInput = tokenCount(event.usage.input_tokens);
						const rawCached = tokenCount(event.usage.cached_input_tokens);
						const rawCacheWrite = tokenCount(event.usage.cache_write_input_tokens);
						const rawOutput = tokenCount(event.usage.output_tokens);
						if (rawInput !== null) {
							hasInput = true;
							totalInputSum += rawInput;
							if (rawCached !== null) {
								// Codex reports input_tokens as total input INCLUDING cached_input_tokens.
								totalUncachedSum += Math.max(0, rawInput - rawCached);
							} else {
								sawUncachedWithMissingCached = true;
								totalUncachedSum += rawInput;
							}
						}
						if (rawCached !== null) {
							hasCached = true;
							totalCachedSum += rawCached;
						}
						if (rawCacheWrite !== null) {
							hasCacheWrite = true;
							totalCacheWriteSum += rawCacheWrite;
						}
						if (rawOutput !== null) {
							hasOutput = true;
							totalOutputSum += rawOutput;
						}
					}
				} else if (event.type === "turn.failed") {
					sawTurnFailed = true;
					if (delegateRecord(event.error)) {
						errorMessageText = nonEmpty(event.error.message) ?? errorMessageText;
						errorCode = nonEmpty(event.error.code) ?? errorCode;
						if (typeof event.error.status === "number" && Number.isSafeInteger(event.error.status)) {
							errorStatus = event.error.status;
						}
					} else {
						errorMessageText = nonEmpty(event.message) ?? errorMessageText;
					}
				} else if (event.type === "error") {
					// Top-level error events include transient internal retries (e.g. "Reconnecting... n/5");
					// retain the last diagnostic for classification only if the turn ends without turn.completed.
					sawErrorDiagnostic = true;
					errorMessageText = nonEmpty(event.message) ?? errorMessageText;
					errorCode = nonEmpty(event.code) ?? errorCode;
					if (typeof event.status === "number" && Number.isSafeInteger(event.status)) {
						errorStatus = event.status;
					}
				}
				return true;
			},

			finish(outcome, transcript) {
				const nonZeroExit = outcome.exitCode !== null && outcome.exitCode !== 0;
				const terminalSuccess = sawTurnCompleted && !sawTurnFailed;
				const terminalFailure = sawTurnFailed || !sawTurnCompleted;
				const hasErrorDiagnostic = sawTurnFailed || sawErrorDiagnostic || errorMessageText !== null || errorCode !== null || errorStatus !== null;

				let errorClass: DelegateErrorClass | null = outcome.timeout
					? (outcome.timeout.cause === "inactivity" ? "stall" : "deadline")
					: outcome.spawnError
						? "configuration"
						: outcome.signal || outcome.terminationError || malformed
							? "protocol"
							: sawTurnFailed
								? classifyCodexError({ code: errorCode, message: errorMessageText, status: errorStatus })
								: !sawTurnCompleted
									? (hasErrorDiagnostic
										? classifyCodexError({ code: errorCode, message: errorMessageText, status: errorStatus })
										: "protocol")
									: nonZeroExit
										? "protocol"
										: null;

				const fileMessage = readLastMessageFile(config.session_dir, attemptKeyValue);
				const finalMessageText = fileMessage ?? lastAgentMessage;

				let summary = outcome.timeout?.reason
					?? outcome.spawnError
					?? (nonZeroExit && terminalSuccess
						? `Codex exited with non-zero status ${outcome.exitCode} despite turn.completed event`
						: undefined)
					?? (terminalFailure && hasErrorDiagnostic ? (errorMessageText ?? "Codex turn failed") : undefined)
					?? finalMessageText
					?? "Delegate did not produce a valid terminal result";
				let outputs: Record<string, unknown> | undefined;
				let structured: Record<string, unknown> | undefined;

				if (!errorClass) {
					if (requiresStructuredJson) {
						if (!finalMessageText) {
							errorClass = "protocol";
							summary = decision
								? "Decision delegate did not return schema-validated JSON output"
								: "Delegate did not return schema-validated JSON output";
						} else {
							let parsed: unknown;
							try {
								parsed = JSON.parse(finalMessageText);
							} catch {
								parsed = undefined;
							}
							if (!delegateRecord(parsed)) {
								errorClass = "protocol";
								summary = decision
									? "Decision delegate did not return a JSON object verdict"
									: "Delegate final message was not a valid JSON object";
							} else {
								structured = parsed;
								summary = nonEmpty(parsed.summary) ?? summary;
								const rest: Record<string, unknown> = {};
								for (const [key, value] of Object.entries(parsed)) {
									if (key === "summary" || key === "artifacts") continue;
									const propSpec = config.output_contract?.properties?.[key];
									if (value === null && propSpec && !isContractPropertyRequired(config.output_contract, key, propSpec)) continue;
									rest[key] = value;
								}
								if (Object.keys(rest).length > 0) outputs = rest;
							}
						}
					} else if (!finalMessageText) {
						errorClass = "protocol";
						summary = "Delegate did not produce a non-empty terminal result";
					}
				}

				const detailText = errorClass
					? (errorMessageText && outcome.timeout === undefined && !outcome.spawnError
						? `${errorClass}: ${errorMessageText}`
						: errorClass)
					: "";

				const result: BootstrapResult = {
					agent_name: config.persona_name,
					status: errorClass ? "failure" : "success",
					summary,
					detail: detailText,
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

				// If input_tokens was reported without cached_input_tokens on some turn, uncached = total reported
				// while cached_input_tokens remains null (never guessed as 0).
				const normalizedInput = hasInput
					? (sawUncachedWithMissingCached && !hasCached ? totalInputSum : totalUncachedSum)
					: null;

				const delegateEvidence: DelegateEvidence = {
					version: 1,
					harness: delegate.harness,
					permission_posture: delegate.permission_posture,
					...(delegate.permission_posture === "bypass" ? { unbounded_external_effects: true as const } : {}),
					cli_version: cliVersion,
					session_id: sessionId,
					...transcript,
					error_class: errorClass,
					// A diagnostic before a completed turn was recovered from (e.g. "Reconnecting..."), so it is not why the delegate failed.
					...(errorClass ? projectFailureTrace({ last_response: finalMessageText, provider_error: terminalSuccess ? undefined : errorMessageText }, [config.project_cwd, config.session_dir]) : {}),
					usage: {
						input_tokens: normalizedInput,
						cached_input_tokens: hasCached ? totalCachedSum : null,
						cache_write_tokens: hasCacheWrite ? totalCacheWriteSum : null,
						output_tokens: hasOutput ? totalOutputSum : null,
						model: reportedModel ?? delegate.model ?? null,
						model_source: reportedModel ? "reported" : delegate.model ? "configured" : null,
					},
				};
				return { result, delegateEvidence };
			},
		};
	},

	classifyOutcome() {
		throw new Error("Codex delegate requires stdout_stream");
	},
};
