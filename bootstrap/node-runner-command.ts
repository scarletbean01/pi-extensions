/** Pure command-node adapter for the generic Node runner host. */
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	enrichArtifactsWithProvenance, validateArtifactHashes, validateOutputContract,
	type ArtifactMetadata,
} from "./contracts.ts";
import { requiredChecksOf } from "./evidence.ts";
import { activeKey } from "./node-admission.ts";
import type {
	NodeRunnerAdapter, NodeRunnerCapabilities, NodeRunnerClassification,
	NodeRunnerInvocation, NodeRunnerInvocationContext, NodeRunnerProcessOutcome,
} from "./node-runner-contract.ts";
import type { ReviewLoop } from "./review-loop.ts";
import {
	errorMessage, isRecord, resolveCommandWorkingDirectory, validateCommandArgs, validateCommandString,
	type BootstrapResult, type CommandEvidence, type WorkerConfig,
} from "./session-store.ts";
import { evaluateNodeVerification } from "./verification.ts";

const MAX_STDOUT_CAPTURE_BYTES = 512 * 1024;
const MAX_EXCERPT_CHARS = 1000;
const MAX_STRUCTURED_DEPTH = 32;
const MAX_ENVELOPE_ITEMS = 64;

export const COMMAND_RUNNER_CAPABILITIES: NodeRunnerCapabilities = Object.freeze({
	launch_mode: "host_terminal",
	local_checkout_access: "exclusive_or_shared",
	loop_revision_mode: "parked_process",
	steering_notes: false,
	direction_requests: false,
	token_telemetry: false,
	decision_verdicts: true,
	external_effects: "bounded_local",
	completion_channel: "exit_code",
});

const ALLOWED_COMMAND_ENV_VARS = new Set([
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TZ",
	"TMPDIR", "TMP", "TEMP", "PWD", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);
const ALLOWED_COMMAND_ENV_PREFIXES = ["LC_", "XDG_"];

export function buildCommandEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const filtered: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (ALLOWED_COMMAND_ENV_VARS.has(key) || ALLOWED_COMMAND_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
			filtered[key] = value;
		}
	}
	return filtered;
}

export function sanitizeExcerptControlChars(text: string): string {
	const normalized = text.replace(/\r\n?/g, "\n");
	let out = "";
	for (const ch of normalized) {
		if (ch === "\n" || ch === "\t") {
			out += ch;
			continue;
		}
		const cp = ch.codePointAt(0)!;
		if ((cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 || /\p{Cf}/u.test(ch)) {
			out += cp <= 0xff ? `\\x${cp.toString(16).padStart(2, "0")}` : `\\u${cp.toString(16).padStart(4, "0")}`;
			continue;
		}
		out += ch;
	}
	return out;
}

function clipCodePoints(text: string, maxCodePoints = MAX_EXCERPT_CHARS): string {
	const cps = Array.from(text);
	if (cps.length <= maxCodePoints) return text;
	return `${cps.slice(0, Math.max(0, maxCodePoints - 1)).join("")}…`;
}

function clipExcerpt(text: string): string | undefined {
	const sanitized = sanitizeExcerptControlChars(text).trim();
	if (!sanitized) return undefined;
	return clipCodePoints(sanitized, MAX_EXCERPT_CHARS);
}

function sanitizeAndClipString(text: string): string {
	return clipCodePoints(sanitizeExcerptControlChars(text), MAX_EXCERPT_CHARS);
}

function sanitizeStructuredValue(value: unknown, depth = 0): unknown {
	if (depth > MAX_STRUCTURED_DEPTH) {
		throw new Error(`Structured envelope exceeds maximum depth (${MAX_STRUCTURED_DEPTH})`);
	}
	if (typeof value === "string") return sanitizeAndClipString(value);
	if (Array.isArray(value)) {
		return value.slice(0, MAX_ENVELOPE_ITEMS).map(item => sanitizeStructuredValue(item, depth + 1));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		let count = 0;
		for (const key of Object.keys(value)) {
			if (key === "__proto__") continue;
			if (count >= MAX_ENVELOPE_ITEMS) break;
			count++;
			out[sanitizeAndClipString(key)] = sanitizeStructuredValue(value[key], depth + 1);
		}
		return out;
	}
	return value;
}

function validatePayloadDepthAndDropProto(value: unknown, depth = 0): unknown {
	if (depth > MAX_STRUCTURED_DEPTH) {
		throw new Error(`Structured envelope exceeds maximum depth (${MAX_STRUCTURED_DEPTH})`);
	}
	if (Array.isArray(value)) {
		return value.map(item => validatePayloadDepthAndDropProto(item, depth + 1));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			if (key === "__proto__") continue;
			out[key] = validatePayloadDepthAndDropProto(value[key], depth + 1);
		}
		return out;
	}
	return value;
}

