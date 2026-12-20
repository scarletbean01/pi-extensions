import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { piAgentDir } from "../bootstrap/bootstrap-utils.ts";
import type { GenerateRequest, InlinePersona, RequestedAgent } from "../bootstrap/planning.ts";

export const BUNDLED_TEMPLATE_NAMES = ["review-droid", "code-droid-fast", "code-droid-verified"] as const;
export type BundledTemplateName = (typeof BUNDLED_TEMPLATE_NAMES)[number];

const BUNDLED_TEMPLATE_SET: ReadonlySet<string> = new Set(BUNDLED_TEMPLATE_NAMES);
const PROTECTED_TEST_GATE_PATH = fileURLToPath(new URL("./protected-test-gate.ts", import.meta.url));
const SHARED_CODE_DROID_PATH = new URL("./templates/shared-code-droid.json", import.meta.url);

interface SharedCodeDroidFragment {
	personas: Record<string, InlinePersona>;
	nodes: Record<string, RequestedAgent>;
}

export type TemplateAgentInput = RequestedAgent | ({ $shared: string } & Partial<RequestedAgent>);
export type TemplateDraftInput = Omit<GenerateRequest, "project_cwd" | "agents"> & {
	agents: TemplateAgentInput[];
};

const templateCache = new Map<BundledTemplateName, TemplateDraftInput>();
let sharedFragmentCache: SharedCodeDroidFragment | undefined;

/** Return the ordered list of bundled Factory blueprint template names. */
export function listBundledTemplates(): string[] {
	return [...BUNDLED_TEMPLATE_NAMES];
}

/** Whether `name` matches an entry in the static bundled template catalog. */
export function hasBundledTemplate(name: string): name is BundledTemplateName {
	return BUNDLED_TEMPLATE_SET.has(name);
}

function loadSharedFragment(): SharedCodeDroidFragment {
	if (!sharedFragmentCache) {
		sharedFragmentCache = JSON.parse(readFileSync(SHARED_CODE_DROID_PATH, "utf8")) as SharedCodeDroidFragment;
	}
	return sharedFragmentCache;
}

function resolveCommandArgPlaceholders(agent: RequestedAgent): RequestedAgent {
	if (agent.kind !== "command" || !Array.isArray(agent.args)) return agent;
	return {
		...agent,
		args: agent.args.map(arg => arg === "__PROTECTED_TEST_GATE__" ? PROTECTED_TEST_GATE_PATH : arg),
	};
}

/** Compose a template draft input by expanding `$shared` node/persona references and resolving gate script paths. */
export function composeTemplateDraft(
	template: TemplateDraftInput,
	options: { projectCwd: string },
): GenerateRequest {
	const cloned = structuredClone(template);
	const shared = loadSharedFragment();
	const personas: Record<string, InlinePersona> = { ...(cloned.personas ?? {}) };
	const agents: RequestedAgent[] = cloned.agents.map(entry => {
		if ("$shared" in entry && typeof entry.$shared === "string") {
			const { $shared: refName, ...overrides } = entry;
			const baseNode = Object.hasOwn(shared.nodes, refName) ? shared.nodes[refName] : undefined;
			if (!baseNode) {
				throw new Error(`Unknown shared template fragment ${JSON.stringify(refName)}`);
			}
			const merged = resolveCommandArgPlaceholders({
				...structuredClone(baseNode),
				...overrides,
			});
			const personaKey = merged.persona;
			if (personaKey && Object.hasOwn(shared.personas, personaKey) && !Object.hasOwn(personas, personaKey)) {
				personas[personaKey] = structuredClone(shared.personas[personaKey]!);
			}
			return merged;
		}
		return resolveCommandArgPlaceholders(entry as RequestedAgent);
	});
	return {
		...cloned,
		...(Object.keys(personas).length > 0 ? { personas } : {}),
		agents,
		project_cwd: options.projectCwd,
	};
}

function loadTemplateDraft(name: BundledTemplateName): TemplateDraftInput {
	let cached = templateCache.get(name);
	if (!cached) {
		const raw = readFileSync(new URL(`./templates/${name}.json`, import.meta.url), "utf8");
		cached = JSON.parse(raw) as TemplateDraftInput;
		templateCache.set(name, cached);
	}
	return cached;
}

/** Where a Factory blueprint comes from. A more local source shadows a less local one of the same name. */
export type TemplateSource = "project" | "global" | "bundled";

/** Which folders blueprints are searched in. `agentDir` defaults to the Pi agent directory. */
export interface TemplateLocations {
	projectCwd: string;
	agentDir?: string;
}

export interface TemplateEntry {
	name: string;
	source: TemplateSource;
}

export interface MaterializedTemplate {
	name: string;
	source: TemplateSource;
	/** Absolute file path for user blueprints; absent for bundled ones. */
	path?: string;
	draft: GenerateRequest;
}

/** Largest user blueprint file the loader will read. */
export const MAX_USER_TEMPLATE_BYTES = 256 * 1024;

const TEMPLATE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

function userTemplateDirs(locations: TemplateLocations): Array<{ source: "project" | "global"; dir: string }> {
	return [
		{ source: "project", dir: join(locations.projectCwd, ".pi", "factory", "templates") },
		{ source: "global", dir: join(locations.agentDir ?? piAgentDir(), "factory", "templates") },
	];
}

/**
 * A project templates folder is repository-supplied, so it must resolve inside the project; a symlink that
 * leaves the project would load blueprints from elsewhere under a "project" label. The global folder is the
 * operator's own and may be symlinked (for example by a dotfiles manager).
 */
