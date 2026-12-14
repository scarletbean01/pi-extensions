/** Single generic registry mapping delegate harness names to pure adapters and preflight checks. */
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DelegateCapabilities, DelegateConfig } from "./delegate-config.ts";
import { checkClaudePreflight, claudeDelegateAdapter, CLAUDE_DELEGATE_CAPABILITIES, type ClaudePreflightResult } from "./delegate-claude.ts";
import { checkCodexPreflight, codexDelegateAdapter, CODEX_DELEGATE_CAPABILITIES, type CodexPreflightResult } from "./delegate-codex.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { executableOnPath } from "./host.ts";

export type DelegatePreflightResult = ClaudePreflightResult | CodexPreflightResult;

export interface DelegatePreflightProbeInput {
	env: NodeJS.ProcessEnv;
	binaryPath: string | undefined;
	versionOutput: string | undefined;
	storedAuthAvailable?: boolean;
}

export interface DelegateHarnessEntry {
	readonly binary: string;
	readonly adapter: NodeRunnerAdapter;
	readonly capabilities: DelegateCapabilities;
	detectStoredAuth?(env: NodeJS.ProcessEnv): boolean;
	checkPreflight(input: DelegatePreflightProbeInput): DelegatePreflightResult;
}

/**
 * Detect whether a nonempty, non-symlink regular file exists at `CODEX_HOME/auth.json`
 * (or `${HOME}/.codex/auth.json`). Never opens, reads, parses, hashes, or copies file contents.
 */
export function detectCodexStoredAuth(env: NodeJS.ProcessEnv): boolean {
	const codexHome = env.CODEX_HOME?.trim() || (env.HOME?.trim() ? join(env.HOME.trim(), ".codex") : "");
	if (!codexHome) return false;
	try {
		const stat = lstatSync(join(codexHome, "auth.json"));
		return !stat.isSymbolicLink() && stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

export const DELEGATE_HARNESS_REGISTRY: Readonly<Record<DelegateConfig["harness"], DelegateHarnessEntry>> = Object.freeze({
	claude: {
		binary: "claude",
		adapter: claudeDelegateAdapter,
		capabilities: CLAUDE_DELEGATE_CAPABILITIES,
		checkPreflight: checkClaudePreflight,
	},
	codex: {
		binary: "codex",
		adapter: codexDelegateAdapter,
		capabilities: CODEX_DELEGATE_CAPABILITIES,
		detectStoredAuth: detectCodexStoredAuth,
		checkPreflight: checkCodexPreflight,
	},
});

export const DELEGATE_HARNESS_CAPABILITIES: Readonly<Record<DelegateConfig["harness"], DelegateCapabilities>> = Object.freeze({
	claude: DELEGATE_HARNESS_REGISTRY.claude.capabilities,
	codex: DELEGATE_HARNESS_REGISTRY.codex.capabilities,
});

export function getDelegateHarnessEntry(harness: string | undefined): DelegateHarnessEntry | undefined {
	if (!harness || !Object.hasOwn(DELEGATE_HARNESS_REGISTRY, harness)) return undefined;
	return DELEGATE_HARNESS_REGISTRY[harness as DelegateConfig["harness"]];
}

export function probeDelegatePreflight(harness: DelegateConfig["harness"], env: NodeJS.ProcessEnv): DelegatePreflightResult {
	const entry = getDelegateHarnessEntry(harness);
	if (!entry) {
		return {
			ok: false,
			errorClass: "configuration",
			reason: `Delegate harness "${harness}" is not registered`,
		};
	}
	const binaryPath = executableOnPath(entry.binary, env);
	let versionOutput: string | undefined;
	if (binaryPath) {
		try {
			versionOutput = execFileSync(binaryPath, ["--version"], {
				encoding: "utf8",
				timeout: 5000,
				stdio: ["ignore", "pipe", "pipe"],
				env,
			}).trim();
		} catch {
			versionOutput = undefined;
		}
	}
	const storedAuthAvailable = entry.detectStoredAuth ? entry.detectStoredAuth(env) : false;
	return entry.checkPreflight({ env, binaryPath, versionOutput, storedAuthAvailable });
}
