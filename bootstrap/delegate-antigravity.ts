/** Pure Antigravity CLI (`agy`) headless harness adapter. Never spawns, signals, or reaps processes. */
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
import { delegateRevisionAttempts } from "./delegate-inputs.ts";
import { hasPinnedKnowledge } from "./knowledge.ts";
import { discoverDeclaredArtifacts } from "./node-runner-command.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { attemptNumber, reviewLoopFor, reviewVerdict, type ReviewLoop } from "./review-loop.ts";
import { errorMessage, inboundEdgesOf, type BootstrapResult, type WorkerConfig } from "./session-store.ts";
import { formatSteeringNotesBlock } from "./steering.ts";
import { ANTIGRAVITY_DELEGATE_CAPABILITIES, normalizeDelegateConfig } from "./delegate-config.ts";
import { delegateRecord, tokenCount, type DelegateErrorClass, type DelegateEvidence } from "./delegate-evidence.ts";
import { requireDelegateTranscripts } from "./delegate-transcript.ts";

export { ANTIGRAVITY_DELEGATE_CAPABILITIES };

/** Minimum Antigravity CLI version verified locally via --version / --help / stream-json probes (`agy` 1.6.1). */
export const MIN_ANTIGRAVITY_VERSION: readonly [number, number, number] = [1, 6, 1];

/** Bounded single-event line length for incremental NDJSON parsing (full transcript stays uncapped). */
const MAX_ANTIGRAVITY_EVENT_LINE_BYTES = 16 * 1024 * 1024;

/** Valid reasoning effort values documented by `agy --help`. */
export const ANTIGRAVITY_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
const ANTIGRAVITY_EFFORT_SET = new Set<string>(ANTIGRAVITY_EFFORTS);

const DELEGATE_STEERING_AUTHORITY_GUIDANCE =
	"If a steering note conflicts irreconcilably with your assignment, write scope, or risk-lane rules, report the conflict in your final result and fail if you cannot proceed safely.";

/**
 * Session-only settings for `scoped`. Print mode cannot answer a permission prompt: `agy` soft-denies the command and
 * ends the turn with an empty SUCCESS. `proceed-in-sandbox` auto-approves only commands that stay inside `--sandbox`.
 */
const SCOPED_SETTINGS = JSON.stringify({ allowNonWorkspaceAccess: false, toolPermission: "proceed-in-sandbox" });

/** Sandbox failures make `agy` suggest a BypassSandbox retry, which is always denied here and ends the turn. */
const SCOPED_SANDBOX_GUIDANCE =
	"Shell commands run inside a sandbox and nobody can approve prompts. Never set BypassSandbox or request extra permissions: the request is denied and ends your turn without a result. If a command fails because of the sandbox (for example writes to .git or outside the workspace, or using the network), continue without it and report the limitation in your final result.";

/**
 * Conservative allowlist of benign `extra_flags` with exact arity (0 = boolean flag, 1 = takes one separate value).
 * Flags already emitted by the adapter (`--no-server`, `--output-format`, `--add-dir`, `--mode`, `--sandbox`,
 * `--settings`, `--dangerously-skip-permissions`, `--model`, `--effort`, `--json-schema`, `--conversation`, `-p`)
 * and flags that weaken process-scope isolation (`--server`, `--hub`, `--remote-agent`, `--remote-control`) are excluded.
 */
const ALLOWED_EXTRA_FLAGS = new Map<string, 0 | 1>([
	["--disable-slash-commands", 0],
]);