function projectDirEscapes(dir: string, projectCwd: string): boolean {
	try {
		const root = realpathSync(projectCwd);
		const real = realpathSync(dir);
		return real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep);
	} catch {
		return false;
	}
}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function listUserTemplateNames(dir: string): string[] {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const names: string[] = [];
	for (const entry of entries) {
		// A Dirent does not follow symlinks, so isFile() is false for a symlink and for a directory.
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const name = entry.name.slice(0, -".json".length);
		if (!TEMPLATE_NAME_PATTERN.test(name)) continue;
		try {
			if (lstatSync(join(dir, entry.name)).size > MAX_USER_TEMPLATE_BYTES) continue;
		} catch {
			continue;
		}
		names.push(name);
	}
	return names.sort();
}

/**
 * List every available Factory blueprint, each name once, in precedence order: project, global, then bundled.
 * Names come from filenames only; no user file is parsed here.
 */
export function listTemplates(locations: TemplateLocations): TemplateEntry[] {
	const seen = new Set<string>();
	const entries: TemplateEntry[] = [];
	const add = (name: string, source: TemplateSource) => {
		if (seen.has(name)) return;
		seen.add(name);
		entries.push({ name, source });
	};
	for (const { source, dir } of userTemplateDirs(locations)) {
		if (source === "project" && projectDirEscapes(dir, locations.projectCwd)) continue;
		for (const name of listUserTemplateNames(dir)) add(name, source);
	}
	for (const name of BUNDLED_TEMPLATE_NAMES) add(name, "bundled");
	return entries;
}

/**
 * Read one user blueprint through a single descriptor, so the regular-file and size checks apply to the bytes actually read.
 * `O_NONBLOCK` keeps opening a FIFO from blocking the process; the `fstat` check then rejects it.
 */
function readUserTemplate(name: string, path: string, options: { projectCwd: string }): MaterializedTemplate["draft"] | undefined {
	const label = `Factory template ${JSON.stringify(name)} at ${path}`;
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (isMissing(error)) return undefined;
		if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new Error(`${label} must be a regular file, not a symlink or directory`);
		throw new Error(`Cannot read ${label}: ${(error as Error).message}`);
	}
	let text: string;
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${label} must be a regular file, not a symlink or directory`);
		const buffer = Buffer.alloc(MAX_USER_TEMPLATE_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const read = readSync(fd, buffer, length, buffer.length - length, length);
			if (read === 0) break;
			length += read;
		}
		if (length > MAX_USER_TEMPLATE_BYTES) throw new Error(`${label} is larger than ${MAX_USER_TEMPLATE_BYTES} bytes`);
		text = buffer.toString("utf8", 0, length);
	} finally {
		closeSync(fd);
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Array.isArray((parsed as { agents?: unknown }).agents)) {
			throw new Error('expected a JSON object with an "agents" array');
		}
		const agents = (parsed as { agents: unknown[] }).agents;
		agents.forEach((agent, index) => {
			if (typeof agent !== "object" || agent === null || Array.isArray(agent)) throw new Error(`agents[${index}] must be an object`);
		});
		return composeTemplateDraft(parsed as TemplateDraftInput, options);
	} catch (error) {
		throw new Error(`Invalid factory template ${JSON.stringify(name)} at ${path}: ${(error as Error).message}`);
	}
}

/**
 * Materialize a fresh Factory draft by blueprint name for `projectCwd`, searching the project folder,
 * the global folder, then the bundled catalog. User files are read from disk on every call.
 */
export function materializeTemplate(name: string, locations: TemplateLocations): MaterializedTemplate {
	if (!TEMPLATE_NAME_PATTERN.test(name)) {
		throw new Error(`Invalid factory template name ${JSON.stringify(name)}: use lowercase letters, digits, ".", "_" and "-", starting with a letter or digit. Available templates: ${listTemplates(locations).map(entry => entry.name).join(", ")}`);
	}
	const ignored: string[] = [];
	for (const { source, dir } of userTemplateDirs(locations)) {
		if (source === "project" && projectDirEscapes(dir, locations.projectCwd)) {
			ignored.push(dir);
			continue;
		}
		const path = join(dir, `${name}.json`);
		const draft = readUserTemplate(name, path, { projectCwd: locations.projectCwd });
		if (draft) return { name, source, path, draft };
	}
	if (hasBundledTemplate(name)) {
		return { name, source: "bundled", draft: composeTemplateDraft(loadTemplateDraft(name), { projectCwd: locations.projectCwd }) };
	}
	const available = listTemplates(locations).map(entry => entry.name).join(", ");
	const searched = [...userTemplateDirs(locations).map(entry => entry.dir), "the bundled catalog"].join(", ");
	const skipped = ignored.map(dir => ` Ignored ${dir}: it resolves outside the project.`).join("");
	throw new Error(`Unknown factory template ${JSON.stringify(name)}. Available templates: ${available}. Searched: ${searched}.${skipped}`);
}

/** Materialize a fresh Factory draft from the bundled catalog only; user blueprints are reached through `materializeTemplate`. */
export function materializeTemplateDraft(
	name: string,
	options: { projectCwd: string },
): GenerateRequest {
	if (!hasBundledTemplate(name)) {
		throw new Error(`Unknown factory template ${JSON.stringify(name)}. Available templates: ${BUNDLED_TEMPLATE_NAMES.join(", ")}`);
	}
	return composeTemplateDraft(loadTemplateDraft(name), options);
}
