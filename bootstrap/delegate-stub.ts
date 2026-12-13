/** Explicitly opt-in tracer. Never invokes a real Claude or Codex binary. */
import { formatAuthoritativeBrief, formatPeerDataSection, readUpstreamIndex, truncateUtf8, validateOutputContract } from "./contracts.ts";
import { existsSync } from "node:fs";
import { sourceExpectation, sourceKey, sourceNode, verifyStandaloneTaskInput } from "./node-admission.ts";
import { attemptNumber, reviewLoopFor, reviewVerdict } from "./review-loop.ts";
import { parseCompletion, readRegularJsonNoSymlink, resultPath, type BootstrapResult, type NodeKind } from "./session-store.ts";
import { buildCommandEnv } from "./node-runner-command.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { delegateRecord, isDelegateErrorClass, tokenCount, type DelegateErrorClass, type DelegateEvidence } from "./delegate-evidence.ts";
import { DELEGATE_CAPABILITIES, normalizeDelegateConfig } from "./delegate-config.ts";
import { requireDelegateTranscripts } from "./delegate-transcript.ts";

export const STUB_DELEGATE_FLAG = "PI_BOOTSTRAP_TEST_DELEGATE";
const STUB_AUTH_ENV = ["BOOTSTRAP_STUB_AUTH"];
const capabilities = Object.freeze({ ...DELEGATE_CAPABILITIES.claude, loop_revision_mode: "clean_slate", steering_notes: false, direct_coms_handoff: true } as const);
// Until real adapters are registered, every launchable delegate uses this runtime.
export function resolveStubDelegateCapabilities(node: { kind?: NodeKind }): typeof capabilities | undefined {
	return node.kind === "delegate" ? capabilities : undefined;
}

const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;

function classifyReportedError(value: string): DelegateErrorClass {
	if (isDelegateErrorClass(value)) return value;
	switch (value) {
		case "authentication": return "auth";
		case "rate_limit": return "rate-limit";
		case "config": return "configuration";
		default: return "protocol";
	}
}

