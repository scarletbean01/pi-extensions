import { DELEGATE_AUTH_MODES, resolveDelegateAuth, type DelegateAuthMode } from "./delegate-auth.ts";
import type { DelegateConfig } from "./delegate-config.ts";
import { isAbsolute } from "node:path";
import type { FailureTrace } from "./failure-trace.ts";

export const DELEGATE_VERSION = 12;
export const LADDER_VERSION = 13;
export const DELEGATE_EXTENSIONS = Object.freeze({ delegate_evidence: 1 as const });
export type RunnerKind = "agent" | "command" | "delegate";
export const DELEGATE_ERROR_CLASSES = ["authentication", "network", "rate-limit", "configuration", "stall", "deadline", "protocol"] as const;
export type DelegateErrorClass = typeof DELEGATE_ERROR_CLASSES[number];

export function isDelegateErrorClass(value: unknown): value is DelegateErrorClass {
	return DELEGATE_ERROR_CLASSES.some(errorClass => errorClass === value);
}
export const DELEGATE_CLOUD_PROVIDERS = ["bedrock", "vertex", "foundry"] as const;
export type DelegateCloudProvider = typeof DELEGATE_CLOUD_PROVIDERS[number];

/** Auth mode text for a record: `subscription`, `api_key`, or `api_key via <provider>`; undefined when the harness has no Auth mode. */
export function delegateAuthLabel(evidence: Pick<DelegateEvidence, "harness" | "auth" | "provider">): string | undefined {
	const auth = resolveDelegateAuth(evidence);
	if (auth === undefined) return undefined;
	return auth === "api_key" && evidence.provider ? `api_key via ${evidence.provider}` : auth;
}

export interface DelegateEnvelope {
	runner_kinds?: RunnerKind[];
	runner_extensions?: typeof DELEGATE_EXTENSIONS;
}

export interface DelegateEvidence extends FailureTrace {
	version: 1;
	harness: DelegateConfig["harness"];
	cli_version: string | null;
	session_id: string | null;
	transcript_path: string;
	transcript_sha256: string;
	usage: {
		input_tokens: number | null;
		cached_input_tokens: number | null;
		cache_write_tokens: number | null;
		output_tokens: number | null;
		model: string | null;
		model_source: "configured" | "reported" | null;
	};
	error_class: DelegateErrorClass | null;
	permission_posture: DelegateConfig["permission_posture"];
	/** Resolved Claude Auth mode the attempt ran under. Additive v1 field; older records lack it and read as `api_key`. */
	auth?: DelegateAuthMode;
	/** Cloud provider active for an `api_key` Claude attempt. Additive v1 field. */
	provider?: DelegateCloudProvider;
	/** Additive v1 flag; old bypass records may lack it. */
	unbounded_external_effects?: true;
}

export function delegateRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function checkDelegateEnvelope(raw: Record<string, unknown>, version: number, kinds?: readonly RunnerKind[]) {
	if (version !== DELEGATE_VERSION && !(version === LADDER_VERSION && (raw.runner_extensions !== undefined || raw.runner_kinds !== undefined || raw.delegate_evidence !== undefined))) {
		if (raw.runner_extensions !== undefined || raw.runner_kinds !== undefined || raw.delegate_evidence !== undefined) throw new Error("Runner extensions require version 12");
		return;
	}
	const declared: unknown[] = Array.isArray(raw.runner_kinds) ? raw.runner_kinds : [];
	if (!declared.includes("delegate") || new Set(declared).size !== declared.length || declared.some(kind => kind !== "agent" && kind !== "command" && kind !== "delegate")) {
		throw new Error("Version 12 requires valid runner_kinds including delegate");
	}
	if (kinds && (new Set(kinds).size !== declared.length || kinds.some(kind => !declared.includes(kind)))) throw new Error("runner_kinds do not match configured nodes");
	if (!delegateRecord(raw.runner_extensions) || Object.keys(raw.runner_extensions).length !== 1 || raw.runner_extensions.delegate_evidence !== 1) {
		throw new Error("Unsupported runner extension versions");
	}
}

export function tokenCount(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function checkDelegateEvidence(raw: unknown): void {
	const nullableString = (value: unknown) => value === null || (typeof value === "string" && value.length > 0);
	if (!delegateRecord(raw) || raw.version !== 1 || (raw.harness !== "claude" && raw.harness !== "codex" && raw.harness !== "antigravity") ||
		!nullableString(raw.cli_version) || !nullableString(raw.session_id) || (raw.error_class !== null && !isDelegateErrorClass(raw.error_class)) ||
		(raw.permission_posture !== "scoped" && raw.permission_posture !== "bypass") ||
		(raw.auth !== undefined && !DELEGATE_AUTH_MODES.some(mode => mode === raw.auth)) ||
		(raw.provider !== undefined && !DELEGATE_CLOUD_PROVIDERS.some(provider => provider === raw.provider)) ||
		(raw.auth !== undefined && raw.harness !== "claude") ||
		(raw.provider !== undefined && raw.auth !== "api_key") ||
		(raw.unbounded_external_effects !== undefined && (raw.unbounded_external_effects !== true || raw.permission_posture !== "bypass")) ||
		typeof raw.transcript_path !== "string" || isAbsolute(raw.transcript_path) || raw.transcript_path.split(/[\\/]/).some(part => !part || part === "." || part === "..") ||
		typeof raw.transcript_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(raw.transcript_sha256) || !delegateRecord(raw.usage)) {
		throw new Error("Unsupported or malformed delegate_evidence");
	}
	if ([raw.last_response, raw.provider_error].some(value => value !== undefined && (typeof value !== "string" || value.length > 4096))) {
		throw new Error("Malformed delegate failure evidence");
	}
	const usage = raw.usage;
	if (!nullableString(usage.model) || (usage.model === null ? usage.model_source !== null : usage.model_source !== "configured" && usage.model_source !== "reported") ||
		[usage.input_tokens, usage.cached_input_tokens, usage.cache_write_tokens, usage.output_tokens].some(value => value !== null && tokenCount(value) === null)) {
		throw new Error("Malformed delegate_evidence usage");
	}
}