function sanitizeEnvelopeStringList(items: unknown[] | undefined): string[] | undefined {
	if (!items) return undefined;
	const out: string[] = [];
	for (const item of items.slice(0, MAX_ENVELOPE_ITEMS)) {
		const sanitized = sanitizeStructuredValue(item);
		if (typeof sanitized === "string") {
			out.push(sanitized);
		} else if (sanitized !== undefined && sanitized !== null) {
			const encoded = JSON.stringify(sanitized);
			out.push(sanitizeAndClipString(encoded ?? String(sanitized)));
		}
	}
	return out;
}

interface ParsedStdoutPayload {
	isEnvelope: boolean;
	declaredStatus?: BootstrapResult["status"];
	summary?: string;
	detail?: string;
	outputs?: Record<string, unknown>;
	artifacts?: ArtifactMetadata[];
	metrics?: Record<string, number>;
	warnings?: string[];
	next_steps?: string[];
}

function sanitizeEnvelopeMetadata(parsed: ParsedStdoutPayload): {
	metrics?: Record<string, number>;
	warnings?: string[];
	next_steps?: string[];
} {
	const warnings = sanitizeEnvelopeStringList(parsed.warnings);
	const next_steps = sanitizeEnvelopeStringList(parsed.next_steps);
	const metrics = parsed.metrics !== undefined ? (sanitizeStructuredValue(parsed.metrics) as Record<string, number>) : undefined;
	return { metrics, warnings, next_steps };
}

export function discoverDeclaredArtifacts(
	contract: WorkerConfig["output_contract"] | undefined,
	projectCwd: string,
	sessionDir: string,
): ArtifactMetadata[] | undefined {
	if (!contract?.required_artifact_paths?.length) return undefined;
	const realProject = realpathSync(projectCwd);
	const realSession = existsSync(sessionDir) ? realpathSync(sessionDir) : undefined;
	const found: ArtifactMetadata[] = [];
	for (const reqPath of contract.required_artifact_paths) {
		const resolved = resolve(projectCwd, reqPath);
		if (!existsSync(resolved)) continue;
		try {
			const stat = statSync(resolved);
			if (!stat.isFile()) continue;
			const realTarget = realpathSync(resolved);
			const inProject = realTarget === realProject || realTarget.startsWith(realProject === "/" ? "/" : `${realProject}/`);
			const inSession = realSession !== undefined && (realTarget === realSession || realTarget.startsWith(`${realSession}/`));
			if (!inProject && !inSession) continue;
			found.push({ type: "file", path: reqPath, action: "created" });
		} catch { /* ignore unreadable path */ }
	}
	return found.length ? found : undefined;
}

