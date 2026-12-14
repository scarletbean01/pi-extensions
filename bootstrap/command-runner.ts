/** Thin compatibility wrapper for `kind: "command"` nodes running on the generic Node runner host. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildCommandEnv, commandNodeAdapter, sanitizeExcerptControlChars } from "./node-runner-command.ts";
import type { NodeRunnerDriverOptions } from "./node-runner-contract.ts";
import * as defaultHost from "./node-runner.ts";
import { parseWorkerConfig, readJson } from "./session-store.ts";

export { buildCommandEnv, sanitizeExcerptControlChars };
export type CommandDriverOptions = NodeRunnerDriverOptions;

const moduleQuery = new URL(import.meta.url).search;
const host = moduleQuery
	? (await import(`./node-runner.ts${moduleQuery}`) as typeof defaultHost)
	: defaultHost;

const COMMAND_ONLY_ADAPTERS = Object.freeze({
	command: commandNodeAdapter,
});

export function createCommandDriver(configPath: string, options: CommandDriverOptions = {}) {
	const config = parseWorkerConfig(readJson<unknown>(configPath));
	commandNodeAdapter.validateConfig(config);
	return host.createNodeRunnerDriver(configPath, options, COMMAND_ONLY_ADAPTERS);
}

export async function runCommandCli(configPath: string): Promise<void> {
	await host.runNodeRunnerCli(configPath, {}, COMMAND_ONLY_ADAPTERS);
}

const isDirectEntry = (() => {
	const script = process.argv[1];
	if (!script) return false;
	try { return import.meta.url === pathToFileURL(resolve(script)).href; }
	catch { return false; }
})();

if (isDirectEntry) {
	const flagIdx = process.argv.indexOf("--bootstrap-worker-config");
	const configPath = flagIdx >= 0 ? process.argv[flagIdx + 1] : undefined;
	if (!configPath) {
		console.error("Usage: command-runner.ts --bootstrap-worker-config <config.json>");
		process.exit(2);
	}
	await runCommandCli(configPath);
}
