import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DAEMON_EXIT_CODES,
	DaemonConnectionLostError,
	DaemonDownError,
	isBootstrapWorkerSession,
	probeDaemon,
	promptConfirmation,
	rawDaemonSocketPath,
	resolveDaemonSocketPath,
	resolveFactoryStatePath,
	runDaemonServe,
	sendDaemonRequest,
	type DaemonResponse,
	type DaemonStatusInfo,
} from "./daemon.ts";
import {
	formatStatusDetail,
	formatStatusList,
	readFactoryStatusDetail,
	readFactoryStatusList,
} from "./status.ts";
import { createViewerReader } from "./viewer/server.ts";

const BOOTSTRAP_EXTENSION_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bootstrap.ts");
const MAX_CONFIRM_REPROMPTS = 5;

function usage(): string {
	return [
		"Usage:",
		"  pi-factory status [<factory>] [--json] [--all]",
		"  pi-factory serve",
		"  pi-factory add <factory> [--yes]",
	].join("\n");
}

function writeMessages(messages: DaemonResponse["messages"], stream: NodeJS.WriteStream): void {
	for (const msg of messages) {
		if (msg.level === "error") stream.write(`${msg.text}\n`);
		else if (msg.level === "warning") process.stderr.write(`${msg.text}\n`);
	}
}

function formatCommandError(error: unknown): { code: number; message: string } {
	if (error instanceof DaemonDownError) {
		return { code: DAEMON_EXIT_CODES.daemonDown, message: error.message };
	}
	if (error instanceof DaemonConnectionLostError) {
		return { code: DAEMON_EXIT_CODES.connectionLost, message: error.message };
	}
	return { code: DAEMON_EXIT_CODES.error, message: error instanceof Error ? error.message : String(error) };
}

async function probeDaemonForStatus(env: NodeJS.ProcessEnv): Promise<DaemonStatusInfo> {
	let socketPath: string;
	try {
		socketPath = resolveDaemonSocketPath(env);
	} catch (error) {
		let fallback = "";
		try { fallback = rawDaemonSocketPath(env); } catch { /* ignore */ }
		return {
			running: false,
			socket_path: fallback,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	return probeDaemon(socketPath);
}

async function runStatus(rest: string[]): Promise<number> {
	let asJson = false;
	let showAll = false;
	let target: string | undefined;
	let positionalOnly = false;
	for (const arg of rest) {
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && arg === "--json") {
			asJson = true;
		} else if (!positionalOnly && arg === "--all") {
			showAll = true;
		} else if (!positionalOnly && (arg === "--help" || arg === "-h")) {
			process.stdout.write(`${usage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		} else if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		} else if (target === undefined) {
			target = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}

	const statePath = resolveFactoryStatePath(process.env);
	const daemon = await probeDaemonForStatus(process.env);
	const reader = createViewerReader({ statePath, env: process.env });
	if (target !== undefined) {
		if (showAll) {
			process.stderr.write(`--all cannot be combined with a factory target\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		const detail = readFactoryStatusDetail(reader, target, daemon);
		if (asJson) {
			process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
		} else {
			const width = process.stdout.isTTY && Number.isFinite(process.stdout.columns) && process.stdout.columns >= 40
				? process.stdout.columns
				: 100;
			process.stdout.write(`${formatStatusDetail(detail, width)}\n`);
		}
		return DAEMON_EXIT_CODES.ok;
	}
	const result = readFactoryStatusList(reader, daemon);
	if (asJson) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`${formatStatusList(result, { all: showAll })}\n`);
	}
	return DAEMON_EXIT_CODES.ok;
}

async function runConfirmedDaemonCommand(
	action: string,
	args: string[],
	yes: boolean,
): Promise<number> {
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write(`Refusing to run changing command "${action}" from inside a Bootstrap worker session.\n`);
		return DAEMON_EXIT_CODES.error;
	}
	const socketPath = resolveDaemonSocketPath(process.env);
	let res = await sendDaemonRequest(socketPath, {
		action,
		args,
		confirmed: false,
	});
	for (let attempt = 0; !res.ok && res.confirmation_required; attempt++) {
		const prompt = res.confirmation_required;
		if (yes) {
			if (attempt > 0) {
				process.stderr.write(`${prompt.title}\n${prompt.message}\n`);
				process.stderr.write("Target changed before confirmation completed; re-run with --yes to confirm the updated facts.\n");
				return DAEMON_EXIT_CODES.usage;
			}
			res = await sendDaemonRequest(socketPath, {
				action,
				args,
				confirmed: true,
				confirmation_digest: prompt.digest,
			});
			continue;
		}
		if (!process.stdin.isTTY || !process.stderr.isTTY) {
			process.stderr.write(`${prompt.title}\n${prompt.message}\n`);
			process.stderr.write("Confirmation required in non-interactive mode; re-run with --yes to confirm.\n");
			return DAEMON_EXIT_CODES.usage;
		}
		if (attempt >= MAX_CONFIRM_REPROMPTS) {
			process.stderr.write("Target kept changing during confirmation; aborting without making changes.\n");
			return DAEMON_EXIT_CODES.error;
		}
		if (attempt > 0) {
			process.stderr.write("The target changed since the previous prompt. Please review the updated facts:\n");
		}
		const accepted = await promptConfirmation(prompt);
		if (!accepted) {
			process.stderr.write("Cancelled; nothing changed.\n");
			return DAEMON_EXIT_CODES.error;
		}
		res = await sendDaemonRequest(socketPath, {
			action,
			args,
			confirmed: true,
			confirmation_digest: prompt.digest,
		});
	}
	if (!res.ok) {
		writeMessages(res.messages, process.stderr);
		process.stderr.write(`${res.error}\n`);
		return DAEMON_EXIT_CODES.error;
	}
	writeMessages(res.messages, process.stderr);
	if (res.data !== undefined) {
		process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
	} else if (res.messages.length > 0) {
		for (const msg of res.messages) {
			if (msg.level === "info") process.stdout.write(`${msg.text}\n`);
		}
	}
	return DAEMON_EXIT_CODES.ok;
}