function parseStdoutJsonPayload(stdout: string): ParsedStdoutPayload {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) return { isEnvelope: false };
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (!isRecord(parsed)) return { isEnvelope: false };
		const looksEnvelope = ("outputs" in parsed && isRecord(parsed.outputs))
			|| ("status" in parsed && ["success", "partial", "failure"].includes(String(parsed.status)) && typeof parsed.summary === "string");
		if (looksEnvelope) {
			const declaredStatus = (parsed.status === "success" || parsed.status === "partial" || parsed.status === "failure")
				? parsed.status : undefined;
			return {
				isEnvelope: true,
				...(declaredStatus ? { declaredStatus } : {}),
				...(typeof parsed.summary === "string" && parsed.summary.trim() ? { summary: parsed.summary } : {}),
				...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
				...(isRecord(parsed.outputs) ? { outputs: { ...parsed.outputs } } : {}),
				...(Array.isArray(parsed.artifacts) ? { artifacts: parsed.artifacts as ArtifactMetadata[] } : {}),
				...(isRecord(parsed.metrics) ? { metrics: parsed.metrics as Record<string, number> } : {}),
				...(Array.isArray(parsed.warnings) ? { warnings: parsed.warnings as string[] } : {}),
				...(Array.isArray(parsed.next_steps) ? { next_steps: parsed.next_steps as string[] } : {}),
			};
		}
		return { isEnvelope: false, outputs: { ...parsed } };
	} catch {
		return { isEnvelope: false };
	}
}

function parseCommandResultFromStdout(
	stdout: string,
	config: WorkerConfig,
	evidence: CommandEvidence,
	decisionLoop?: ReviewLoop,
): BootstrapResult {
	const parsed = parseStdoutJsonPayload(stdout);
	const defaultSummary = `Command ${config.command} exited with code 0`;
	let summary = parsed.summary !== undefined ? (clipExcerpt(parsed.summary) ?? defaultSummary) : defaultSummary;
	let detail = parsed.detail !== undefined
		? sanitizeExcerptControlChars(parsed.detail)
		: (evidence.stdout_excerpt ?? clipExcerpt(stdout) ?? `Command ${config.command} succeeded with no output.`);
	let outputs = parsed.outputs !== undefined
		? (validatePayloadDepthAndDropProto(parsed.outputs) as Record<string, unknown>)
		: undefined;
	let artifacts = parsed.artifacts !== undefined
		? (validatePayloadDepthAndDropProto(parsed.artifacts) as ArtifactMetadata[])
		: undefined;
	const { metrics, warnings, next_steps } = sanitizeEnvelopeMetadata(parsed);
	const declaredStatus = parsed.declaredStatus;

	if (artifacts === undefined) {
		artifacts = discoverDeclaredArtifacts(config.output_contract, config.project_cwd, config.session_dir);
	}

	const enrichedArtifacts = enrichArtifactsWithProvenance(artifacts, config.project_cwd, config.session_dir, {
		node_id: config.node_id,
		attempt_id: config.attempt_id ?? config.instance_id,
		instance_id: config.instance_id,
	});

	let status: BootstrapResult["status"] = declaredStatus && declaredStatus !== "success" ? "failure" : "success";
	if (status !== "success") {
		summary = `Command exited 0 with non-success status (${declaredStatus})`;
		if (decisionLoop && outputs) delete outputs[decisionLoop.field];
	} else if (decisionLoop) {
		if (parsed.outputs && Object.hasOwn(parsed.outputs, decisionLoop.field) && parsed.outputs[decisionLoop.field] !== decisionLoop.approve) {
			status = "failure";
			summary = `Command exited 0 but stdout output ${JSON.stringify(decisionLoop.field)} (${JSON.stringify(parsed.outputs[decisionLoop.field])}) contradicted approve verdict (${JSON.stringify(decisionLoop.approve)})`;
			detail = `${summary}\n${detail}`;
			if (outputs) delete outputs[decisionLoop.field];
		} else {
			outputs = { ...(outputs ?? {}), [decisionLoop.field]: decisionLoop.approve };
		}
	}

	const candidate: BootstrapResult = {
		agent_name: config.persona_name,
		node_id: config.node_id,
		status,
		summary,
		detail,
		...(enrichedArtifacts !== undefined ? { artifacts: enrichedArtifacts } : {}),
		...(outputs !== undefined && Object.keys(outputs).length > 0 ? { outputs } : {}),
		...(metrics !== undefined ? { metrics } : {}),
		...(warnings !== undefined ? { warnings } : {}),
		...(next_steps !== undefined ? { next_steps } : {}),
		command_evidence: evidence,
	};

	if (candidate.status === "success") {
		const blockers: string[] = [];
		if (config.output_contract) {
			blockers.push(...validateOutputContract(config.output_contract, candidate, config.project_cwd, config.session_dir));
		}
		blockers.push(...validateArtifactHashes(candidate.artifacts, config.project_cwd, config.session_dir, config.node_id));
		const requiredChecks = requiredChecksOf(config);
		if (requiredChecks.length || existsSync(join(config.session_dir, `${activeKey(config)}.verification.json`))) {
			const ver = evaluateNodeVerification(config.session_dir, config.instance_id, config.project_cwd, requiredChecks, config.task_id, activeKey(config));
			blockers.push(...ver.blockers);
			if (ver.summaries.length && !blockers.length) candidate.verification = ver.summaries;
		}
		if (blockers.length) {
			candidate.status = "failure";
			candidate.summary = `Command exited 0 but failed contract/verification: ${blockers.join("; ")}`;
			candidate.detail = `${candidate.summary}\n${detail}`;
			if (decisionLoop && candidate.outputs) {
				delete candidate.outputs[decisionLoop.field];
				if (Object.keys(candidate.outputs).length === 0) delete candidate.outputs;
			}
		}
	}

	return candidate;
}

