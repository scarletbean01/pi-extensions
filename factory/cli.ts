import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isInputFinal } from "../bootstrap/factory-records.ts";
import { clipGraphText } from "../bootstrap/graph-view.ts";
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
	FactoryStatusNotFoundError,
	formatStatusDetail,
	formatStatusList,
	readFactoryStatusDetail,
	readFactoryStatusList,
	stripTerminalControl,
	type StatusDetailResult,
	type StatusFactoryRow,
	type StatusListResult,
} from "./status.ts";
import { createViewerReader } from "./viewer/server.ts";

const BOOTSTRAP_EXTENSION_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bootstrap.ts");
const MAX_CONFIRM_REPROMPTS = 5;

function usage(): string {
	return [
		"Usage:",
		"  pi-factory status [<factory>] [--json] [--all]",
		"  pi-factory monitor [<factory>] [--interval <seconds>] [--all]",
		"  pi-factory serve",
		"  pi-factory add <factory> [--yes]",
		"  pi-factory submit <factory> [reference] [--file <path>] [--reference <ref>] [--json]",
	].join("\n");
}

function writeMessages(messages: DaemonResponse["messages"], stream: NodeJS.WriteStream): void {
	for (const msg of messages) {
		if (msg.level === "error") stream.write(`${msg.text}\n`);
		else if (msg.level === "warning") process.stderr.write(`${msg.text}\n`);
	}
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

function cleanMonitorText(value: string): string {
	return value
		.toWellFormed()
		.replace(/[\r\n\t\u2028\u2029]+/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "")
		.replace(/[\u202a-\u202e\u2066-\u2069\p{Cf}]/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

function fitMonitorLine(line: string, width: number): string {
	if (clipGraphText(line, width) === line) return line;
	let fitted = "";
	for (const word of line.trim().split(/\s+/u)) {
		const candidate = fitted ? `${fitted} ${word}` : word;
		if (clipGraphText(candidate, width) !== candidate) break;
		fitted = candidate;
	}
	while (fitted && clipGraphText(`${fitted}…`, width) !== `${fitted}…`) {
		const lastSpace = fitted.lastIndexOf(" ");
		if (lastSpace < 0) {
			fitted = "";
			break;
		}
		fitted = fitted.slice(0, lastSpace);
	}
	return fitted ? `${fitted}…` : clipGraphText("…", width);
}

function stoppedLabel(stopped: boolean | null): string {
	return stopped === true ? "stopped" : stopped === false ? "active" : "unknown";
}

function managementLabel(row: StatusFactoryRow): string {
	return row.control_error ? "control uncertain" : row.management ?? "unknown";
}

function listStateLabel(row: StatusFactoryRow): string {
	if (row.summary.evidence === "unavailable") return "uncertain";
	return row.uncertain && row.summary.state !== "uncertain" ? `${row.summary.state} uncertain` : row.summary.state;
}

function formatMonitorList(result: StatusListResult, showAll: boolean, height: number): string {
	const groups: string[][] = [];
	for (const row of result.factories) {
		const lines = [
			`Factory: ${cleanMonitorText(row.name)}`,
			`Version: ${cleanMonitorText(row.current_version)}`,
			`Mgmt: ${managementLabel(row)}`,
			`Stopped: ${stoppedLabel(row.stopped)}`,
			`State: ${listStateLabel(row)}`,
		];
		if (row.summary.evidence === "available" && row.summary.progress) {
			lines.push(`Progress: ${row.summary.progress.finished}/${row.summary.progress.total} finished`);
		}
		lines.push(
			`Queue: ${row.summary.evidence === "available" ? row.summary.queue_depth : "unknown"}`,
			`Attention: ${row.summary.evidence === "available" ? row.summary.attention_count : "unknown"}`,
		);
		if (row.uncertain || row.summary.evidence === "unavailable") lines.push("Evidence: uncertain/damaged");
		groups.push(lines);
	}
	for (const row of result.damaged) {
		groups.push([
			`Factory: ${cleanMonitorText(row.name)}`,
			`Version: ${cleanMonitorText(row.current_version)}`,
			"Mgmt: unknown",
			"Stopped: unknown",
			"State: uncertain",
			"Queue: unknown",
			"Attention: unknown",
			"Evidence: damaged/uncertain",
		]);
	}
	if (showAll) {
		for (const row of result.deleted) {
			groups.push([
				`Factory: ${cleanMonitorText(row.name)}`,
				`Version: ${cleanMonitorText(row.current_version)}`,
				`Mgmt: ${row.management}`,
				"Stopped: unknown",
				"State: deleted",
				"Queue: n/a",
				"Attention: n/a",
			]);
		}
	}
	if (groups.length === 0) {
		return result.deleted.length > 0
			? `No active factories published (${result.deleted.length} deleted; pass --all to show).`
			: "No factories published.";
	}
	const lines: string[] = [];
	const budget = Math.max(1, height - 2);
	let used = 0;
	let shown = 0;
	for (const group of groups) {
		if (used + group.length > budget) break;
		lines.push(...group);
		used += group.length;
		shown += 1;
	}
	if (shown < groups.length) {
		lines.push(`+${groups.length - shown} more factory records; use status for full view`);
	}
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
	const formatted = formatStatusDetail(detail, width).split("\n");
	const start = formatted.findIndex(line => line.startsWith("Run graph:"));
	if (start < 0) return ["Run graph: unavailable"];
	const end = formatted.findIndex((line, index) => index > start && (line === "Nodes:" || line === "Pending direction requests:"));
	const section = formatted.slice(start, end < 0 ? formatted.length : end).filter(Boolean);
	if (section.length <= 3) return section.map(line => fitMonitorLine(line, width));
	return [
		fitMonitorLine(section[0]!, width),
		fitMonitorLine(section[1]!, width),
		`+${section.length - 2} more graph lines`,
	].map(line => fitMonitorLine(line, width));
}

function detailMonitorLines(detail: StatusDetailResult, width: number): string[] {
	const f = detail.factory;
	const lines = [
		fitMonitorLine(`Factory: ${cleanMonitorText(f.name)}`, width),
		fitMonitorLine(`Version: ${cleanMonitorText(f.current_version)}`, width),
		fitMonitorLine(`Mgmt: ${f.control_error ? "control uncertain" : f.deleted ? "deleted" : f.management ?? "unknown"}`, width),
		fitMonitorLine(`Stopped: ${stoppedLabel(f.stopped)}`, width),
		fitMonitorLine(`State: ${cleanMonitorText(detail.state)}${detail.uncertain && detail.state !== "uncertain" ? " uncertain" : ""}`, width),
	];
	if (detail.damaged || detail.evidence === "unavailable" || detail.uncertain || detail.uncertainty.length > 0) {
		lines.push(detail.damaged ? "Evidence: damaged/uncertain" : "Evidence: uncertain");
	}
	const attentionCount = detail.attention && detail.attention.readable && !detail.attention.deleted
		? detail.attention.total
		: detail.uncertain ? "unknown" : 0;
	lines.push(`Attention: ${attentionCount}`);
	const attentionItem = detail.attention?.items[0];
	if (attentionItem) {
		const label = [attentionItem.source, attentionItem.requestState, attentionItem.outcome, attentionItem.reference ?? attentionItem.linkReference]
			.filter((value): value is string => Boolean(value))
			.map(cleanMonitorText)
			.join(" ");
		lines.push(fitMonitorLine(`Attention item: ${label}`, width));
	}
	lines.push(...queueMonitorLines(detail, width));
	lines.push(...graphMonitorLines(detail, width));
	lines.push(`Nodes: ${detail.nodes.length}`);
	for (const node of detail.nodes.slice(0, 2)) {
		lines.push(fitMonitorLine(`Node: ${cleanMonitorText(node.id)} · ${node.parked ? "parked" : node.status}`, width));
	}
	if (detail.nodes.length > 2) lines.push(`+${detail.nodes.length - 2} more nodes`);
	if (detail.pending_requests.length > 0) {
		lines.push(`Requests: ${detail.pending_requests.length} pending`);
		lines.push(fitMonitorLine(`Question: ${cleanMonitorText(detail.pending_requests[0]!.question)}`, width));
		if (detail.pending_requests.length > 1) lines.push(`+${detail.pending_requests.length - 1} more requests`);
	}
	return lines;
}

function readMonitorStatusText(statePath: string, options: MonitorOptions, width: number, height: number): string {
	const reader = createViewerReader({ statePath, env: process.env });
	return options.target !== undefined
		? detailMonitorLines(readFactoryStatusDetail(reader, options.target), width).join("\n")
		: formatMonitorList(readFactoryStatusList(reader), options.showAll, height);
}

function readStatusText(statePath: string, target: string | undefined, showAll: boolean, width: number): string {
	const reader = createViewerReader({ statePath, env: process.env });
	return target !== undefined
		? formatStatusDetail(readFactoryStatusDetail(reader, target), width)
		: formatStatusList(readFactoryStatusList(reader), { all: showAll });
}

function fitMonitorFrame(header: string, statusText: string, width: number, height: number): string {
	const lines = [header, ...statusText.split("\n")].map(line => fitMonitorLine(line, width));
	if (lines.length <= height) return lines.join("\n");
	const truncation = fitMonitorLine("… output truncated; use status for full view …", width);
	if (height <= 1) return truncation;
	return [...lines.slice(0, height - 1), truncation].join("\n");
}

function readStatusForMonitor(statePath: string, options: MonitorOptions): string {
	const width = Number.isFinite(process.stdout.columns) ? Math.max(4, process.stdout.columns) : 100;
	const height = Number.isFinite(process.stdout.rows) ? Math.max(1, process.stdout.rows) : 24;
	return readMonitorStatusText(statePath, options, width, height);
}

async function runMonitor(statePath: string, options: MonitorOptions): Promise<number> {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		process.stderr.write("pi-factory monitor requires an interactive terminal; use pi-factory status instead.\n");
		return 2;
	}
	let initialStatus: string;
	try {
		initialStatus = readStatusForMonitor(statePath, options);
	} catch (error) {
		if (error instanceof FactoryStatusNotFoundError) {
			process.stderr.write(`${error.message}\n`);
			return 1;
		}
		initialStatus = `Status unavailable: ${error instanceof Error ? error.message : String(error)}`;
	}
	let stopping = false;
	let suspended = false;
	let wakeWait: (() => void) | undefined;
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
		wakeWait?.();
	};
	const onQuit = () => {
		onSignal();
		setImmediate(() => process.exit(0));
	};
	const onSuspend = () => {
		if (stopping || suspended) return;
		suspended = true;
		leaveAlternateScreen();
		process.kill(process.pid, "SIGSTOP");
	};
	const onContinue = () => {
		if (stopping || !suspended) return;
		suspended = false;
		enterAlternateScreen();
		wakeWait?.();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGQUIT", onQuit);
	process.on("SIGTERM", onSignal);
	process.on("SIGHUP", onSignal);
	process.on("SIGTSTP", onSuspend);
	process.on("SIGCONT", onContinue);
	try {
		enterAlternateScreen();
		while (!stopping) {
			let statusText = initialStatus;
			initialStatus = "";
			if (!statusText) {
				try {
					statusText = readStatusForMonitor(statePath, options);
				} catch (error) {
					statusText = `Status unavailable: ${error instanceof Error ? error.message : String(error)}`;
				}
			}
			const width = Number.isFinite(process.stdout.columns) ? Math.max(1, process.stdout.columns) : 80;
			const height = Number.isFinite(process.stdout.rows) ? Math.max(1, process.stdout.rows) : 24;
			const seconds = options.intervalMs / 1000;
			const header = `monitor ${seconds}s · Ctrl-C`;
			const frame = fitMonitorFrame(header, statusText, width, height);
			process.stdout.write(`\u001b[2J\u001b[H${frame}`);
			await new Promise<void>(resolve => {
				const timer = setTimeout(() => {
					wakeWait = undefined;
					resolve();
				}, options.intervalMs);
				wakeWait = () => {
					clearTimeout(timer);
					wakeWait = undefined;
					resolve();
				};
			});
		}
		return 0;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGQUIT", onQuit);
		process.off("SIGTERM", onSignal);
		process.off("SIGHUP", onSignal);
		process.off("SIGTSTP", onSuspend);
		process.off("SIGCONT", onContinue);
		leaveAlternateScreen();
	}
}

async function main(argv: string[]): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(`${usage()}\n`);
		return subcommand ? 0 : 2;
	}
	if (subcommand !== "status" && subcommand !== "monitor") {
		process.stderr.write(`Unknown subcommand: ${subcommand}\n${usage()}\n`);
		return 2;
	}
	if (subcommand === "monitor") {
		const options = parseMonitorOptions(rest);
		if ("error" in options) {
			process.stderr.write(`${options.error}\n${usage()}\n`);
			return 2;
		}
		if ("help" in options) {
			process.stdout.write(`${usage()}\n`);
			return 0;
		}
		return runMonitor(resolveFactoryStatePath(process.env), options);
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
			const detail = readFactoryStatusDetail(createViewerReader({ statePath, env: process.env }), target);
			process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
		} else {
			const width = process.stdout.isTTY && Number.isFinite(process.stdout.columns)
				? Math.max(4, process.stdout.columns)
				: 100;
			process.stdout.write(`${readStatusText(statePath, target, false, width)}\n`);
		}
		return DAEMON_EXIT_CODES.ok;
	}
	const result = readFactoryStatusList(reader, daemon);
	if (asJson) {
		const result = readFactoryStatusList(createViewerReader({ statePath, env: process.env }));
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`${readStatusText(statePath, undefined, showAll, 100)}\n`);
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

async function main(argv: string[]): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(`${usage()}\n`);
		return subcommand ? DAEMON_EXIT_CODES.ok : DAEMON_EXIT_CODES.usage;
	}
	if (subcommand === "status") return runStatus(rest);
	if (subcommand === "serve") return runServe(rest);
	if (subcommand === "add") return runAdd(rest);
	if (subcommand === "submit") return runSubmit(rest);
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
