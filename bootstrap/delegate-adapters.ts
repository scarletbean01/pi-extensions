/** Single generic registry mapping delegate harness names to pure adapters and preflight checks. */
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DelegateCapabilities, DelegateConfig } from "./delegate-config.ts";
import { checkAntigravityPreflight, antigravityDelegateAdapter, ANTIGRAVITY_DELEGATE_CAPABILITIES, type AntigravityPreflightResult } from "./delegate-antigravity.ts";
import { checkClaudePreflight, claudeDelegateAdapter, CLAUDE_DELEGATE_CAPABILITIES, type ClaudePreflightResult } from "./delegate-claude.ts";
import { checkCodexPreflight, codexDelegateAdapter, CODEX_DELEGATE_CAPABILITIES, type CodexPreflightResult } from "./delegate-codex.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { executableOnPath } from "./host.ts";

export type DelegatePreflightResult = ClaudePreflightResult | CodexPreflightResult | AntigravityPreflightResult;

export interface DelegatePreflightProbeInput {
	env: NodeJS.ProcessEnv;
	binaryPath: string | undefined;
	versionOutput: string | undefined;
	storedAuthAvailable?: boolean;
	authStatusOk?: boolean;
}

export interface DelegateHarnessEntry {
	readonly binary: string;
	readonly adapter: NodeRunnerAdapter;
	readonly capabilities: DelegateCapabilities;
	readonly scrubProbeEnv?: boolean;
	detectStoredAuth?(env: NodeJS.ProcessEnv): boolean;
	probeAuthStatus?(binaryPath: string, env: NodeJS.ProcessEnv): boolean;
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

function probeAntigravityAuthStatus(binaryPath: string, env: NodeJS.ProcessEnv): boolean {
	if (typeof env.HOME !== "string" || !env.HOME.trim()) return false;
	try {
		execFileSync(binaryPath, ["login", "--status"], {
			encoding: "utf8",
			timeout: 5000,
			stdio: ["ignore", "pipe", "pipe"],
			env: { PATH: env.PATH ?? "", HOME: env.HOME },
		});
		return true;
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
	antigravity: {
		binary: "agy",
		adapter: antigravityDelegateAdapter,
		capabilities: ANTIGRAVITY_DELEGATE_CAPABILITIES,
		scrubProbeEnv: true,
		probeAuthStatus: probeAntigravityAuthStatus,
		checkPreflight: checkAntigravityPreflight,
	},
});

export const DELEGATE_HARNESS_CAPABILITIES: Readonly<Record<DelegateConfig["harness"], DelegateCapabilities>> = Object.freeze({
	claude: DELEGATE_HARNESS_REGISTRY.claude.capabilities,
	codex: DELEGATE_HARNESS_REGISTRY.codex.capabilities,
	antigravity: DELEGATE_HARNESS_REGISTRY.antigravity.capabilities,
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
	const probeEnv: NodeJS.ProcessEnv = entry.scrubProbeEnv
		? { PATH: env.PATH ?? "", ...(env.HOME !== undefined ? { HOME: env.HOME } : {}) }
		: env;
	let versionOutput: string | undefined;
	if (binaryPath) {
		try {
			versionOutput = execFileSync(binaryPath, ["--version"], {
				encoding: "utf8",
				timeout: 5000,
				stdio: ["ignore", "pipe", "pipe"],
				env: probeEnv,
			}).trim();
		} catch {
			versionOutput = undefined;
		}
	}
	const storedAuthAvailable = entry.detectStoredAuth ? entry.detectStoredAuth(env) : false;
	const authStatusOk = binaryPath && entry.probeAuthStatus ? entry.probeAuthStatus(binaryPath, env) : undefined;
	return entry.checkPreflight({ env, binaryPath, versionOutput, storedAuthAvailable, authStatusOk });
}