function buildNonZeroDecisionResult(
	exitCode: number,
	stdoutText: string,
	_stderrText: string,
	config: WorkerConfig,
	evidence: CommandEvidence,
	decisionLoop: ReviewLoop,
): BootstrapResult {
	const stdoutEx = evidence.stdout_excerpt;
	const stderrEx = evidence.stderr_excerpt;
	const excerptBlock = [stderrEx ? `stderr:\n${stderrEx}` : undefined, stdoutEx ? `stdout:\n${stdoutEx}` : undefined].filter(Boolean).join("\n\n");
	const expectedReject = decisionLoop.reject_exit_codes
		? decisionLoop.reject_exit_codes.includes(exitCode)
		: (exitCode >= 1 && exitCode <= 255);
	if (!expectedReject) {
		const why = `Command exited with unexpected code ${exitCode} (expected 0 or reject_exit_codes [${decisionLoop.reject_exit_codes!.join(", ")}])`;
		return {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, excerptBlock].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	}

	const parsed = parseStdoutJsonPayload(stdoutText);
	if (parsed.isEnvelope && parsed.declaredStatus && parsed.declaredStatus !== "success") {
		const why = `Command exited with code ${exitCode} and stdout envelope declared non-success status (${parsed.declaredStatus})`;
		return {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, excerptBlock].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	}
	if (parsed.outputs && Object.hasOwn(parsed.outputs, decisionLoop.field) && parsed.outputs[decisionLoop.field] !== decisionLoop.reject) {
		const why = `Command exited with code ${exitCode} but stdout output ${JSON.stringify(decisionLoop.field)} (${JSON.stringify(parsed.outputs[decisionLoop.field])}) contradicted reject verdict (${JSON.stringify(decisionLoop.reject)})`;
		return {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, excerptBlock].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	}

	const validatedOutputs = parsed.outputs !== undefined
		? (validatePayloadDepthAndDropProto(parsed.outputs) as Record<string, unknown>)
		: undefined;
	const outputs: Record<string, unknown> = { ...(validatedOutputs ?? {}), [decisionLoop.field]: decisionLoop.reject };
	const artifacts = parsed.artifacts !== undefined
		? (validatePayloadDepthAndDropProto(parsed.artifacts) as ArtifactMetadata[])
		: discoverDeclaredArtifacts(config.output_contract, config.project_cwd, config.session_dir);
	const enrichedArtifacts = enrichArtifactsWithProvenance(artifacts, config.project_cwd, config.session_dir, {
		node_id: config.node_id,
		attempt_id: config.attempt_id ?? config.instance_id,
		instance_id: config.instance_id,
	});
	const defaultSummary = `Command ${config.command} exited with code ${exitCode} (rejected: ${decisionLoop.reject})`;
	const summary = parsed.summary !== undefined
		? (clipExcerpt(parsed.summary) ?? defaultSummary)
		: defaultSummary;
	const clippedDetail = parsed.detail !== undefined ? clipExcerpt(parsed.detail) : undefined;
	const detail = parsed.detail !== undefined
		? [clippedDetail ?? `Command ${config.command} exited with code ${exitCode} (${decisionLoop.field}=${decisionLoop.reject})`, excerptBlock].filter(Boolean).join("\n\n")
		: [`Command ${config.command} exited with code ${exitCode} (${decisionLoop.field}=${decisionLoop.reject})`, excerptBlock].filter(Boolean).join("\n");
	const { metrics, warnings, next_steps: nextSteps } = sanitizeEnvelopeMetadata(parsed);

	const candidate: BootstrapResult = {
		agent_name: config.persona_name,
		node_id: config.node_id,
		status: "success",
		summary,
		detail,
		...(enrichedArtifacts !== undefined ? { artifacts: enrichedArtifacts } : {}),
		outputs,
		...(metrics !== undefined ? { metrics } : {}),
		...(warnings !== undefined ? { warnings } : {}),
		...(nextSteps !== undefined ? { next_steps: nextSteps } : {}),
		command_evidence: evidence,
	};

	const blockers: string[] = [];
	if (config.output_contract) {
		blockers.push(...validateOutputContract(config.output_contract, candidate, config.project_cwd, config.session_dir));
	}
	blockers.push(...validateArtifactHashes(candidate.artifacts, config.project_cwd, config.session_dir, config.node_id));
	if (blockers.length) {
		candidate.status = "failure";
		candidate.summary = `Command exited ${exitCode} but failed contract validation: ${blockers.join("; ")}`;
		candidate.detail = `${candidate.summary}\n${detail}`;
		delete candidate.outputs![decisionLoop.field];
		if (Object.keys(candidate.outputs!).length === 0) delete candidate.outputs;
	}
	return candidate;
}