/** Validate Antigravity plan-only `extra_flags` strictly against the allowlist with exact arity and no duplicates. */
export function validateAntigravityExtraFlags(extraFlags: readonly string[], nodeId: string): void {
	const seen = new Set<string>();
	for (let i = 0; i < extraFlags.length; i++) {
		const flag = extraFlags[i];
		if (flag === "--") {
			throw new Error(`Node ${nodeId}: Antigravity delegate cannot pass option terminator "--" in extra_flags`);
		}
		if (flag.includes("=")) {
			throw new Error(`Node ${nodeId}: Antigravity delegate extra_flags must use separate arguments instead of "${flag}"`);
		}
		const arity = ALLOWED_EXTRA_FLAGS.get(flag);
		if (arity === undefined) {
			throw new Error(`Node ${nodeId}: Antigravity delegate cannot pass disallowed extra_flag "${flag}"`);
		}
		if (seen.has(flag)) {
			throw new Error(`Node ${nodeId}: Antigravity delegate cannot pass duplicate extra_flag "${flag}"`);
		}
		seen.add(flag);
		if (arity === 1) {
			if (i + 1 >= extraFlags.length) {
				throw new Error(`Node ${nodeId}: Antigravity delegate extra_flag "${flag}" requires a value`);
			}
			const value = extraFlags[i + 1];
			if (!value || value === "--" || value.startsWith("-")) {
				throw new Error(`Node ${nodeId}: Antigravity delegate extra_flag "${flag}" requires a valid value`);
			}
			i += 1;
		}
	}
}

export interface AntigravityPreflightInput {
	env: NodeJS.ProcessEnv;
	binaryPath: string | undefined;
	versionOutput: string | undefined;
	authStatusOk?: boolean;
}

export type AntigravityPreflightResult =
	| { ok: true; binaryPath: string; version: string }
	| { ok: false; errorClass: "configuration"; reason: string };

const nonEmpty = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;

function parseAntigravityVersion(output: string | undefined): { raw: string; tuple: [number, number, number] } | null {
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

/** Pure preflight check verifying executable presence, HOME definition, version floor, and login status. Never reads credential files. */
export function checkAntigravityPreflight(input: AntigravityPreflightInput): AntigravityPreflightResult {
	if (!input.binaryPath) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Antigravity CLI executable \"agy\" not found on PATH",
		};
	}
	if (typeof input.env.HOME !== "string" || !input.env.HOME.trim()) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Antigravity CLI requires HOME to be defined ($HOME is not set)",
		};
	}
	const parsed = parseAntigravityVersion(input.versionOutput);
	if (!parsed) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Antigravity CLI version could not be parsed from "${(input.versionOutput ?? "").trim().slice(0, 80)}"`,
		};
	}
	if (!versionAtLeast(parsed.tuple, MIN_ANTIGRAVITY_VERSION)) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Unsupported Antigravity CLI version ${parsed.raw}; requires >= ${MIN_ANTIGRAVITY_VERSION.join(".")}`,
		};
	}
	if (input.authStatusOk !== true) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: "Antigravity CLI is not signed in (run agy login and verify with agy login --status)",
		};
	}
	return { ok: true, binaryPath: input.binaryPath, version: parsed.raw };
}

