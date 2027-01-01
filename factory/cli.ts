import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isInputFinal } from "../bootstrap/factory-records.ts";
import { clipGraphText, renderGraph } from "../bootstrap/graph-view.ts";
import { dirname, resolve } from "node:path";
import { setTimeout as delay, setImmediate as yieldToSignals } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import {
	DAEMON_EXIT_CODES,
	DEFAULT_RETRY_REQUEST_TIMEOUT_MS,
	DaemonConnectionLostError,
	DaemonDownError,
	isBootstrapWorkerSession,
	probeDaemon,
	promptChoice,
	promptConfirmation,
	rawDaemonSocketPath,
	resolveDaemonSocketPath,
	resolveFactoryStatePath,
	runDaemonServe,
	sendDaemonRequest,
	type DaemonAdvanceErrorPhase,
	type DaemonRequest,
	type DaemonResponse,
	type DaemonStatusInfo,
} from "./daemon.ts";
import {
	advanceErrorPhasesByFactoryId,
	FactoryStatusNotFoundError,
	formatAdvanceErrorLines,
	formatAdvanceErrorMarker,
	formatAttentionLines,
	formatDaemonStatusLine,
	formatFactoryEndedWord,
	formatFactoryStateLabel,
	formatLastRunLine,
	formatLastRunShortWord,
	formatNodeLine,
	isLastRunSummary,
	lastRunMatchesSummaryRun,
	liveGraphToViewModel,
	formatStatusDetail,
	formatStatusList,
	formatTakeoverFailureLines,
	readFactoryStatusDetail,
	readFactoryStatusList,
	type StatusDetailResult,
	type StatusFactoryRow,
	type StatusListResult,
	stripTerminalControl,
	takeoverRefusedFactoryIds,
} from "./status.ts";
import {
	changeService,
	describeServiceChange,
	formatDaemonStartAdvice,
	SERVICE_ENABLE_COMMAND,
	SERVICE_INSTALL_COMMAND,
} from "./service.ts";
import { runRunCommand } from "./run.ts";
import { getFactoryViewerStatus, startFactoryViewer, stopFactoryViewer } from "./viewer-command.ts";
import { createViewerReader } from "./viewer/server.ts";
import { formatDiscardFactoryChoice, formatRemovableInputChoice, isDiscardChoices } from "./queue.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BOOTSTRAP_EXTENSION_PATH = resolve(REPO_ROOT, "bootstrap.ts");
const MAX_CONFIRM_REPROMPTS = 5;

function usage(): string {
	return [
		"Usage:",
		"  pi-factory status [<factory>] [--json] [--all]",
		"  pi-factory monitor [<factory>] [--interval <seconds>] [--all]",
		"  pi-factory serve [--service]",
		"  pi-factory viewer [status | stop]",
		"  pi-factory install [--yes]",
		"  pi-factory uninstall [--yes]",
		"  pi-factory apply <file> [--force] [--yes]",
		"  pi-factory add <factory> [--yes]",
		"  pi-factory remove <factory> [--yes]",
		"  pi-factory stop <factory> [--yes]",
		"  pi-factory resume <factory>",
		"  pi-factory cancel <factory> [--yes]",
		"  pi-factory discard [<factory> [<input-id>]] [--yes]",
		"    Without <input-id>, discard shows a numbered list and needs a terminal.",
		"  pi-factory retry <factory> <input-id> <previous-attempt-id> [--yes]",
		"  pi-factory submit <factory> [reference] [--file <path>] [--reference <ref>] [--json]",
		"  pi-factory run <factory> [--file <path|->] [--reference <ref>] [--takeover] [--timeout <seconds>] [--json]",
		"  pi-factory respond <factory> <request-id> (<choice-id> | --decline) [--guidance <text>] [--file <path|->] [--yes]",
		"    For respond, --file - requires --yes.",
		"  pi-factory clear <factory> --reason <text> --evidence <text> --acknowledge-unknown-effects [--yes]",
	].join("\n");
}

function safeCommandText(text: string): string {
	return text.split("\n").map(stripTerminalControl).join("\n");
}

function writeMessages(messages: DaemonResponse["messages"], stream: NodeJS.WriteStream, display = (text: string) => text): void {
	for (const msg of messages) {
		if (msg.level === "error") stream.write(`${display(msg.text)}\n`);
		else if (msg.level === "warning") process.stderr.write(`${display(msg.text)}\n`);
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

async function probeDaemonForStatus(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DaemonStatusInfo> {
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
	return probeDaemon(socketPath, undefined, signal);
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
	const daemonStartAdvice = daemon.running ? undefined : formatDaemonStartAdvice(process.env);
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
			process.stdout.write(`${formatStatusDetail(detail, width, { daemonStartAdvice })}\n`);
		}
		return DAEMON_EXIT_CODES.ok;
	}
	const result = readFactoryStatusList(reader, daemon);
	if (asJson) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`${formatStatusList(result, { all: showAll, daemonStartAdvice })}\n`);
	}
	return DAEMON_EXIT_CODES.ok;
}

async function runConfirmedDaemonCommand(
	action: string,
	args: string[],
	yes: boolean,
	confirmedTimeoutMs?: number,
	answers?: DaemonRequest["answers"],
	/** `pi-factory run` sends to its own private manager, and keeps stdout for its one result. */
	route: { socketPath?: string; out: NodeJS.WriteStream; abandon?: AbortSignal } = { out: process.stdout },
): Promise<number> {
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write(`Refusing to run changing command "${action}" from inside a Bootstrap worker session.\n`);
		return DAEMON_EXIT_CODES.error;
	}
	const socketPath = route.socketPath ?? resolveDaemonSocketPath(process.env);
	const request = { action, args, answers };
	const decision = action === "respond" || action === "clear";
	const display = decision || action === "apply" ? safeCommandText : (text: string) => text;
	let res = await sendDaemonRequest(socketPath, { ...request, confirmed: false });
	for (let attempt = 0; !res.ok && res.confirmation_required; attempt++) {
		const rawPrompt = res.confirmation_required;
		const prompt = {
			...rawPrompt,
			title: display(rawPrompt.title),
			message: display(rawPrompt.message),
		};
		if (yes) {
			if (attempt > 0) {
				process.stderr.write(`${prompt.title}\n${prompt.message}\n`);
				process.stderr.write("Target changed before confirmation completed; re-run with --yes to confirm the updated facts.\n");
				return DAEMON_EXIT_CODES.usage;
			}
			res = await sendDaemonRequest(socketPath, {
				...request,
				confirmed: true,
				confirmation_digest: prompt.digest,
			}, confirmedTimeoutMs);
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
		const accepted = await promptConfirmation(prompt, route.abandon);
		if (!accepted) {
			process.stderr.write("Cancelled; nothing changed.\n");
			return DAEMON_EXIT_CODES.error;
		}
		res = await sendDaemonRequest(socketPath, {
			...request,
			confirmed: true,
			confirmation_digest: prompt.digest,
		}, confirmedTimeoutMs);
	}
	if (!res.ok) {
		writeMessages(res.messages, process.stderr, display);
		process.stderr.write(`${display(res.error)}\n`);
		return DAEMON_EXIT_CODES.error;
	}
	writeMessages(res.messages, process.stderr, display);
	if (res.data !== undefined && !decision) {
		process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
	} else if (res.messages.length > 0) {
		for (const msg of res.messages) {
			if (msg.level === "info") route.out.write(`${display(msg.text)}\n`);
		}
	}
	return DAEMON_EXIT_CODES.ok;
}