export function buildCommandEvidence(
	invocation: NodeRunnerInvocation,
	outcome: NodeRunnerProcessOutcome,
): CommandEvidence {
	const stdoutExcerpt = clipExcerpt(outcome.stdoutText);
	const stderrExcerpt = clipExcerpt(outcome.stderrText);
	return {
		version: 1,
		command: invocation.command,
		args: [...invocation.args],
		working_directory: invocation.cwd,
		exit_code: outcome.exitCode,
		signal: outcome.signal,
		started_at: outcome.startedAt,
		finished_at: outcome.finishedAt,
		duration_ms: outcome.durationMs,
		...(outcome.spawnError ? { spawn_error: outcome.spawnError } : {}),
		...(outcome.terminationError ? { termination_error: outcome.terminationError } : {}),
		...(outcome.spawnedPid ? { process_group_id: outcome.spawnedPid } : {}),
		...(outcome.pgKilled ? { process_group_killed: true } : {}),
		stdout_bytes: outcome.stdoutBytes,
		stderr_bytes: outcome.stderrBytes,
		...(stdoutExcerpt ? { stdout_excerpt: stdoutExcerpt } : {}),
		...(stderrExcerpt ? { stderr_excerpt: stderrExcerpt } : {}),
	};
}

export function classifyCommandOutcome(
	config: WorkerConfig,
	invocation: NodeRunnerInvocation,
	outcome: NodeRunnerProcessOutcome,
	decisionLoop?: ReviewLoop,
	evidence = buildCommandEvidence(invocation, outcome),
): NodeRunnerClassification {
	const stdoutExcerpt = evidence.stdout_excerpt;
	const stderrExcerpt = evidence.stderr_excerpt;
	let result: BootstrapResult;
	if (outcome.timeout) {
		result = {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: outcome.timeout.reason,
			detail: [outcome.timeout.reason, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	} else if (outcome.spawnError || outcome.terminationError || outcome.signal !== null) {
		const why = outcome.spawnError
			? `Command failed to spawn (${invocation.command}): ${outcome.spawnError}`
			: outcome.terminationError
			? `Command termination could not be confirmed (${invocation.command}): ${outcome.terminationError}`
			: `Command killed by signal ${outcome.signal}`;
		result = {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	} else {
		try {
			if (outcome.exitCode !== 0) {
				if (decisionLoop && outcome.exitCode !== null) {
					result = buildNonZeroDecisionResult(outcome.exitCode, outcome.stdoutText, outcome.stderrText, config, evidence, decisionLoop);
				} else {
					const why = `Command exited with code ${outcome.exitCode}`;
					result = {
						agent_name: config.persona_name,
						node_id: config.node_id,
						status: "failure",
						summary: why,
						detail: [why, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
						command_evidence: evidence,
					};
				}
			} else {
				result = parseCommandResultFromStdout(outcome.stdoutText, config, evidence, decisionLoop);
			}
		} catch (envelopeErr) {
			const why = `Command stdout envelope is invalid: ${errorMessage(envelopeErr)}`;
			result = {
				agent_name: config.persona_name,
				node_id: config.node_id,
				status: "failure",
				summary: why,
				detail: [why, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
				command_evidence: evidence,
			};
		}
	}
	return { result, commandEvidence: evidence };
}

export const commandNodeAdapter: NodeRunnerAdapter = {
	kind: "command",
	label: "Command",
	capabilities: COMMAND_RUNNER_CAPABILITIES,
	validateConfig(config: WorkerConfig): void {
		if (config.kind !== "command") {
			throw new Error(`command-runner refuses non-command node ${config.node_id} (kind: ${config.kind ?? "agent"})`);
		}
	},
	buildInvocation(config: WorkerConfig, context: NodeRunnerInvocationContext): NodeRunnerInvocation {
		const cmd = validateCommandString(config.command, `command for ${config.node_id}`);
		const args = validateCommandArgs(config.args, `args for ${config.node_id}`);
		const wd = resolveCommandWorkingDirectory(
			config.project_cwd,
			config.working_directory ?? config.project_cwd,
			`working_directory for ${config.node_id}`,
		);
		const env: NodeJS.ProcessEnv = {
			...buildCommandEnv(context.baseEnv),
			PWD: wd,
			PI_BOOTSTRAP_WORKER: "1",
			BOOTSTRAP_TASK_ID: config.task_id,
			BOOTSTRAP_NODE_ID: config.node_id,
			BOOTSTRAP_INSTANCE_ID: config.instance_id,
			BOOTSTRAP_ATTEMPT_ID: config.attempt_id ?? context.key,
			BOOTSTRAP_SESSION_DIR: config.session_dir,
			BOOTSTRAP_PROJECT_CWD: config.project_cwd,
			BOOTSTRAP_WORKING_DIRECTORY: wd,
			BOOTSTRAP_TASK_INPUT_PATH: context.taskInputPath,
			BOOTSTRAP_UPSTREAM_INDEX_PATH: context.upstreamIndexPath,
			BOOTSTRAP_PREDECESSOR_PATHS: JSON.stringify(context.predecessorsMap),
		};
		return {
			command: cmd,
			args,
			cwd: wd,
			env,
			stdin: "ignore",
			captureLimitBytes: MAX_STDOUT_CAPTURE_BYTES,
		};
	},
	buildEvidence(_config: WorkerConfig, invocation: NodeRunnerInvocation, outcome: NodeRunnerProcessOutcome): CommandEvidence {
		return buildCommandEvidence(invocation, outcome);
	},
	classifyOutcome: classifyCommandOutcome,
};