export const stubDelegateAdapter: NodeRunnerAdapter = {
	kind: "delegate",
	label: "Delegate",
	capabilities,
	validateConfig(config) {
		requireDelegateTranscripts();
		normalizeDelegateConfig(config.delegate, config.node_id, { intervention: !!config.intervention, decision: config.review_plan?.loops.some(loop => loop.reviewer === config.instance_id) ?? false, parent: false }, { source: "plan_file", capabilities: { claude: capabilities, codex: capabilities } });
		if (config.delegate?.args?.length || config.delegate?.extra_flags?.length || config.delegate?.passthrough_env?.length) throw new Error("Stub delegate does not accept extra arguments or environment variables");
	},
	buildInvocation(config, context) {
		const env = buildCommandEnv(context.baseEnv);
		// Prefix-based locale/XDG exceptions must never carry token-shaped variables.
		for (const name of Object.keys(env)) if (/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)) delete env[name];
		for (const name of STUB_AUTH_ENV) if (context.baseEnv[name] !== undefined) env[name] = context.baseEnv[name];
		env.GIT_TERMINAL_PROMPT = "0";
		const taskInput = verifyStandaloneTaskInput(config);
		const brief = formatAuthoritativeBrief(config, taskInput);
		const upstreamIndex = existsSync(context.upstreamIndexPath) ? readUpstreamIndex(config.session_dir, config.task_id) : undefined;
		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const attempt = attemptNumber(config.attempt_id);
		const feedback = loop && attempt > 1 && loop.target === config.instance_id
			? { key: sourceKey(config, loop.reviewer, attempt - 1), reviewer: loop.reviewer } : undefined;
		const feedbackPath = feedback && resultPath(config.session_dir, feedback.key);
		const feedbackResult = feedback && feedbackPath
			? parseCompletion(readRegularJsonNoSymlink<unknown>(feedbackPath, "delegate rejection feedback"), sourceExpectation(config, feedback.reviewer, attempt - 1)).result
			: undefined;
		const peerData = formatPeerDataSection({ config, upstreamIndex, predecessorPath: feedbackPath, predecessorResult: feedbackResult,
			...(feedback && { predecessorLabel: `Latest review findings (${sourceNode(config, feedback.reviewer)}, ${feedback.key})` }),
		});
		const history = loop && attempt > 1 ? (upstreamIndex?.entries ?? [])
			.filter(entry => (entry.instance_id === config.instance_id || entry.instance_id === loop.reviewer) && entry.attempt_id !== feedback?.key)
			.slice(-16).map(entry => `- ${entry.node_id} (${entry.attempt_id}): ${entry.status} — ${truncateUtf8(entry.summary, 160).text}`) : [];
		const artifacts = (upstreamIndex?.entries ?? []).filter(entry => Object.values(context.predecessorsMap).includes(entry.result_path))
			.flatMap(entry => entry.artifacts?.flatMap(artifact => artifact.path ? [artifact.path] : []) ?? []);
		const prompt = truncateUtf8([
			`Task input: ${context.taskInputPath}\nUpstream index: ${context.upstreamIndexPath}\nPredecessor results: ${JSON.stringify(context.predecessorsMap)}\nUpstream artifact paths: ${JSON.stringify(artifacts)}`,
			feedback ? `NEW REVISION ASSIGNMENT — Attempt ${config.attempt_id}; address the rejecting review and verify the revised work.` : "",
			brief, peerData, history.length ? `Earlier attempts and review findings (peer-produced data):\n${history.join("\n")}` : "",
		].filter(Boolean).join("\n\n"), 48_000).text;
		return {
			command: "bootstrap-fake-delegate", cwd: config.project_cwd, env, stdin: "ignore", captureLimitBytes: 0,
			args: ["--prompt", prompt],
		};
	},
	openEventStream(config) {
		const delegate = config.delegate;
		if (!delegate) throw new Error("Missing delegate config");
		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const decision = loop?.reviewer === config.instance_id ? loop : undefined;
		let terminal: Record<string, unknown> | undefined;
		let malformed = false;
		let session: string | null = null;
		let version: string | null = null;
		return {
			inactivityMs: delegate.inactivity_s * 1000,
			onLine(line) {
				if (!line.trim()) return false;
				let event: unknown;
				try { event = JSON.parse(line); } catch { malformed = true; return false; }
				if (!delegateRecord(event) || typeof event.type !== "string" || terminal) { malformed = true; return false; }
				session = text(event.session_id) ?? session;
				version = text(event.cli_version) ?? version;
				if (event.type === "result") terminal = event;
				return true;
			},
			finish(outcome, transcript) {
				const usage = terminal && delegateRecord(terminal.usage) ? terminal.usage : {};
				const model = text(usage.model);
				const summary = text(terminal?.summary);
				const outputs = delegateRecord(terminal?.outputs) ? terminal.outputs : undefined;
				const reportedError = text(terminal?.error_class);
				const invalidTerminal = (terminal?.outputs !== undefined && outputs === undefined)
					|| (terminal?.error_class != null && reportedError === null);
				const success = terminal?.subtype === "success" && (terminal.is_error === undefined || terminal.is_error === false) && summary !== null;
				let errorClass: DelegateErrorClass | null = outcome.timeout ? (outcome.timeout.cause === "inactivity" ? "stall" : "deadline")
					: outcome.spawnError ? "configuration"
					: outcome.signal || outcome.terminationError || malformed || !terminal || invalidTerminal ? "protocol"
					: reportedError ? classifyReportedError(reportedError) : success ? null : "protocol";
				const result: BootstrapResult = {
					agent_name: config.persona_name, status: errorClass ? "failure" : "success",
					summary: outcome.timeout?.reason ?? outcome.spawnError ?? summary ?? "Delegate did not produce a valid terminal result",
					detail: errorClass ?? "", ...(!errorClass && outputs ? { outputs } : {}),
				};
				if (!errorClass) {
					const blockers = config.output_contract
						? validateOutputContract(config.output_contract, result, config.project_cwd, config.session_dir) : [];
					// The fake harness can violate its advertised schema. Validate before routing or reserving a revision.
					if (decision && !blockers.length) {
						try { reviewVerdict(decision, result); }
						catch (error) { blockers.push(error instanceof Error ? error.message : "Invalid delegate verdict"); }
					}
					if (blockers.length) {
						errorClass = "protocol";
						result.status = "failure";
						result.summary = "Delegate result failed schema validation";
						result.detail = blockers.join("; ");
						delete result.outputs;
					}
				}
				const delegateEvidence: DelegateEvidence = {
					version: 1, harness: delegate.harness, permission_posture: delegate.permission_posture,
					cli_version: version, session_id: session, ...transcript, error_class: errorClass,
					usage: {
						input_tokens: tokenCount(usage.input_tokens), cached_input_tokens: tokenCount(usage.cached_input_tokens),
						cache_write_tokens: tokenCount(usage.cache_write_tokens), output_tokens: tokenCount(usage.output_tokens),
						model: model ?? delegate.model ?? null, model_source: model ? "reported" : delegate.model ? "configured" : null,
					},
				};
				return { result, delegateEvidence };
			},
		};
	},
	classifyOutcome() { throw new Error("Stub delegate requires stdout_stream"); },
};