async function runApply(args: string[]): Promise<number> {
	const help = "Usage: pi-factory apply <file> [--force] [--yes]";
	let parsed;
	try {
		parsed = parseArgs({ args, options: { help: { type: "boolean", short: "h" }, yes: { type: "boolean", short: "y" }, force: { type: "boolean" } }, allowPositionals: true });
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (parsed.values.help) {
		process.stdout.write(`${help}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	const [file] = parsed.positionals;
	if (!file || parsed.positionals.length !== 1) {
		process.stderr.write(`${help}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	return runConfirmedDaemonCommand("apply", [resolve(file), ...(parsed.values.force ? ["--force"] : [])], parsed.values.yes === true);
}

async function runAdd(rest: string[]): Promise<number> {
	return runTargetConfirmedCommand("add", rest);
}

async function runRemove(rest: string[]): Promise<number> {
	return runTargetConfirmedCommand("remove", rest);
}

async function runStop(rest: string[]): Promise<number> {
	return runTargetConfirmedCommand("stop", rest);
}

async function runCancel(rest: string[]): Promise<number> {
	return runTargetConfirmedCommand("cancel", rest);
}

async function runDiscard(rest: string[]): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({ args: rest, options: { help: { type: "boolean", short: "h" }, yes: { type: "boolean", short: "y" } }, allowPositionals: true });
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (parsed.values.help) {
		process.stdout.write(`${usage()}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	if (parsed.positionals.length > 2) {
		process.stderr.write(`Unexpected argument: ${parsed.positionals[2]}\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	const [target, inputId] = parsed.positionals;
	const yes = parsed.values.yes === true;
	if (inputId !== undefined) return runConfirmedDaemonCommand("discard", parsed.positionals, yes);
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write('Refusing to run changing command "discard" from inside a Bootstrap worker session.\n');
		return DAEMON_EXIT_CODES.error;
	}
	if (!process.stdin.isTTY || !process.stderr.isTTY) {
		process.stderr.write(`Without an <input-id>, pi-factory discard needs a terminal to show its list; nothing changed.\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	const res = await sendDaemonRequest(resolveDaemonSocketPath(process.env), { action: "discard", args: target === undefined ? [] : [target] });
	if (!res.ok) {
		writeMessages(res.messages, process.stderr, safeCommandText);
		process.stderr.write(`${safeCommandText(res.error)}\n`);
		return DAEMON_EXIT_CODES.error;
	}
	writeMessages(res.messages, process.stderr, safeCommandText);
	if (!isDiscardChoices(res.data)) throw new Error("The factory daemon did not return a discard list; restart it so it runs the same version as this command.");
	const choose = async (title: string, labels: string[]) => {
		const index = await promptChoice(title, labels.map(stripTerminalControl));
		if (index === undefined) process.stderr.write("Cancelled; nothing changed.\n");
		return index;
	};
	const { factories } = res.data;
	if (factories.length === 0) {
		process.stdout.write(`${safeCommandText(res.data.empty_message)}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	const factoryIndex = factories.length === 1 ? 0 : await choose("Select a factory to discard or cancel work from", factories.map(formatDiscardFactoryChoice));
	if (factoryIndex === undefined) return DAEMON_EXIT_CODES.error;
	const chosen = factories[factoryIndex]!;
	const entryIndex = await choose(
		`Select work to discard or cancel in ${stripTerminalControl(chosen.factory_name)} (${stripTerminalControl(chosen.factory_id)})`,
		chosen.entries.map(formatRemovableInputChoice),
	);
	if (entryIndex === undefined) return DAEMON_EXIT_CODES.error;
	const entry = chosen.entries[entryIndex]!;
	// The daemon does only what was picked: a queued entry is never cancelled, and a run only while it is still that run.
	return runConfirmedDaemonCommand("discard", [chosen.factory_id, entry.input_id], yes, undefined,
		entry.discardable ? { picked_discard: true } : { picked_attempt_id: entry.attempt_id });
}

async function runResume(rest: string[]): Promise<number> {
	let target: string | undefined;
	let positionalOnly = false;
	for (const arg of rest) {
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && (arg === "--help" || arg === "-h")) {
			process.stdout.write(`${usage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		if (target === undefined) {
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
	return runConfirmedDaemonCommand("resume", [target], false);
}

async function runRetry(rest: string[]): Promise<number> {
	let yes = false;
	const positional: string[] = [];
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
		} else if (positional.length < 3) {
			positional.push(arg);
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (positional.length !== 3) {
		process.stderr.write(`Usage: pi-factory retry <factory> <input-id> <previous-attempt-id> [--yes]\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	return runConfirmedDaemonCommand("retry", positional, yes, DEFAULT_RETRY_REQUEST_TIMEOUT_MS);
}

async function runTargetConfirmedCommand(action: "add" | "remove" | "stop" | "cancel", rest: string[]): Promise<number> {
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
	return runConfirmedDaemonCommand(action, [target], yes);
}

async function runServiceChange(action: "install" | "uninstall", args: string[]): Promise<number> {
	const help = `Usage: pi-factory ${action} [--yes]`;
	let parsed;
	try {
		parsed = parseArgs({ args, options: { help: { type: "boolean", short: "h" }, yes: { type: "boolean", short: "y" } }, allowPositionals: false });
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (parsed.values.help) {
		process.stdout.write(`${help}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write(`Refusing to run changing command "${action}" from inside a Bootstrap worker session.\n`);
		return DAEMON_EXIT_CODES.error;
	}
	if (!parsed.values.yes) {
		const message = safeCommandText(describeServiceChange(action, process.env));
		if (!process.stdin.isTTY || !process.stderr.isTTY) {
			process.stderr.write(`${message}\nConfirmation required in non-interactive mode; re-run with --yes to confirm.\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		if (!await promptConfirmation({ title: "Pi Factory service", message })) {
			process.stderr.write("Cancelled; nothing changed.\n");
			return DAEMON_EXIT_CODES.error;
		}
	}
	process.stdout.write(`${safeCommandText(changeService(action, resolve(REPO_ROOT, "pi-factory"), process.env))}\n`);
	return DAEMON_EXIT_CODES.ok;
}

function serveUsage(): string {
	return [
		"Usage: pi-factory serve [--service]",
		"",
		"Run the factory daemon in the foreground until stopped (Ctrl-C, SIGTERM, or SIGHUP).",
		"",
		"Options:",
		"  --service    Force the hc Host backend and ignore inherited Herdr and hc caller",
		"               terminal variables (used by the systemd user unit).",
		"",
		"To keep the daemon running in the background, use the systemd user service:",
		`  ${SERVICE_INSTALL_COMMAND}`,
		`  ${SERVICE_ENABLE_COMMAND}`,
	].join("\n");
}

async function runViewer(rest: string[]): Promise<number> {
	const viewerUsage = "Usage: pi-factory viewer [status | stop]";
	if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
		process.stdout.write(`${viewerUsage}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	const home = homedir();
	if (rest.length === 0) {
		const storePath = resolveFactoryStatePath(process.env, home);
		const started = await startFactoryViewer({
			extensionDir: REPO_ROOT,
			env: process.env,
			home,
			storePath,
		});
		const prefix = started.action === "reused"
			? "Factory Viewer already running"
			: started.staleReason
				? `Cleared stale viewer record (${started.staleReason}). Factory Viewer started`
				: "Factory Viewer started";
		process.stdout.write(`${prefix}: ${started.record.url} (pid ${started.record.pid}, store ${started.record.store_path})\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	if (rest.length === 1 && rest[0] === "status") {
		const storePath = resolveFactoryStatePath(process.env, home);
		const status = await getFactoryViewerStatus({
			extensionDir: REPO_ROOT,
			env: process.env,
			home,
			storePath,
		});
		if (!status.running) {
			process.stdout.write(`No Factory Viewer is running${status.staleReason ? ` (stale record: ${status.staleReason})` : ""}.\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		const mismatchNote = status.storeMatches
			? ""
			: `, differs from current store ${status.currentTarget.store_path}`;
		if (status.state === "starting") {
			process.stdout.write(`Factory Viewer starting: pid ${status.record.pid}, store ${status.record.store_path}${mismatchNote}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		process.stdout.write(
			`Factory Viewer running: ${status.record.url} (pid ${status.record.pid}, store ${status.record.store_path}${mismatchNote}${status.healthy ? "" : `, unhealthy: ${status.healthError ?? "check failed"}`})\n`,
		);
		return DAEMON_EXIT_CODES.ok;
	}
	if (rest.length === 1 && rest[0] === "stop") {
		const stopped = await stopFactoryViewer({
			extensionDir: REPO_ROOT,
			env: process.env,
			home,
		});
		process.stdout.write(
			stopped.stopped
				? `Factory Viewer stopped (pid ${stopped.pid}${stopped.url ? `, ${stopped.url}` : ""}${stopped.killedWithSigkill ? ", SIGKILL" : ""})\n`
				: `${stopped.reason}\n`,
		);
		return DAEMON_EXIT_CODES.ok;
	}
	process.stderr.write(`Unexpected argument: ${rest.join(" ")}\n${viewerUsage}\n`);
	return DAEMON_EXIT_CODES.usage;
}

async function runServe(rest: string[]): Promise<number> {
	const service = rest.length === 1 && rest[0] === "--service";
	if (rest.length && !service) {
		if (rest[0] === "--help" || rest[0] === "-h") {
			process.stdout.write(`${serveUsage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		process.stderr.write(`Unexpected argument: ${rest[0]}\n${serveUsage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write("Refusing to start factory daemon from inside a Bootstrap worker session.\n");
		return DAEMON_EXIT_CODES.error;
	}
	const env = { ...process.env };
	if (service) {
		// The optional EnvironmentFile and the user manager's environment may contain
		// interactive Host context. The service must always create its runs through hc.
		env.PI_BOOTSTRAP_HOST = "hc";
		for (const key of ["HC_TERMINAL_ID", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_SOCKET_PATH"]) delete env[key];
	}
	return runDaemonServe({ env, cwd: process.cwd(), bootstrapPath: BOOTSTRAP_EXTENSION_PATH });
}

interface MonitorOptions {
	target?: string;
	showAll: boolean;
	intervalMs: number;
}

function parseMonitorOptions(args: string[]): MonitorOptions | { help: true } | { error: string } {
	let target: string | undefined;
	let showAll = false;
	let intervalSeconds = 3;
	let positionalOnly = false;
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && (arg === "--help" || arg === "-h")) return { help: true };
		if (!positionalOnly && arg === "--all") {
			showAll = true;
			continue;
		}
		if (!positionalOnly && arg === "--interval") {
			const raw = args[i + 1];
			if (raw === undefined || raw.startsWith("-")) return { error: "--interval requires a positive number of seconds." };
			const value = Number(raw);
			if (!Number.isFinite(value) || value <= 0 || value > 86_400) {
				return { error: "--interval must be a positive number of seconds no greater than 86400." };
			}
			intervalSeconds = value;
			i += 1;
			continue;
		}
		if (!positionalOnly && arg.startsWith("-")) return { error: `Unexpected flag: ${arg}` };
		if (target === undefined) target = arg;
		else return { error: `Unexpected argument: ${arg}` };
	}
	if (target !== undefined && showAll) return { error: "--all cannot be combined with a factory target" };
	return { target, showAll, intervalMs: Math.max(1, intervalSeconds * 1000) };
}

const cleanMonitorText = stripTerminalControl;
const COLLAPSED_MONITOR_ROWS = 3;

function monitorCellWidth(text: string): number {
	let low = 0;
	let high = Math.max(1, Array.from(text).length * 2);
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (clipGraphText(text, mid) === text) high = mid;
		else low = mid + 1;
	}
	return low;
}

function clipMonitorWord(word: string, width: number): string {
	if (width <= 0) return "";
	if (clipGraphText(word, width) === word) return word;
	let prefix = clipGraphText(word, width - 1);
	// Do not show a partial count, fraction, or numeric position as if it were real.
	for (const match of word.matchAll(/\p{N}+(?:[/:.,]\p{N}+)*/gu)) {
		if (match.index < prefix.length && match.index + match[0].length > prefix.length) {
			prefix = prefix.slice(0, match.index).replace(/[#(]$/u, "");
			break;
		}
	}
	return `${prefix}…`;
}

function fitMonitorLine(line: string, width: number): string {
	if (clipGraphText(line, width) === line) return line;
	let fitted = "";
	for (const word of line.trim().split(/\s+/u)) {
		const separator = fitted ? " " : "";
		const candidate = `${fitted}${separator}${word}`;
		if (clipGraphText(candidate, width - 1) === candidate) {
			fitted = candidate;
			continue;
		}
		const remaining = Math.max(0, width - monitorCellWidth(fitted) - (fitted ? 1 : 0));
		const clipped = clipMonitorWord(`${word}…`, remaining);
		if (clipped && clipped !== "…") return `${fitted}${separator}${clipped}`;
		break;
	}
	return clipGraphText(`${fitted}…`, width);
}

function wrapMonitorText(text: string, width: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (let word of text.trim().split(/\s+/u)) {
		if (line) {
			const joined = `${line} ${word}`;
			if (clipGraphText(joined, width) === joined) {
				line = joined;
				continue;
			}
			lines.push(line);
			line = "";
		}
		// Prefer word boundaries, but do not discard single tokens wider than the screen.
		for (let prefix = clipGraphText(word, width); prefix && prefix !== word; prefix = clipGraphText(word, width)) {
			lines.push(prefix);
			word = word.slice(prefix.length);
		}
		line = word;
	}
	if (line) lines.push(line);
	return lines;
}

function stoppedLabel(stopped: boolean | null): string {
	return stopped === true ? "stopped" : stopped === false ? "active" : "unknown";
}

function monitorDaemonLine(daemon: DaemonStatusInfo | undefined, width: number): string {
	if (!daemon) return "Daemon: unknown";
	const core = daemon.running ? "Daemon: running" : "Daemon: down";
	const fitted = fitMonitorLine(formatDaemonStatusLine(daemon), width);
	if (fitted.startsWith(core)) return fitted;
	if (core.length <= width) return core;
	return daemon.running ? "Running" : "Down";
}

function managementLabel(row: StatusFactoryRow): string {
	return row.control_error ? "control uncertain" : row.management ?? "unknown";
}

function listStateLabel(row: StatusFactoryRow): string {
	if (row.summary.evidence === "unavailable") return "uncertain";
	const { state } = row.summary;
	let label = state;
	if (state === "ended") {
		const word = formatFactoryEndedWord(row);
		if (word) label = `ended/${word}`;
	}
	return row.uncertain && state !== "uncertain" ? `${label} uncertain` : label;
}

function packMonitorFields(fields: string[], width: number): string[] {
	const lines: string[] = [];
	for (const field of fields) {
		const last = lines.at(-1);
		const combined = `${last} · ${field}`;
		if (last && clipGraphText(combined, width) === combined) lines[lines.length - 1] = combined;
		else lines.push(fitMonitorLine(field, width));
	}
	return lines;
}

function factoryIdentity(name: string, state: string, width: number): string {
	const suffix = ` · ${state}`;
	const nameWidth = width - monitorCellWidth(suffix);
	if (nameWidth < Math.min(8, Math.floor(width / 3))) return fitMonitorLine(`${state} · ${name}`, width);
	return `${fitMonitorLine(name, nameWidth)}${suffix}`;
}

function factoryListPriority(row: StatusFactoryRow, refused: boolean, advanceFailed: boolean): number {
	if (row.uncertain || row.control_error || row.summary.evidence === "unavailable") return 0;
	if (refused || advanceFailed || row.needs_you || row.summary.attention_count > 0 || (row.summary.state === "ended" && row.summary.outcome === "failed")) return 1;
	return 2;
}

function formatMonitorListGroup(row: StatusFactoryRow, width: number, refused: boolean, advanceErrorPhase: DaemonAdvanceErrorPhase | undefined): string[] {
	const queue = row.summary.evidence === "available" ? row.summary.queue_depth : "?";
	const attention = row.summary.evidence === "available" ? row.summary.attention_count : "?";
	const version = `Version: ${cleanMonitorText(row.current_version)}`;
	const management = `Mgmt: ${managementLabel(row)}`;
	const name = cleanMonitorText(row.name);
	const state = listStateLabel(row);
	const lastRunField = row.summary.evidence === "available" && row.summary.state !== "ended" && row.last_run
		? [`Last: ${formatLastRunShortWord(row.last_run)}`]
		: [];
	const fields = [
		...lastRunField,
		`Stopped: ${stoppedLabel(row.stopped)}`, `Queue: ${queue}`, `Attention: ${attention}`,
		...(row.uncertain || row.summary.evidence === "unavailable" ? ["Evidence: uncertain/damaged"] : []),
	];
	const refusalMarker = "[takeover refused]";
	const advanceErrorMarker = advanceErrorPhase ? formatAdvanceErrorMarker(advanceErrorPhase) : undefined;
	const stateWithMarker = advanceErrorMarker ? `${formatFactoryStateLabel(row)} ${advanceErrorMarker}` : formatFactoryStateLabel(row);
	const full = [`${name} · ${stateWithMarker}`, version, refused ? `${management} ${refusalMarker}` : management, ...fields].join(" · ");
	if (clipGraphText(full, width) === full) return [full];
	const baseState = formatFactoryStateLabel({ ...row, needs_you: false });
	const narrowFields = [...(row.needs_you ? ["needs you"] : []), ...fields];
	const showState = refused || Boolean(advanceErrorPhase) || (row.summary.evidence === "available" && Boolean(row.summary.progress || (isLastRunSummary(row.last_run) && row.last_run.restart_pending && lastRunMatchesSummaryRun(row))));
	return [factoryIdentity(name, refused ? refusalMarker : advanceErrorMarker ?? state, width), ...packMonitorFields([
		...(showState ? [`State: ${baseState}`] : []),
		version, management, ...narrowFields,
	], width)];
}

function formatMonitorList(result: StatusListResult, showAll: boolean, width: number, height: number): string {
	const groups = result.damaged.map(row => [factoryIdentity(cleanMonitorText(row.name), "damaged", width), ...packMonitorFields([
		"Evidence: damaged/uncertain", `Version: ${cleanMonitorText(row.current_version)}`, "Mgmt: unknown", "Stopped: unknown", "Queue: ?", "Attention: ?",
	], width)]);
	const refusedIds = takeoverRefusedFactoryIds(result.daemon);
	const advanceErrorPhases = advanceErrorPhasesByFactoryId(result.daemon);
	const priority = (row: StatusFactoryRow) => factoryListPriority(row, refusedIds.has(row.factory_id), advanceErrorPhases.has(row.factory_id));
	const orderedFactories = [...result.factories].sort((left, right) => priority(left) - priority(right));
	groups.push(...orderedFactories.map(row => formatMonitorListGroup(row, width, refusedIds.has(row.factory_id), advanceErrorPhases.get(row.factory_id))));
	if (showAll) {
		for (const row of result.deleted) {
			groups.push([factoryIdentity(cleanMonitorText(row.name), "deleted", width), ...packMonitorFields([
				`Version: ${cleanMonitorText(row.current_version)}`, `Mgmt: ${row.management}`, "Queue: n/a", "Attention: n/a",
			], width)]);
		}
	}
	const empty = result.deleted.length > 0
		? `No active factories published (${result.deleted.length} deleted; pass --all to show).`
		: "No factories published.";
	const refusals = formatTakeoverFailureLines(result.daemon).flatMap(line => wrapMonitorText(line, width));
	const advanceErrors = formatAdvanceErrorLines(result.daemon).flatMap(line => wrapMonitorText(line, width));
	const notices = [...refusals, ...advanceErrors];
	const lines: string[] = [monitorDaemonLine(result.daemon, width)];
	if (height <= COLLAPSED_MONITOR_ROWS) {
		const summary = groups.length > 1 ? `${groups.length} factories; use status` : groups[0]?.[0] ?? empty;
		const extra = groups.length > 1 ? groups[0]?.[0] : notices[0] ?? groups[0]?.[1];
		return [...lines, summary, ...(extra ? [extra] : [])].slice(0, height).join("\n");
	}
	if (!groups.length) return [...lines, ...notices, empty].join("\n");
	const budget = height - 2;
	const factoryRows = groups.flat();
	if (notices.length + factoryRows.length <= budget) return [...lines, ...notices, ...factoryRows].join("\n");
	// Keep at least one factory identity visible; give notice details space before other fields.
	const room = budget - 1; // Reserve the truncation notice.
	const noticeMinimum = notices.length && room > 1 ? 1 : 0;
	const shown = groups.slice(0, room - noticeMinimum);
	const noticeCount = Math.min(notices.length, room - shown.length);
	lines.push(...notices.slice(0, noticeCount));
	let extra = room - shown.length - noticeCount;
	for (const group of shown) {
		const count = Math.min(extra, group.length - 1);
		lines.push(...group.slice(0, 1 + count));
		extra -= count;
	}
	lines.push(shown.length < groups.length ? `+${groups.length - shown.length} more factories; use status` : "… more details in status …");
	return lines.join("\n");
}

function queueMonitorLines(detail: StatusDetailResult, width: number): string[] {
	const queue = detail.queue;
	if (!queue) return ["Queue: unavailable"];
	const open = queue.inputs.filter(row => !isInputFinal(row));
	const head = queue.head_status.input_id
		? queue.inputs.find(row => row.input_id === queue.head_status.input_id)
		: undefined;
	const chosen = head ? [head, ...open.filter(row => row.input_id !== head.input_id).slice(0, 1)] : open.slice(0, 1);
	const lines = [`Queue: ${queue.total_inputs} total/${open.length} open`];
	if (head) {
		const eligibility = queue.head_status.eligible ? "eligible" : `blocked ${queue.head_status.blocking_kind ?? "unknown"}`;
		lines.push(`Head: #${head.queue_position} ${head.disposition} ${eligibility}`);
	} else {
		lines.push(`Head: none · ${queue.head_status.blocking_kind ?? "empty"}`);
	}
	for (const row of chosen.slice(head ? 1 : 0)) {
		lines.push(`Open: #${row.queue_position} ${row.disposition}`);
	}
	const omitted = Math.max(0, queue.total_inputs - chosen.length);
	if (omitted > 0) lines.push(`+${omitted} more inputs`);
	const hold = queue.capacity.blocking_hold ? ` · hold ${queue.capacity.blocking_hold.state}` : "";
	lines.push(`Capacity: ${queue.capacity.queue_used}/${queue.capacity.queue_limit}${hold}`);
	return lines.slice(0, 5).map(line => fitMonitorLine(line, width));
}

function graphMonitorLines(detail: StatusDetailResult, width: number): string[] {
	const model = detail.live && liveGraphToViewModel(detail.live);
	if (model) return ["Run graph:", ...renderGraph({ ...model, maxHeight: Infinity }, width).split("\n")];
	return [detail.graph.evidence === "available" ? "Run graph: unavailable"
		: `Run graph: ${detail.graph.evidence} — ${cleanMonitorText(detail.graph.explanation)}`];
}

function nodePriority(node: StatusDetailResult["nodes"][number]): number {
	const status = node.parked ? "parked" : node.status.toLowerCase();
	if (status === "failed" || status === "needs_attention") return 0;
	if (status === "parked") return 1;
	if (status === "running") return 2;
	return 3;
}

function nodeMonitorLines(node: StatusDetailResult["nodes"][number], width: number, needsYouNodeIds?: ReadonlySet<string>): string[] {
	const state = node.parked
		? "parked"
		: needsYouNodeIds?.has(node.id) && (node.status === "needs_attention" || node.status === "waiting")
			? "needs you"
			: node.status;
	const name = cleanMonitorText(node.id);
	const core = `Node: ${name}  ${state}`;
	const full = `Node: ${formatNodeLine(node, needsYouNodeIds).trim()}`;
	if (clipGraphText(core, width) === core) return wrapMonitorText(full, width);
	return [fitMonitorLine(`Node: ${state} ${name}`, width), ...wrapMonitorText(full.slice(core.length), width)];
}

function requestChoiceLines(detail: StatusDetailResult): string[] {
	if (detail.pending_requests.length === 0) return [];
	const lines: string[] = [`Requests: ${detail.pending_requests.length} pending`];
	for (const request of detail.pending_requests) {
		lines.push(`Question: ${cleanMonitorText(request.question)}`);
		for (const choice of request.choices) {
			const route = choice.route ? ` → ${choice.route}` : "";
			lines.push(`Choice: ${cleanMonitorText(choice.choice_id)} — ${cleanMonitorText(choice.label)}${route}`);
		}
	}
	return lines;
}

function requestExplanationLines(detail: StatusDetailResult): string[] {
	const lines: string[] = [];
	for (const request of detail.pending_requests) {
		lines.push(`Request: ${cleanMonitorText(request.node_id)} · ${cleanMonitorText(request.request_id)}`);
		if (request.reason) lines.push(`Request reason: ${cleanMonitorText(request.reason)}`);
		for (const evidence of request.evidence) lines.push(`Request evidence: ${cleanMonitorText(evidence)}`);
		if (request.recommendation) {
			const rationale = request.recommendation.rationale ? ` — ${cleanMonitorText(request.recommendation.rationale)}` : "";
			lines.push(`Recommended: ${cleanMonitorText(request.recommendation.choice_id)}${rationale}`);
		}
		if (request.exhaustion) {
			lines.push(`Exhaustion: ${request.exhaustion.on_exhausted} · ${JSON.stringify(request.exhaustion.blocked_by)}`);
		}
	}
	return lines;
}

function detailMonitorLines(detail: StatusDetailResult, width: number, height: number): string[] {
	const f = detail.factory;
	// Keep document order separate from admission order. Wrapped prose can grow only
	// after summary rows compete for space, and a graph heading needs a body.
	const blocks: Array<{ rows: string[]; priority: number; minimum: number; prose: boolean; shown: number }> = [];
	const add = (rows: string[], priority: number, minimum = 1, prose = false) => {
		if (rows.length) blocks.push({ rows, priority, minimum, prose, shown: 0 });
	};
	const prose = (text: string, priority: number) => add(wrapMonitorText(text, width), priority, 1, true);
	add([monitorDaemonLine(detail.daemon, width)], 0);
	add([`Factory: ${cleanMonitorText(f.name)} · Version: ${cleanMonitorText(f.current_version)}`], 1);
	const stateTags: string[] = [];
	if (detail.needs_you) stateTags.push("needs you");
	if (detail.uncertain && detail.state !== "uncertain") stateTags.push("uncertain");
	add([`State: ${cleanMonitorText(detail.state)}${stateTags.length > 0 ? ` ${stateTags.join(" ")}` : ""}`], 2);
	prose(formatLastRunLine(detail.last_run), 3);
	for (const refusal of formatTakeoverFailureLines(detail.daemon, f.factory_id)) prose(refusal, 7);
	for (const advError of formatAdvanceErrorLines(detail.daemon, f.factory_id)) prose(advError, 7);
	for (const field of packMonitorFields([`Mgmt: ${f.control_error ? "control uncertain" : f.deleted ? "deleted" : f.management ?? "unknown"}`, `Stopped: ${stoppedLabel(f.stopped)}`], width)) add([field], 10);
	if (detail.damaged || detail.evidence === "unavailable" || detail.uncertain || detail.uncertainty.length > 0) {
		add([detail.damaged ? "Evidence: damaged/uncertain" : "Evidence: uncertain"], 9);
	}
	prose(`Reason: ${cleanMonitorText(detail.reason)}`, 18);
	for (const reason of detail.uncertainty) prose(`Uncertainty: ${cleanMonitorText(reason)}`, 21);
	const attentionCount = detail.attention && detail.attention.readable && !detail.attention.deleted
		? detail.attention.total
		: detail.uncertain ? "unknown" : 0;
	add([`Attention: ${attentionCount}`], 8);
	const attentionItems = detail.attention && detail.attention.readable && !detail.attention.deleted
		? detail.attention.items
		: [];
	const attentionLines = formatAttentionLines(detail).slice(1);
	for (const [index, line] of attentionLines.entries()) {
		const item = attentionItems[index];
		const retryCommand = item?.retryCommand;
		const respondCommand = item?.respondCommand;
		if (retryCommand) {
			const cleanRetry = cleanMonitorText(retryCommand);
			const retryRows = wrapMonitorText(`Retry: ${cleanRetry}`, width);
			add(retryRows, 8, retryRows.length, true);
			prose(cleanMonitorText(line).replace(` — retry: ${cleanRetry}`, ""), 19);
		} else if (respondCommand) {
			const cleanRespond = cleanMonitorText(respondCommand);
			const respondRows = wrapMonitorText(`Respond: ${cleanRespond}`, width);
			add(respondRows, 15, respondRows.length, true);
			prose(cleanMonitorText(line).replace(` — respond: ${cleanRespond}`, ""), 19);
		} else if (item?.source === "request" && item.requestState === "awaiting_answer" && item.whereToLook) {
			const respondRows = wrapMonitorText(`Respond: ${cleanMonitorText(item.whereToLook)}`, width);
			add(respondRows, 15, respondRows.length, true);
			prose(cleanMonitorText(line), 19);
		} else if (item?.source === "request" && item.requestState === "awaiting_consumption") {
			prose(cleanMonitorText(line), 15);
		} else if (item?.source === "needs_you") {
			prose(cleanMonitorText(line), 8);
		} else {
			prose(cleanMonitorText(line), 19);
		}
	}
	for (const [index, row] of queueMonitorLines(detail, width).entries()) add([row], index < 2 ? 5 + index : 12);
	const graph = graphMonitorLines(detail, width);
	if (graph.length === 1) prose(graph[0]!, 13);
	else add(graph, 13, Math.min(3, graph.length));
	const needsYouNodeIds = new Set(detail.needs_you_items.flatMap(item => item.node_id ? [item.node_id] : []));
	const nodes = [...detail.nodes].sort((left, right) => nodePriority(left) - nodePriority(right));
	if (!nodes.length) add(["Nodes: 0"], 20);
	for (const [index, node] of nodes.entries()) {
		const rows = nodeMonitorLines(node, width, needsYouNodeIds);
		if (index === 0) add([`Nodes: ${nodes.length}`, ...rows], 4, 2, true);
		else add(rows, 14, 1, true);
	}
	const [requestCount, firstQuestion, ...choices] = requestChoiceLines(detail);
	if (requestCount && firstQuestion) add([requestCount, ...wrapMonitorText(firstQuestion, width)], 11, 2, true);
	for (const choice of choices) prose(choice, 16);
	for (const explanation of requestExplanationLines(detail)) prose(explanation, 22);

	const full = blocks.flatMap(block => block.rows);
	if (height <= COLLAPSED_MONITOR_ROWS) return full.slice(0, height);
	const budget = height - 1;
	if (full.length <= budget) return full;
	let remaining = Math.max(0, budget - 1);
	const ordered = [...blocks].sort((a, b) => a.priority - b.priority);
	for (const block of ordered) {
		if (block.minimum > remaining) continue;
		block.shown = block.minimum;
		remaining -= block.minimum;
	}
	for (const block of ordered) {
		if (!block.shown) continue;
		const extra = Math.min(remaining, block.rows.length - block.shown);
		block.shown += extra;
		remaining -= extra;
	}
	const visible = blocks.flatMap(({ rows, shown, prose: wrap }) => {
		const selected = rows.slice(0, shown);
		if (wrap && shown > 0 && shown < rows.length) selected[shown - 1] = fitMonitorLine(`${selected[shown - 1]} …`, width);
		return selected;
	});
	return [...visible, "… output truncated; use status …"];
}

async function probeDaemonForMonitor(signal: AbortSignal): Promise<DaemonStatusInfo> {
	try {
		return await probeDaemonForStatus(process.env, signal);
	} catch (error) {
		return { running: false, socket_path: "", error: error instanceof Error ? error.message : String(error) };
	}
}

type MonitorSnapshot =
	| { kind: "detail"; status: StatusDetailResult }
	| { kind: "list"; status: StatusListResult }
	| { kind: "unavailable"; daemon: DaemonStatusInfo; message: string };

function readStatusForMonitor(statePath: string, options: MonitorOptions, daemon: DaemonStatusInfo, initialRead: boolean): MonitorSnapshot {
	try {
		const reader = createViewerReader({ statePath, env: process.env });
		return options.target !== undefined
			? { kind: "detail", status: readFactoryStatusDetail(reader, options.target, daemon) }
			: { kind: "list", status: readFactoryStatusList(reader, daemon) };
	} catch (error) {
		if (initialRead && error instanceof FactoryStatusNotFoundError) throw error;
		return { kind: "unavailable", daemon, message: stripTerminalControl(error instanceof Error ? error.message : String(error)) };
	}
}

function formatMonitorSnapshot(snapshot: MonitorSnapshot, showAll: boolean, width: number, height: number): string {
	switch (snapshot.kind) {
		case "detail": return detailMonitorLines(snapshot.status, width, height).join("\n");
		case "list": return formatMonitorList(snapshot.status, showAll, width, height);
		case "unavailable": return `${monitorDaemonLine(snapshot.daemon, width)}\nStatus unavailable: ${snapshot.message}`;
	}
}

function fitMonitorFrame(header: string, statusText: string, width: number, height: number): string {
	const statusLines = statusText.split("\n").map(line => fitMonitorLine(line, width));
	// In a collapsed pane, keep liveness and the first status row ahead of the banner.
	if (height <= COLLAPSED_MONITOR_ROWS) return statusLines.slice(0, height).join("\n");
	const lines = [fitMonitorLine(header, width), ...statusLines];
	if (lines.length <= height) return lines.join("\n");
	const truncation = fitMonitorLine("… output truncated; use status for full view …", width);
	return [...lines.slice(0, height - 1), truncation].join("\n");
}

async function runMonitor(statePath: string, options: MonitorOptions): Promise<number> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		process.stderr.write("pi-factory monitor requires an interactive terminal; use pi-factory status instead.\n");
		return 2;
	}
	let stopping = false;
	let suspended = false;
	let snapshot: MonitorSnapshot | undefined;
	let cycle = new AbortController();
	let alternateScreenEntered = false;
	const enterAlternateScreen = () => {
		if (alternateScreenEntered) return;
		process.stdout.write("\u001b[?1049h\u001b[?25l");
		alternateScreenEntered = true;
	};
	const leaveAlternateScreen = () => {
		if (!alternateScreenEntered) return;
		process.stdout.write("\u001b[?25h\u001b[0m\u001b[?1049l");
		alternateScreenEntered = false;
	};
	const onSignal = () => {
		stopping = true;
		cycle.abort();
	};
	const onSuspend = () => {
		if (stopping || suspended) return;
		suspended = true;
		cycle.abort();
		leaveAlternateScreen();
		process.kill(process.pid, "SIGSTOP");
	};
	const paint = () => {
		if (!snapshot || stopping || suspended) return;
		const width = Math.max(1, process.stdout.columns || 80);
		const height = Math.max(1, process.stdout.rows || 24);
		const statusText = formatMonitorSnapshot(snapshot, options.showAll, width, height);
		const header = `monitor ${options.intervalMs / 1000}s · Ctrl-C`;
		enterAlternateScreen();
		process.stdout.write(`\u001b[2J\u001b[H${fitMonitorFrame(header, statusText, width, height)}`);
	};
	const onContinue = () => {
		if (stopping || !suspended) return;
		suspended = false;
		paint();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGQUIT", onSignal);
	process.on("SIGTERM", onSignal);
	process.on("SIGHUP", onSignal);
	process.on("SIGTSTP", onSuspend);
	process.on("SIGCONT", onContinue);
	// Reflow the most recent snapshot without waiting on disk, the daemon, or the refresh timer.
	process.stdout.on("resize", paint);
	try {
		while (!stopping) {
			if (suspended) {
				await yieldToSignals();
				continue;
			}
			cycle = new AbortController();
			const { signal } = cycle;
			const daemon = await probeDaemonForMonitor(signal);
			await yieldToSignals();
			if (stopping || signal.aborted) continue;
			try {
				snapshot = readStatusForMonitor(statePath, options, daemon, snapshot === undefined);
			} catch (error) {
				if (!(error instanceof FactoryStatusNotFoundError)) throw error;
				await yieldToSignals();
				if (stopping || signal.aborted) continue;
				process.stderr.write(`${stripTerminalControl(error.message)}\n`);
				return 1;
			}
			paint();
			if (stopping || signal.aborted) continue;
			try {
				await delay(options.intervalMs, undefined, { signal });
			} catch (error) {
				if (!signal.aborted) throw error;
			}
		}
		return 0;
	} finally {
		process.stdout.off("resize", paint);
		process.off("SIGINT", onSignal);
		process.off("SIGQUIT", onSignal);
		process.off("SIGTERM", onSignal);
		process.off("SIGHUP", onSignal);
		process.off("SIGTSTP", onSuspend);
		process.off("SIGCONT", onContinue);
		leaveAlternateScreen();
	}
}

async function readSubmitBrief(filePath: string | undefined): Promise<string> {
	let raw: Buffer;
	if (filePath !== undefined && filePath !== "-") {
		raw = readFileSync(filePath);
	} else {
		if (filePath === undefined && process.stdin.isTTY) {
			process.stderr.write("Reading brief from standard input (Ctrl-D to submit)...\n");
		}
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		raw = Buffer.concat(chunks);
	}
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
	} catch {
		throw new Error("Brief must be valid UTF-8 text.");
	}
}

interface SubmitReceiptData {
	factory_id: string;
	input_id: string;
	reference: string;
	bound_version: string;
	queue_position: number;
	disposition: string;
}

function isSubmitReceipt(value: unknown): value is SubmitReceiptData {
	return Boolean(
		value
		&& typeof value === "object"
		&& typeof (value as { factory_id?: unknown }).factory_id === "string"
		&& typeof (value as { input_id?: unknown }).input_id === "string"
		&& typeof (value as { reference?: unknown }).reference === "string"
		&& typeof (value as { bound_version?: unknown }).bound_version === "string"
		&& typeof (value as { queue_position?: unknown }).queue_position === "number"
		&& typeof (value as { disposition?: unknown }).disposition === "string",
	);
}

function formatSubmitReceipt(target: string, receipt: SubmitReceiptData): string {
	return [
		`Submitted to ${stripTerminalControl(target)} (${stripTerminalControl(receipt.factory_id)})`,
		`Reference: ${stripTerminalControl(receipt.reference)}`,
		`Input ID: ${stripTerminalControl(receipt.input_id)}`,
		`Bound version: ${stripTerminalControl(receipt.bound_version)}`,
		`Queue position: ${receipt.queue_position}`,
		`Disposition: ${stripTerminalControl(receipt.disposition)}`,
	].join("\n");
}

async function runSubmit(rest: string[]): Promise<number> {
	let target: string | undefined;
	let positionalRef: string | undefined;
	let flagRef: string | undefined;
	let filePath: string | undefined;
	let asJson = false;
	let positionalOnly = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && (arg === "--help" || arg === "-h")) {
			process.stdout.write(`${usage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		if (!positionalOnly && arg === "--json") {
			asJson = true;
			continue;
		}
		if (!positionalOnly && (arg === "--file" || arg === "-f" || arg.startsWith("--file="))) {
			if (filePath !== undefined) {
				process.stderr.write(`--file specified more than once\n${usage()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			const value = arg.startsWith("--file=") ? arg.slice("--file=".length) : rest[++i];
			if (value === undefined || (value === "" && !arg.startsWith("--file="))) {
				process.stderr.write(`Missing path for --file\n${usage()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			if (!value) {
				process.stderr.write(`--file path cannot be empty\n${usage()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			filePath = value;
			continue;
		}
		if (!positionalOnly && (arg === "--reference" || arg === "--ref" || arg.startsWith("--reference=") || arg.startsWith("--ref="))) {
			if (flagRef !== undefined) {
				process.stderr.write(`--reference specified more than once\n${usage()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			const eqIdx = arg.indexOf("=");
			const value = eqIdx !== -1 ? arg.slice(eqIdx + 1) : rest[++i];
			if (value === undefined || value === "") {
				process.stderr.write(`Missing value for --reference\n${usage()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			flagRef = value;
			continue;
		}
		if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		if (target === undefined) {
			target = arg;
		} else if (positionalRef === undefined) {
			positionalRef = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (!target) {
		process.stderr.write(`Missing factory target\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (positionalRef !== undefined && flagRef !== undefined) {
		process.stderr.write(`Pass submission reference either positionally or with --reference, not both\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write(`Refusing to run changing command "submit" from inside a Bootstrap worker session.\n`);
		return DAEMON_EXIT_CODES.error;
	}
	const reference = flagRef ?? positionalRef ?? `sub-${randomUUID()}`;
	const brief = await readSubmitBrief(filePath);
	const socketPath = resolveDaemonSocketPath(process.env);
	let res: DaemonResponse;
	try {
		res = await sendDaemonRequest(socketPath, {
			action: "submit",
			args: [target, reference],
			answers: { brief },
		});
	} catch (error) {
		if (error instanceof DaemonConnectionLostError) {
			const safeRef = stripTerminalControl(reference);
			process.stderr.write(
				`${error.message}\nSubmission reference: ${safeRef}\n`
				+ `To retry safely without creating a duplicate input, re-run with --reference ${safeRef} and the exact same brief.\n`,
			);
			return DAEMON_EXIT_CODES.connectionLost;
		}
		throw error;
	}
	if (!res.ok) {
		writeMessages(res.messages, process.stderr);
		process.stderr.write(`${res.error}\n`);
		if (/is unmanaged|has no active managing session|management authority mismatch/i.test(res.error)) {
			process.stderr.write(`Hint: hand this factory to the daemon with \`pi-factory add ${stripTerminalControl(target)}\` and retry.\n`);
		}
		return DAEMON_EXIT_CODES.error;
	}
	if (asJson) {
		process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
	} else if (isSubmitReceipt(res.data)) {
		process.stdout.write(`${formatSubmitReceipt(target, res.data)}\n`);
	} else if (res.data !== undefined) {
		process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
	}
	return DAEMON_EXIT_CODES.ok;
}

async function runDecision(action: "respond" | "clear", args: string[]): Promise<number> {
	const invalid = (message: string) => {
		process.stderr.write(`${message}\n${usage()}\n`);
		return DAEMON_EXIT_CODES.usage;
	};
	const options: ParseArgsConfig["options"] = {
		help: { type: "boolean", short: "h" },
		yes: { type: "boolean", short: "y" },
		...(action === "respond" ? {
			decline: { type: "boolean" }, guidance: { type: "string" }, file: { type: "string", short: "f" },
		} : {
			reason: { type: "string" }, evidence: { type: "string" }, "acknowledge-unknown-effects": { type: "boolean" },
		}),
	};
	let parsed;
	try {
		parsed = parseArgs({ args, options, allowPositionals: true });
	} catch (error) {
		return invalid(error instanceof Error ? error.message : String(error));
	}
	const { values, positionals } = parsed;
	if (values.help) {
		process.stdout.write(`${usage()}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	const [target, requestId, choiceId] = positionals;
	if (action === "clear") {
		if (!target || positionals.length !== 1) return invalid("Clear requires exactly one factory target.");
		if (typeof values.reason !== "string" || !values.reason.trim() || typeof values.evidence !== "string" || !values.evidence.trim()) return invalid("Clear requires both --reason and --evidence.");
		if (!values["acknowledge-unknown-effects"]) return invalid("Clear requires --acknowledge-unknown-effects; --yes does not acknowledge unknown past effects.");
		return runConfirmedDaemonCommand(action, [target], values.yes === true, undefined, {
			reason: values.reason, evidence: values.evidence, acknowledged_unknown_effects: true,
		});
	}
	if (!target || !requestId || (values.decline ? positionals.length !== 2 : positionals.length !== 3 || !choiceId)) {
		return invalid("Respond requires a factory, request ID, and either a choice ID or --decline.");
	}
	if (values.file === "") return invalid("--file path cannot be empty.");
	if (values.file === "-" && values.yes !== true) return invalid("--file - requires --yes; use --file <path> to confirm interactively.");
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write('Refusing to run changing command "respond" from inside a Bootstrap worker session.\n');
		return DAEMON_EXIT_CODES.error;
	}
	const brief = typeof values.file === "string" ? await readSubmitBrief(values.file) : undefined;
	return runConfirmedDaemonCommand(action, [target, requestId], values.yes === true, undefined, {
		choice_id: choiceId, decline: values.decline, guidance: values.guidance, brief,
	});
}

async function main(argv: string[]): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(`${usage()}\n`);
		return subcommand ? DAEMON_EXIT_CODES.ok : DAEMON_EXIT_CODES.usage;
	}
	if (subcommand === "monitor") {
		const options = parseMonitorOptions(rest);
		if ("error" in options) {
			process.stderr.write(`${options.error}\n${usage()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		if ("help" in options) {
			process.stdout.write(`${usage()}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		return runMonitor(resolveFactoryStatePath(process.env), options);
	}
	if (subcommand === "status") return runStatus(rest);
	if (subcommand === "viewer") return runViewer(rest);
	if (subcommand === "serve") return runServe(rest);
	if (subcommand === "install" || subcommand === "uninstall") return runServiceChange(subcommand, rest);
	if (subcommand === "apply") return runApply(rest);
	if (subcommand === "add") return runAdd(rest);
	if (subcommand === "remove") return runRemove(rest);
	if (subcommand === "stop") return runStop(rest);
	if (subcommand === "resume") return runResume(rest);
	if (subcommand === "cancel") return runCancel(rest);
	if (subcommand === "discard") return runDiscard(rest);
	if (subcommand === "retry") return runRetry(rest);
	if (subcommand === "submit") return runSubmit(rest);
	if (subcommand === "run") return runRunCommand(rest, {
		env: process.env, cwd: process.cwd(), bootstrapPath: BOOTSTRAP_EXTENSION_PATH, readBrief: readSubmitBrief,
		respond: (socketPath, factoryId, requestId, answers, abandon) => runConfirmedDaemonCommand("respond", [factoryId, requestId], false, undefined, answers, { socketPath, out: process.stderr, abandon }),
	});
	if (subcommand === "respond" || subcommand === "clear") return runDecision(subcommand, rest);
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
