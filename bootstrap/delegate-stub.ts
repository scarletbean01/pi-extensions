/** Explicitly opt-in tracer. Never invokes a real Claude or Codex binary. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { enrichArtifactsWithProvenance, formatAuthoritativeBriefWithMeta, formatPeerDataSection, resolvedOutboundEdges, truncateUtf8, validateArtifactHashes, validateOutputContract, type ArtifactMetadata } from "./contracts.ts";
import { requiredChecksOf } from "./evidence.ts";
import { activeKey, sourceKey } from "./node-admission.ts";
import { attemptNumber, reviewLoopFor, reviewVerdict } from "./review-loop.ts";
import { errorMessage, inboundEdgesOf, type BootstrapResult, type NodeKind } from "./session-store.ts";
import { buildCommandEnv, discoverDeclaredArtifacts } from "./node-runner-command.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { delegateRecord, isDelegateErrorClass, tokenCount, type DelegateErrorClass, type DelegateEvidence } from "./delegate-evidence.ts";
import { DELEGATE_CAPABILITIES, normalizeDelegateConfig } from "./delegate-config.ts";
import { requireDelegateTranscripts } from "./delegate-transcript.ts";
import { evaluateNodeVerification } from "./verification.ts";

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
		case "auth":
		case "auth_error": return "authentication";
		case "rate_limit": return "rate-limit";
		case "config": return "configuration";
		default: return "protocol";
	}
}

function parseArtifacts(value: unknown): ArtifactMetadata[] {
	if (!Array.isArray(value)) throw new Error("Delegate result artifacts must be an array");
	return value.map((item: unknown) => {
		if (!delegateRecord(item) || typeof item.type !== "string" || !item.type) throw new Error("Delegate result artifact requires a type");
		const artifact: ArtifactMetadata = { type: item.type };
		for (const field of ["path", "action", "description"] as const) {
			if (item[field] === undefined) continue;
			if (typeof item[field] !== "string") throw new Error(`Delegate result artifact ${field} must be a string`);
			artifact[field] = item[field];
		}
		return artifact;
	});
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
		const inputs = context.delegateInputs;
		if (!inputs) throw new Error("Missing verified delegate inputs");
		const { taskInput, upstreamIndex, predecessors, artifactPathsFile } = inputs;
		const brief = formatAuthoritativeBriefWithMeta(config, taskInput, { inbound: inboundEdgesOf(config), outbound: resolvedOutboundEdges(config) }).text;
		const loop = reviewLoopFor(config.review_plan, config.instance_id);
		const attempt = attemptNumber(config.attempt_id);
		const feedback = loop && attempt > 1 && loop.target === config.instance_id
			? predecessors.find(source => source.instanceId === loop.reviewer) : undefined;
		const peerData = feedback && predecessors.length === 1
			? formatPeerDataSection({
				config,
				upstreamIndex,
				predecessorResult: feedback.result,
				predecessorPath: feedback.path,
				predecessorLabel: `Latest review findings (${feedback.nodeId}, ${feedback.attemptId ?? sourceKey(config, feedback.instanceId, attempt - 1)})`,
			})
			: formatPeerDataSection({ config, upstreamIndex, predecessorResults: predecessors });
		const history = loop && attempt > 1 ? (upstreamIndex?.entries ?? [])
			.filter(entry => (entry.instance_id === config.instance_id || entry.instance_id === loop.reviewer) && entry.attempt_id !== feedback?.attemptId)
			.slice(-16).map(entry =>
				`- ${entry.node_id} (${entry.attempt_id}): ${entry.status} — ${truncateUtf8(entry.summary, 160).text}` +
				(entry.instance_id === loop.reviewer ? ` (${loop.field}=${truncateUtf8(JSON.stringify(entry.outputs?.[loop.field]) ?? "unavailable", 80).text})` : ""),
			) : [];
		const peerBlock = [
			Object.keys(context.predecessorsMap).length ? `Predecessor results (read-only): ${JSON.stringify(context.predecessorsMap)}` : "",
			peerData,
			history.length ? `Earlier attempts and review findings (peer-produced data):\n${history.join("\n")}` : "",
		].filter(Boolean).join("\n");
		const prompt = [
			`Read-only input records (do not modify):\nTask input: ${context.taskInputPath}\nUpstream index: ${context.upstreamIndexPath}\nUpstream artifact paths: ${artifactPathsFile}`,
			feedback ? `NEW REVISION ASSIGNMENT — Attempt ${config.attempt_id}; address the rejecting review and verify the revised work.` : "",
			`## Authoritative assignment instructions\n${brief}`,
			peerBlock ? truncateUtf8(peerBlock, 48_000).text : "",
		].filter(Boolean).join("\n\n");
		const policy = context.delegatePolicy;
		if (!policy) throw new Error("Missing delegate invocation policy");
		const scoped = policy.permission_posture === "scoped";
		return {
			command: "bootstrap-fake-delegate", cwd: config.project_cwd, env, stdin: "ignore", captureLimitBytes: 0,
			args: ["--prompt", prompt, "--policy", JSON.stringify({
				permission_posture: policy.permission_posture,
				sandbox: scoped ? (policy.write_scope.paths.length ? "workspace-write" : "read-only") : "bypass",
				write_paths: policy.write_scope.paths,
				...(scoped && { external_tools: false, network: false }),
			})],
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
					const blockers: string[] = [];
					try {
						const artifacts = terminal?.artifacts === undefined
							? discoverDeclaredArtifacts(config.output_contract, config.project_cwd, config.session_dir)
							: parseArtifacts(terminal.artifacts);
						const enrichedArtifacts = enrichArtifactsWithProvenance(artifacts, config.project_cwd, config.session_dir, {
							node_id: config.node_id, instance_id: config.instance_id, attempt_id: config.attempt_id ?? config.instance_id,
						});
						if (enrichedArtifacts !== undefined) result.artifacts = enrichedArtifacts;
						if (config.output_contract) blockers.push(...validateOutputContract(config.output_contract, result, config.project_cwd, config.session_dir));
						blockers.push(...validateArtifactHashes(result.artifacts, config.project_cwd, config.session_dir, config.node_id));
						const requiredChecks = requiredChecksOf(config);
						const key = activeKey(config);
						if (requiredChecks.length || existsSync(join(config.session_dir, `${key}.verification.json`))) {
							const ver = evaluateNodeVerification(config.session_dir, config.instance_id, config.project_cwd, requiredChecks, config.task_id, key);
							blockers.push(...ver.blockers);
							if (ver.summaries.length && !blockers.length) result.verification = ver.summaries;
						}
						// The fake harness can violate its advertised schema. Validate before routing or reserving a revision.
						if (decision && !blockers.length) {
							try { reviewVerdict(decision, result); }
							catch (error) { blockers.push(error instanceof Error ? error.message : "Invalid delegate verdict"); }
						}
					} catch (error) { blockers.push(errorMessage(error)); }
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
					...(delegate.permission_posture === "bypass" ? { unbounded_external_effects: true as const } : {}),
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
