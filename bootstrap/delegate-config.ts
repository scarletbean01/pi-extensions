import type { NodeRunnerCapabilities } from "./node-runner-contract.ts";
import { delegateRecord as isRecord } from "./delegate-evidence.ts";

export type DelegateHarness = "claude" | "codex" | "antigravity";

export const DELEGATE_AUTH_MODES = ["subscription", "api_key"] as const;
export type DelegateAuthMode = (typeof DELEGATE_AUTH_MODES)[number];

export interface DelegateConfig {
	harness: DelegateHarness;
	model?: string;
	effort?: string;
	permission_posture: "scoped" | "bypass";
	/**
	 * Auth mode (Claude only). Authoring always writes the resolved value; a frozen config that predates the setting
	 * stays as written with the field absent, and `resolveDelegateAuth` reads that as `api_key`.
	 */
	auth?: DelegateAuthMode;
	revision: "fresh" | "resume";
	inactivity_s: number;
	args?: string[];
	extra_flags?: string[];
	passthrough_env?: string[];
}

export interface DelegateCapabilities extends NodeRunnerCapabilities {
	readonly native_schema_output: boolean;
}

type CapabilityRegistry = Readonly<Record<DelegateHarness, DelegateCapabilities>>;

/** Explicit static production capabilities for Claude Code headless adapter. */
export const CLAUDE_DELEGATE_CAPABILITIES: DelegateCapabilities = Object.freeze({
	launch_mode: "headless_process",
	local_checkout_access: "exclusive_or_shared",
	loop_revision_mode: "resumable_session",
	steering_notes: true,
	direction_requests: false,
	token_telemetry: true,
	decision_verdicts: true,
	external_effects: "bounded_local",
	completion_channel: "stdout_stream",
	native_schema_output: true,
	direct_coms_handoff: true,
});

/** Explicit static production capabilities for Codex CLI headless adapter. */
export const CODEX_DELEGATE_CAPABILITIES: DelegateCapabilities = Object.freeze({
	launch_mode: "headless_process",
	local_checkout_access: "exclusive_or_shared",
	loop_revision_mode: "resumable_session",
	steering_notes: true,
	direction_requests: false,
	token_telemetry: true,
	decision_verdicts: true,
	external_effects: "bounded_local",
	completion_channel: "stdout_stream",
	native_schema_output: true,
	direct_coms_handoff: true,
});

/** Explicit static production capabilities for Antigravity CLI headless adapter.
 * Verified live against `agy` 1.6.1 (`--json-schema` structured_output and `--conversation` resume smoke).
 */
export const ANTIGRAVITY_DELEGATE_CAPABILITIES: DelegateCapabilities = Object.freeze({
	launch_mode: "headless_process",
	local_checkout_access: "exclusive_or_shared",
	loop_revision_mode: "resumable_session",
	steering_notes: true,
	direction_requests: false,
	token_telemetry: true,
	decision_verdicts: true,
	external_effects: "bounded_local",
	completion_channel: "stdout_stream",
	native_schema_output: true,
	direct_coms_handoff: true,
});

export const DELEGATE_CAPABILITIES: CapabilityRegistry = Object.freeze({
	claude: CLAUDE_DELEGATE_CAPABILITIES,
	codex: CODEX_DELEGATE_CAPABILITIES,
	antigravity: ANTIGRAVITY_DELEGATE_CAPABILITIES,
});

export interface DelegatePlanOptions {
	capabilities?: CapabilityRegistry;
	steeringTargets?: readonly string[];
	/** Authoring surface: which plan-only settings are allowed. */
	source?: "plan_file" | "dispatcher";
	/**
	 * Provenance of the config. `authored` (new declarations and direct-run plans) resolves a missing Claude `auth` to
	 * `subscription`. `frozen` (the default: retained definitions, persisted worker configs, adapter re-validation)
	 * leaves a missing `auth` as written so its digest and fingerprint do not change; it reads as `api_key`.
	 */
	provenance?: "authored" | "frozen";
}

/** The Auth mode a delegate runs under: its stored value, or `api_key` for a Claude config that predates the setting. */
export function resolveDelegateAuth(config: Pick<DelegateConfig, "harness" | "auth">): DelegateAuthMode | undefined {
	return config.auth ?? (config.harness === "claude" ? "api_key" : undefined);
}

const PLAN_ONLY_SETTINGS = ["args", "extra_flags", "passthrough_env"] as const;
const CONFIG_SETTINGS = new Set(["harness", "model", "effort", "permission_posture", "auth", "revision", "inactivity_s", ...PLAN_ONLY_SETTINGS]);