/** Build the scrubbed environment for `agy`: PATH and HOME only (plus explicit passthrough_env in scoped mode). */
function buildAntigravityEnv(
	baseEnv: NodeJS.ProcessEnv,
	passthroughEnv: readonly string[] | undefined,
	posture: "scoped" | "bypass",
	nodeId: string,
): NodeJS.ProcessEnv {
	if (typeof baseEnv.HOME !== "string" || !baseEnv.HOME.trim()) {
		throw new Error(`Node ${nodeId}: delegate [configuration]: Antigravity CLI requires HOME to be defined ($HOME is not set)`);
	}
	const env: NodeJS.ProcessEnv = {
		PATH: baseEnv.PATH ?? "",
		HOME: baseEnv.HOME,
	};
	if (posture === "scoped" && passthroughEnv) {
		for (const name of passthroughEnv) {
			if (baseEnv[name] !== undefined) env[name] = baseEnv[name];
		}
	}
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

function applyContractSchema(
	properties: Record<string, unknown>,
	required: Set<string>,
	contract: OutputContract | undefined,
	reservedKeys: ReadonlySet<string>,
): void {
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

function contractHasStructuredSchema(contract: OutputContract | undefined): boolean {
	return Boolean(
		contract?.properties
		|| contract?.required_fields?.length
		|| contract?.require_artifacts
		|| contract?.required_artifact_paths?.length,
	);
}

function classifyAntigravityError(message: string | null): DelegateErrorClass {
	const msg = (message ?? "").toLowerCase();
	// Check auth, rate-limit, and network before configuration so a generic "configuration"
	// substring in a remote/auth error does not hide the real error class.
	// Deliberately exclude bare "permission denied" so ordinary filesystem errors stay protocol.
	if (/\b(401|403|unauthenticated|unauthorized|forbidden|authentication[_ ](?:error|failed|required)|not signed in|not logged in|invalid[_ ]api[_ ]key|api key not valid|no[_ ]credential|auth[_ ]error|invalid[_ ]grant|token expired|oauth)\b/.test(msg)) {
		return "authentication";
	}
	if (/\b(429|529|rate[_ ]limit(?:ed|_exceeded)?|too many requests|resource[_ ]exhausted|quota(?: exceeded)?|insufficient[_ ]quota|overloaded)\b/.test(msg)) {
		return "rate-limit";
	}
	if (/\b(network[_ ]error|network is unreachable|connection[_ ]error|connection refused|connection reset|connection dropped|connection timed out|stream disconnected|econnreset|enotfound|etimedout|fetch failed|deadline exceeded|tls handshake timeout|dial tcp|no such host|i\/o timeout|unavailable)\b/.test(msg)) {
		return "network";
	}
	if (/(?:\$home is not defined|\b(?:invalid model selection|not recognized as a known model|unsupported version|invalid configuration|configuration)\b)/.test(msg)) {
		return "configuration";
	}
	return "protocol";
}

function formatDeniedActions(raw: unknown): string | null {
	if (!Array.isArray(raw) || raw.length === 0) return null;
	const labels: string[] = [];
	for (const item of raw) {
		if (!delegateRecord(item)) continue;
		const display = nonEmpty(item.display_name);
		const action = nonEmpty(item.action);
		if (display && action) labels.push(`${action}(${display})`);
		else if (display) labels.push(display);
		else if (action) labels.push(action);
	}
	return labels.length > 0 ? labels.join(", ") : `${raw.length} denied action(s)`;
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

function buildAntigravityPrompt(config: WorkerConfig, context: Parameters<NodeRunnerAdapter["buildInvocation"]>[1]) {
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
		context.delegatePolicy?.permission_posture === "scoped" ? SCOPED_SANDBOX_GUIDANCE : "",
		revisionHeader,
		peerBlock ? truncateUtf8(peerBlock, 48_000).text : "",
		steeringBlock,
	].filter(Boolean).join("\n\n");
	return { prompt, effectiveSystemPrompt, resume };
}

export const antigravityDelegateAdapter: NodeRunnerAdapter = {
	kind: "delegate",
	label: "Delegate",
	capabilities: ANTIGRAVITY_DELEGATE_CAPABILITIES,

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
			{
				source: "plan_file",
				capabilities: {
					claude: ANTIGRAVITY_DELEGATE_CAPABILITIES,
					codex: ANTIGRAVITY_DELEGATE_CAPABILITIES,
					antigravity: ANTIGRAVITY_DELEGATE_CAPABILITIES,
				},
			},
		);
		if (normalized.effort !== undefined && !ANTIGRAVITY_EFFORT_SET.has(normalized.effort)) {
			throw new Error(`Node ${config.node_id}: Antigravity delegate.effort must be one of ${ANTIGRAVITY_EFFORTS.join(", ")}`);
		}
		if (normalized.args?.length) {
			throw new Error(`Node ${config.node_id}: Antigravity delegate does not accept raw args`);
		}
		if (normalized.extra_flags?.length) {
			validateAntigravityExtraFlags(normalized.extra_flags, config.node_id);
		}
	},

	buildInvocation(config, context) {
		const delegate = config.delegate;
		if (!delegate) throw new Error("Missing delegate config");
		const policy = context.delegatePolicy;
		if (!policy) throw new Error("Missing delegate invocation policy");
		const env = buildAntigravityEnv(context.baseEnv, delegate.passthrough_env, policy.permission_posture, config.node_id);
		const { prompt, effectiveSystemPrompt, resume } = buildAntigravityPrompt(config, context);

		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const decision = loop?.reviewer === config.instance_id ? loop : undefined;
		const jsonSchema = decision
			? buildDecisionSchema(decision, config.output_contract)
			: contractHasStructuredSchema(config.output_contract) && config.output_contract
				? buildContractSchema(config.output_contract)
				: undefined;

		const args: string[] = [
			"--no-server",
			"--output-format", "stream-json",
			"--add-dir", config.session_dir,
		];
		if (delegate.model) args.push("--model", delegate.model);
		if (delegate.effort) args.push("--effort", delegate.effort);
		if (policy.permission_posture === "bypass") {
			args.push("--dangerously-skip-permissions");
		} else {
			args.push(
				"--mode", "accept-edits",
				"--sandbox",
				"--settings", SCOPED_SETTINGS,
			);
		}
		if (jsonSchema) args.push("--json-schema", JSON.stringify(jsonSchema));
		if (resume) args.push("--conversation", resume.session_id);
		if (delegate.extra_flags?.length) args.push(...delegate.extra_flags);
		// Attach the prompt directly to -p= so Go's flag parser never swallows a following flag or leading dash.
		args.push(`-p=${prompt}`);

		return {
			command: "agy",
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

		let terminal: Record<string, unknown> | undefined;
		let malformed = false;
		let sessionId: string | null = null;
		let cliVersion: string | null = null;
		let reportedModel: string | null = null;
		// Per-turn step_update usage accumulator (reset on each user_input step) so resumed
		// conversations report per-attempt deltas instead of cumulative result.usage.
		let turnInputSum = 0;
		let turnCachedSum = 0;
		let turnOutputSum = 0;
		let hasTurnInput = false;
		let hasTurnCached = false;
		let hasTurnOutput = false;
		let sawStepUsage = false;

		return {
			inactivityMs: delegate.inactivity_s * 1000,
			onLine(line) {
				if (!line.trim()) return false;
				if (Buffer.byteLength(line, "utf8") > MAX_ANTIGRAVITY_EVENT_LINE_BYTES) {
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
				if (!delegateRecord(event) || typeof event.event !== "string" || terminal) {
					malformed = true;
					return false;
				}
				sessionId = nonEmpty(event.conversation_id) ?? sessionId;
				cliVersion = nonEmpty(event.cli_version) ?? cliVersion;
				reportedModel = nonEmpty(event.model) ?? reportedModel;

				if (event.event === "step_update" && delegateRecord(event.step_update)) {
					const step = event.step_update;
					if (step.step_type === "user_input") {
						turnInputSum = 0;
						turnCachedSum = 0;
						turnOutputSum = 0;
						hasTurnInput = false;
						hasTurnCached = false;
						hasTurnOutput = false;
						sawStepUsage = false;
					} else if (step.state === "DONE" && delegateRecord(step.usage)) {
						sawStepUsage = true;
						const stepIn = tokenCount(step.usage.input_tokens);
						const stepCached = tokenCount(step.usage.cache_read_tokens);
						const stepOut = tokenCount(step.usage.output_tokens);
						if (stepIn !== null) { hasTurnInput = true; turnInputSum += stepIn; }
						if (stepCached !== null) { hasTurnCached = true; turnCachedSum += stepCached; }
						if (stepOut !== null) { hasTurnOutput = true; turnOutputSum += stepOut; }
					}
				} else if (event.event === "result") {
					if (!delegateRecord(event.result)) {
						malformed = true;
						return false;
					}
					terminal = event.result;
					sessionId = nonEmpty(terminal.conversation_id) ?? sessionId;
					reportedModel = nonEmpty(terminal.model) ?? reportedModel;
				}
				return true;
			},

			finish(outcome, transcript) {
				const usage = terminal && delegateRecord(terminal.usage) ? terminal.usage : {};
				const numTurns = typeof terminal?.num_turns === "number" && Number.isSafeInteger(terminal.num_turns) ? terminal.num_turns : null;
				const isCumulativeTurn = numTurns !== null && numTurns > 1;
				const status = nonEmpty(terminal?.status);
				const responseText = nonEmpty(terminal?.response)?.trim() || null;
				const errorText = nonEmpty(terminal?.error);
				const deniedActions = formatDeniedActions(terminal?.denied_actions);
				const structured = terminal && delegateRecord(terminal.structured_output) ? terminal.structured_output : undefined;
				const terminalSuccess = status === "SUCCESS";
				const terminalError = status === "ERROR";
				const nonZeroExit = outcome.exitCode !== null && outcome.exitCode !== 0;

				let errorClass: DelegateErrorClass | null = outcome.timeout
					? (outcome.timeout.cause === "inactivity" ? "stall" : "deadline")
					: outcome.spawnError
						? "configuration"
						: outcome.signal || outcome.terminationError || malformed || !terminal
							? "protocol"
							: terminalError
								? classifyAntigravityError(errorText)
								: !terminalSuccess
									? "protocol"
									: nonZeroExit
										? "protocol"
										: null;

				let summary = outcome.timeout?.reason
					?? outcome.spawnError
					?? (nonZeroExit && terminalSuccess
						? `Antigravity exited with non-zero status ${outcome.exitCode} despite terminal SUCCESS event`
						: undefined)
					?? (terminalError ? (errorText ?? "Antigravity returned ERROR status") : undefined)
					?? nonEmpty(structured?.summary)
					?? responseText
					?? (deniedActions ? `Antigravity action denied (${deniedActions}) without a terminal response` : undefined)
					?? "Delegate did not produce a valid terminal result";
				let outputs: Record<string, unknown> | undefined;

				if (!errorClass) {
					if (decision && !structured) {
						errorClass = "protocol";
						summary = "Decision delegate did not return native structured_output";
					} else if (requiresStructuredJson && !structured) {
						errorClass = "protocol";
						summary = "Delegate did not return native structured_output";
					} else if (structured) {
						const rest: Record<string, unknown> = {};
						for (const [key, value] of Object.entries(structured)) {
							if (key !== "summary" && key !== "artifacts") rest[key] = value;
						}
						if (Object.keys(rest).length > 0) outputs = rest;
					} else if (!responseText) {
						errorClass = "protocol";
						summary = deniedActions
							? `Antigravity action denied (${deniedActions}) without a terminal response`
							: "Delegate did not produce a non-empty terminal result";
					}
				}

				const deniedSuffix = deniedActions ? `denied_actions=[${deniedActions}]` : "";
				const baseDetail = errorClass
					? (errorText && outcome.timeout === undefined && !outcome.spawnError
						? `${errorClass}: ${errorText}`
						: errorClass)
					: "";
				const result: BootstrapResult = {
					agent_name: config.persona_name,
					status: errorClass ? "failure" : "success",
					summary,
					detail: [baseDetail, deniedSuffix].filter(Boolean).join("; "),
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
						result.detail = [blockers.join("; "), deniedSuffix].filter(Boolean).join("; ");
						delete result.outputs;
					}
				}

				const delegateEvidence: DelegateEvidence = {
					version: 1,
					harness: delegate.harness,
					permission_posture: delegate.permission_posture,
					...(delegate.permission_posture === "bypass" ? { unbounded_external_effects: true as const } : {}),
					cli_version: cliVersion,
					session_id: sessionId,
					...transcript,
					error_class: errorClass,
					...(errorClass ? projectFailureTrace({ last_response: responseText, provider_error: errorText }, [config.project_cwd, config.session_dir]) : {}),
					usage: {
						// Verified against agy 1.6.1: input_tokens already excludes cache_read_tokens.
						// result.usage on --conversation resume (num_turns > 1) is cumulative across the
						// conversation, so report the current turn's step_update deltas (or null if unavailable).
						input_tokens: isCumulativeTurn
							? (sawStepUsage && hasTurnInput ? turnInputSum : null)
							: tokenCount(usage.input_tokens),
						cached_input_tokens: isCumulativeTurn
							? (sawStepUsage && hasTurnCached ? turnCachedSum : null)
							: tokenCount(usage.cache_read_tokens),
						cache_write_tokens: null,
						output_tokens: isCumulativeTurn
							? (sawStepUsage && hasTurnOutput ? turnOutputSum : null)
							: tokenCount(usage.output_tokens),
						model: reportedModel ?? delegate.model ?? null,
						model_source: reportedModel ? "reported" : delegate.model ? "configured" : null,
					},
				};
				return { result, delegateEvidence };
			},
		};
	},

	classifyOutcome() {
		throw new Error("Antigravity delegate requires stdout_stream");
	},
};
