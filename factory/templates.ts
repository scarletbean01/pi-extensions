import { readFileSync } from "node:fs";
import type { GenerateRequest } from "../bootstrap/lifecycle.ts";

export const BUNDLED_TEMPLATE_NAMES = ["review-droid"] as const;
export type BundledTemplateName = (typeof BUNDLED_TEMPLATE_NAMES)[number];

const BUNDLED_TEMPLATE_SET: ReadonlySet<string> = new Set(BUNDLED_TEMPLATE_NAMES);
const templateCache = new Map<BundledTemplateName, Omit<GenerateRequest, "project_cwd">>();

/** Return the ordered list of bundled Factory blueprint template names. */
export function listBundledTemplates(): string[] {
	return [...BUNDLED_TEMPLATE_NAMES];
}

/** Whether `name` matches an entry in the static bundled template catalog. */
export function hasBundledTemplate(name: string): name is BundledTemplateName {
	return BUNDLED_TEMPLATE_SET.has(name);
}

function loadTemplateDraft(name: BundledTemplateName): Omit<GenerateRequest, "project_cwd"> {
	let cached = templateCache.get(name);
	if (!cached) {
		const raw = readFileSync(new URL(`./templates/${name}.json`, import.meta.url), "utf8");
		cached = JSON.parse(raw) as Omit<GenerateRequest, "project_cwd">;
		templateCache.set(name, cached);
	}
	return structuredClone(cached);
}

/** Materialize a fresh Factory draft from the bundled catalog for `projectCwd`. */
export function materializeTemplateDraft(
	name: string,
	options: { projectCwd: string },
): GenerateRequest {
	if (!hasBundledTemplate(name)) {
		throw new Error(`Unknown factory template ${JSON.stringify(name)}. Available templates: ${BUNDLED_TEMPLATE_NAMES.join(", ")}`);
	}
	const draft = loadTemplateDraft(name);
	return {
		...draft,
		project_cwd: options.projectCwd,
	};
}