export function normalizeDelegateConfig(
	raw: unknown,
	nodeId: string,
	uses: { intervention: boolean; decision: boolean; parent: boolean },
	options: DelegatePlanOptions,
): DelegateConfig {
	const label = `Node ${nodeId}: delegate`;
	if (!isRecord(raw)) throw new Error(`${label} config must be an object`);
	for (const field of Object.keys(raw)) {
		if (!CONFIG_SETTINGS.has(field)) throw new Error(`${label} has unknown setting "${field}"`);
	}
	if (options.source !== "plan_file") {
		for (const field of PLAN_ONLY_SETTINGS) {
			if (Object.hasOwn(raw, field)) throw new Error(`${label} [delegate_dispatcher_setting]: ${field} is plan-file or blueprint only`);
		}
	}
	const registry = options.capabilities ?? DELEGATE_CAPABILITIES;
	const harness = raw.harness;
	if (typeof harness !== "string" || !Object.hasOwn(registry, harness)) {
		throw new Error(`${label}.harness must be one of ${Object.keys(registry).join(", ")}`);
	}
	const selected = harness as DelegateHarness;
	const caps = registry[selected];
	const permission_posture = raw.permission_posture === undefined ? "scoped" : raw.permission_posture;
	if (permission_posture !== "scoped" && permission_posture !== "bypass") throw new Error(`${label}.permission_posture must be scoped or bypass`);
	const auth = raw.auth;
	if (auth !== undefined) {
		if (!DELEGATE_AUTH_MODES.includes(auth as DelegateAuthMode)) throw new Error(`${label}.auth must be one of ${DELEGATE_AUTH_MODES.join(", ")}`);
		if (selected !== "claude") throw new Error(`${label}.auth is only supported for the claude harness`);
	}
	const revision = raw.revision === undefined ? "fresh" : raw.revision;
	if (revision !== "fresh" && revision !== "resume") throw new Error(`${label}.revision must be fresh or resume`);
	const inactivity_s = raw.inactivity_s === undefined ? 600 : raw.inactivity_s;
	if (typeof inactivity_s !== "number" || !Number.isSafeInteger(inactivity_s) || inactivity_s < 1) throw new Error(`${label}.inactivity_s must be a positive integer`);
	// Node timers only accept delays up to 2^31 - 1 milliseconds.
	if (inactivity_s > 2_147_483) throw new Error(`${label}.inactivity_s must be at most 2147483 seconds`);
	if (uses.parent) throw new Error(`${label} [leaf-only]: cannot declare delegation as a hierarchical Parent node`);
	if (uses.intervention && !caps.direction_requests) throw new Error(`${label} [direction_requests]: adapter does not support intervention`);
	if (uses.decision && (!caps.decision_verdicts || !caps.native_schema_output)) throw new Error(`${label} [native_schema_output]: a Decision node needs native schema-enforced verdicts`);
	if (revision === "resume" && caps.loop_revision_mode !== "resumable_session") throw new Error(`${label} [resumable_session]: adapter does not support revision resume`);
	if (options.steeringTargets?.some(target => target.trim().toLowerCase() === nodeId.toLowerCase()) && !caps.steering_notes) {
		throw new Error(`${label} [steering_notes]: adapter does not support Steering notes`);
	}
	const config: DelegateConfig = { harness: selected, permission_posture, revision, inactivity_s };
	if (auth !== undefined) config.auth = auth as DelegateAuthMode;
	else if (selected === "claude" && options.provenance === "authored") config.auth = "subscription";
	for (const field of ["model", "effort"] as const) {
		const value = raw[field];
		if (value === undefined) continue;
		if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${label}.${field} must be a non-empty string`);
		config[field] = value.trim();
	}
	for (const field of PLAN_ONLY_SETTINGS) {
		const value = raw[field];
		if (value === undefined) continue;
		if (!Array.isArray(value) || !value.every((entry: unknown): entry is string => typeof entry === "string" && !entry.includes("\0"))) {
			throw new Error(`${label}.${field} must be an array of strings without NUL bytes`);
		}
		config[field] = [...value];
	}
	if (config.passthrough_env?.some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) throw new Error(`${label}.passthrough_env must contain environment variable names`);
	assertDelegateCredentialPolicy(config, nodeId);
	return config;
}

/** Check the effective settings again at invocation, independently of the adapter. */
export function assertDelegateCredentialPolicy(config: DelegateConfig, nodeId: string): void {
	if (config.permission_posture === "bypass" && config.passthrough_env?.length) {
		throw new Error(`Node ${nodeId}: delegate [bypass_with_passthrough_env]: bypass cannot be combined with additional pass-through environment variables`);
	}
}
