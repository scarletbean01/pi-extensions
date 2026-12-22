// Shared per-agent model resolution utilities for bootstrap launches.

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isRecord, readConfigJson, STARTUP_EVIDENCE_MAX_BYTES } from "./session-store.ts";

export interface ResolvedModel {
	model: string;
	thinking?: string;
}

export interface IsolationPolicy {
	inheritExtensions: boolean;
	inheritMcp: boolean;
	/** Whether omitted `skills:` keeps every discovered ambient skill (`--no-skills` omitted). Defaults to `false`. */
	inheritSkills: boolean;
	/** Whether Pi loads repository context files (`AGENTS.md` / `CLAUDE.md`). Defaults to `true` (`--no-context-files` added when false). */
	contextFiles: boolean;
}

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Pi's supported thinking-level vocabulary. */
export function isThinkingLevel(value: unknown): value is string {
	return typeof value === "string" && THINKING_LEVELS.has(value);
}
const THINKING_CHOICES = [...THINKING_LEVELS].join(", ");
const FULL_MODEL_ID = /^[^\s/:]+\/[^\s/]+(?:\/[^\s/]+)*$/;

/** Load an optional bootstrap configuration shared by planning/widget readers using the symlink-safe guarded reader. */
export function readBootstrapConfig(path: string): Record<string, unknown> {
	const invalid = (reason: string) => new Error(`${path}: configuration file ${reason}`);
	let config: unknown;
	try {
		config = readConfigJson<unknown>(path, "configuration file", STARTUP_EVIDENCE_MAX_BYTES);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		if (error instanceof SyntaxError) throw invalid(`contains invalid JSON (${error.message})`);
		throw invalid(`could not be read (${(error as Error).message})`);
	}
	if (!isRecord(config)) throw invalid("must contain a JSON object");
	return config;
}