async function runAdd(rest: string[]): Promise<number> {
	let yes = false;
	let target: string | undefined;
	let positionalOnly = false;
	for (const arg of rest) {
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && (arg === "--yes" || arg === "-y")) {
			yes = true;
		} else if (!positionalOnly && (arg === "--help" || arg === "-h")) {
			process.stdout.write(`${usage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		} else if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		} else if (target === undefined) {
			target = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (!target) {
		process.stderr.write(`Missing factory target\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	return runConfirmedDaemonCommand("add", [target], yes);
}

async function runServe(rest: string[]): Promise<number> {
	for (const arg of rest) {
		if (arg === "--help" || arg === "-h") {
			process.stdout.write(`${usage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		process.stderr.write(`Unexpected argument: ${arg}\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write("Refusing to start factory daemon from inside a Bootstrap worker session.\n");
		return DAEMON_EXIT_CODES.error;
	}
	return runDaemonServe({
		env: process.env,
		cwd: process.cwd(),
		bootstrapPath: BOOTSTRAP_EXTENSION_PATH,
	});
}

async function main(argv: string[]): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(`${usage()}\n`);
		return subcommand ? DAEMON_EXIT_CODES.ok : DAEMON_EXIT_CODES.usage;
	}
	if (subcommand === "status") return runStatus(rest);
	if (subcommand === "serve") return runServe(rest);
	if (subcommand === "add") return runAdd(rest);
	process.stderr.write(`Unknown subcommand: ${subcommand}\n${usage()}\n`);
	return DAEMON_EXIT_CODES.usage;
}

process.stdout.on("error", () => { /* ignore broken pipe */ });
process.stderr.on("error", () => { /* ignore broken pipe */ });

void (async () => {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		const { code, message } = formatCommandError(error);
		process.stderr.write(`${message}\n`);
		process.exitCode = code;
	}
})();
