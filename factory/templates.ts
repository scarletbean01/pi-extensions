import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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

/** Materialize a fresh Factory draft from the bundled catalog for `projectCwd`. */
export function materializeTemplateDraft(
	name: string,
	options: { projectCwd: string },
): GenerateRequest {
	if (!hasBundledTemplate(name)) {
		throw new Error(`Unknown factory template ${JSON.stringify(name)}. Available templates: ${BUNDLED_TEMPLATE_NAMES.join(", ")}`);
	}
	return composeTemplateDraft(loadTemplateDraft(name), options);
}