/** Look up the closest explicit boolean trust decision for `targetPath` or an ancestor in `trustMap`. */
export function closestTrustDecision(trustMap: Record<string, unknown>, targetPath: string): boolean | undefined {
	let current = resolve(targetPath);
	for (;;) {
		if (Object.prototype.hasOwnProperty.call(trustMap, current)) {
			const val = trustMap[current];
			if (typeof val !== "boolean") throw new Error(`Invalid trust decision for ${current} in trust.json`);
			return val;
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Determine whether `projectCwd` is trusted according to Pi's stored trust decision
 * (`<agentDir>/trust.json`) and fallback `defaultProjectTrust` (`<agentDir>/settings.json`).
 * Fails closed (`false`) when unreadable, malformed, `"never"`, `"ask"`, or undecided.
 */
export function isProjectTrustedInStore(projectCwd: string, agentDir: string): boolean {
	try {
		const trustPath = join(agentDir, "trust.json");
		let trustMap: Record<string, unknown> = {};
		if (existsSync(trustPath)) {
			const raw = readConfigJson<unknown>(trustPath, "trust store", STARTUP_EVIDENCE_MAX_BYTES);
			if (!isRecord(raw)) return false;
			trustMap = raw;
		}
		let canonicalCwd: string;
		try { canonicalCwd = realpathSync(projectCwd); } catch { canonicalCwd = resolve(projectCwd); }
		const resolvedCwd = resolve(projectCwd);
		const canonicalDecision = closestTrustDecision(trustMap, canonicalCwd);
		const resolvedDecision = resolvedCwd !== canonicalCwd ? closestTrustDecision(trustMap, resolvedCwd) : undefined;
		if (canonicalDecision === false || resolvedDecision === false) return false;
		if (typeof canonicalDecision === "boolean") return canonicalDecision;
		if (typeof resolvedDecision === "boolean") return resolvedDecision;

		const settingsPath = join(agentDir, "settings.json");
		if (!existsSync(settingsPath)) return false;
		const settings = readConfigJson<unknown>(settingsPath, "Pi settings", STARTUP_EVIDENCE_MAX_BYTES);
		return isRecord(settings) && settings.defaultProjectTrust === "always";
	} catch {
		return false;
	}
}

/** Validate the optional `isolation` object in `bootstrap.json` fail-closed. */
export function validateIsolationConfig(path: string, isolation: unknown): Partial<IsolationPolicy> {
	if (isolation === undefined) return {};
	if (!isRecord(isolation)) throw new Error(`${path}: "isolation" must be an object`);
	const resolved: Partial<IsolationPolicy> = {};
	for (const [key, value] of Object.entries(isolation)) {
		if (key !== "inheritExtensions" && key !== "inheritMcp" && key !== "inheritSkills" && key !== "contextFiles") {
			throw new Error(`${path}: "isolation.${key}" is not a recognized key`);
		}
		if (value !== undefined) {
			if (typeof value !== "boolean") {
				throw new Error(`${path}: "isolation.${key}" must be a boolean`);
			}
			resolved[key] = value;
		}
	}
	return resolved;
}

/** Validate the optional `commonExtensions` array in `bootstrap.json` fail-closed. */
export function validateCommonExtensionsConfig(path: string, value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && entry.trim() && !entry.includes("\0"))) {
		throw new Error(`${path}: "commonExtensions" must be an array of non-empty strings`);
	}
	return value as string[];
}

/**
 * Resolve per-node isolation policy in strict precedence order:
 * persona frontmatter -> project `bootstrap.json` -> global `bootstrap.json` -> built-in defaults (`false`, `false`, `false`, `contextFiles: true`).
 *
 * An explicit `skills:` field (empty or not) pins the persona's allowed skills: it wins over project/global
 * `isolation.inheritSkills` (resolving to `false`) but conflicts with persona `inherit_skills: true`, which fails closed.
 */
export function resolveIsolationPolicy(
	persona: { file: string; inherit_extensions?: boolean; inherit_mcp?: boolean; inherit_skills?: boolean; context_files?: boolean; allowedSkills?: string[]; frontmatterErrors?: Record<string, string> },
	projectIsolation: Partial<IsolationPolicy>,
	globalIsolation: Partial<IsolationPolicy>,
): IsolationPolicy {
	if (persona.frontmatterErrors?.inherit_extensions) throw new Error(persona.frontmatterErrors.inherit_extensions);
	if (persona.frontmatterErrors?.inherit_mcp) throw new Error(persona.frontmatterErrors.inherit_mcp);
	if (persona.frontmatterErrors?.inherit_skills) throw new Error(persona.frontmatterErrors.inherit_skills);
	if (persona.frontmatterErrors?.context_files) throw new Error(persona.frontmatterErrors.context_files);
	if (persona.inherit_extensions !== undefined && typeof persona.inherit_extensions !== "boolean") {
		throw new Error(`${persona.file} ("inherit_extensions"): expected a boolean`);
	}
	if (persona.inherit_mcp !== undefined && typeof persona.inherit_mcp !== "boolean") {
		throw new Error(`${persona.file} ("inherit_mcp"): expected a boolean`);
	}
	if (persona.inherit_skills !== undefined && typeof persona.inherit_skills !== "boolean") {
		throw new Error(`${persona.file} ("inherit_skills"): expected a boolean`);
	}
	if (persona.context_files !== undefined && typeof persona.context_files !== "boolean") {
		throw new Error(`${persona.file} ("context_files"): expected a boolean`);
	}
	if (persona.inherit_skills === true && persona.allowedSkills !== undefined) {
		throw new Error(`${persona.file} ("skills", "inherit_skills"): an explicit \`skills:\` field cannot be combined with \`inherit_skills: true\`; remove one of them.`);
	}
	return {
		inheritExtensions: persona.inherit_extensions ?? projectIsolation.inheritExtensions ?? globalIsolation.inheritExtensions ?? false,
		inheritMcp: persona.inherit_mcp ?? projectIsolation.inheritMcp ?? globalIsolation.inheritMcp ?? false,
		inheritSkills: persona.allowedSkills !== undefined
			? false
			: persona.inherit_skills ?? projectIsolation.inheritSkills ?? globalIsolation.inheritSkills ?? false,
		contextFiles: persona.context_files ?? projectIsolation.contextFiles ?? globalIsolation.contextFiles ?? true,
	};
}

/** The skill allowlist a launched agent receives: its declared list, else none unless skill inheritance resolved to `true` (`undefined` means unrestricted). */
export function effectiveAllowedSkills(declared: string[] | undefined, isolation: Pick<IsolationPolicy, "inheritSkills">): string[] | undefined {
	return declared ?? (isolation.inheritSkills ? undefined : []);
}

/** Read and validate one optional alias file, normalizing alias names to lowercase. */
export function readModelAliases(path: string, config = readBootstrapConfig(path)): Map<string, ResolvedModel> {
	const invalid = (key: string, reason: string) => new Error(`${path}: "${key}" ${reason}`);
	const aliases = new Map<string, ResolvedModel>();
	if (config.modelAliases === undefined) return aliases;
	if (!isRecord(config.modelAliases)) throw invalid("modelAliases", "must be an object");

	for (const [name, alias] of Object.entries(config.modelAliases)) {
		const key = `modelAliases.${name}`;
		const normalized = name.toLowerCase();
		if (aliases.has(normalized)) throw invalid(key, "duplicates another alias (names are case-insensitive)");
		if (!isRecord(alias)) throw invalid(key, "must be an object");
		const { model, thinking } = alias;
		if (typeof model !== "string" || !FULL_MODEL_ID.test(model)) throw invalid(`${key}.model`, "must be a full provider/model ID");
		if (thinking !== undefined && !isThinkingLevel(thinking)) {
			throw invalid(`${key}.thinking`, `must be one of ${THINKING_CHOICES}`);
		}
		aliases.set(normalized, { model, thinking });
	}
	return aliases;
}

/** Split an optional `:thinking` suffix (as accepted by `pi --model`) from a model spec. */
export function splitModelSpec(spec: string): { model: string; thinking?: string } {
	const index = spec.lastIndexOf(":");
	if (index > 0 && THINKING_LEVELS.has(spec.slice(index + 1).toLowerCase())) return { model: spec.slice(0, index), thinking: spec.slice(index + 1) };
	return { model: spec };
}

/**
 * Whether the model Pi actually selected satisfies the planned spec.
 * Ignores a thinking suffix and accepts a dated snapshot of an undated ID
 * (`claude-haiku-4-5` → `claude-haiku-4-5-20251001`); anything else is a mismatch.
 */
export function modelMatches(expected: string, actual: string): boolean {
	const want = splitModelSpec(expected).model.toLowerCase();
	const got = actual.toLowerCase();
	return got === want || new RegExp(`^${want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{8}$`).test(got);
}

/** Resolve the persona's model and thinking level, inheriting the session model when omitted. */
export function resolveModel(
	persona: { name: string; file: string; model?: string; thinking?: string },
	ctxModel: { provider: string; id: string } | undefined,
	aliases: ReadonlyMap<string, ResolvedModel>,
): ResolvedModel {
	if (persona.thinking !== undefined && !isThinkingLevel(persona.thinking)) {
		throw new Error(`${persona.file} ("thinking"): expected one of ${THINKING_CHOICES}, got "${persona.thinking}".`);
	}
	const raw = persona.model?.trim();
	if (raw) {
		const { model, thinking: suffix } = splitModelSpec(raw);
		const colon = raw.lastIndexOf(":");
		if (!model.includes("/") && colon >= 0 && suffix === undefined) {
			throw new Error(`${persona.file} ("model"): expected a thinking suffix of ${THINKING_CHOICES}, got "${raw.slice(colon + 1)}".`);
		}
		const thinking = suffix?.toLowerCase() ?? persona.thinking;
		if (model.includes("/")) return { model, thinking };
		const aliased = aliases.get(model.toLowerCase());
		if (aliased) return { model: aliased.model, thinking: thinking ?? aliased.thinking };
		// A typo in an explicit model choice must not silently select another model.
		throw new Error(`${persona.file} ("model"): Unknown model alias "${raw}". Define it in bootstrap.json or use a full provider/model ID.`);
	}
	if (ctxModel) return { model: `${ctxModel.provider}/${ctxModel.id}`, thinking: persona.thinking };
	throw new Error(`${persona.file}: "model" is missing for persona "${persona.name}" and there is no session model to inherit.`);
}
