import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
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
	promptConfirmation,
	promptOptionalLine,
	rawDaemonSocketPath,
	resolveDaemonSocketPath,
	resolveFactoryStatePath,
	runDaemonServe,
	sendDaemonRequest,
	type DaemonRequest,
	type DaemonResponse,
	type DaemonStatusInfo,
} from "./daemon.ts";
import {
	FactoryStatusNotFoundError,
	readFactoryStatusDetail,
	readFactoryStatusList,
	resolveFactoryTarget,
	type StatusDetailResult,
	type StatusListResult,
	stripTerminalControl,
} from "./status.ts";
import { formatStatusDetail, formatStatusList, monitorDaemonLine, monitorDetail, monitorList } from "./status-view.ts";
import { colorEnabled, fitLine, paintRow } from "./terminal-text.ts";
import {
	changeService,
	describeServiceChange,
	formatDaemonStartAdvice,
} from "./service.ts";
import { commandHelpText, manPage, overviewText, usageText } from "./help.ts";
import { runRunCommand } from "./run.ts";
import { formatReceipt } from "./receipt.ts";
import { getFactoryViewerStatus, startFactoryViewer, stopFactoryViewer } from "./viewer-command.ts";
import { createViewerReader } from "./viewer/server.ts";
import {
	buildQueueView,
	formatDiscardFactoryChoice,
	formatFactoryChoiceItem,
	formatRemovableInputChoice,
	formatRespondRequestChoice,
	formatRetryChoiceEntry,
	formatRetryFactoryChoice,
	isClearChoices,
	isDiscardChoices,
	isFactoryChoices,
	isRespondChoices,
	isRetryChoices,
	queueRowStateLabel,
	sanitizeBriefPreview,
} from "./queue.ts";
import { runChooser } from "./chooser.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BOOTSTRAP_EXTENSION_PATH = resolve(REPO_ROOT, "bootstrap.ts");
const MAX_CONFIRM_REPROMPTS = 5;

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

async function runReceipt(rest: string[]): Promise<number> {
	const usage = "Usage: pi-factory receipt [<factory> [<input>]] [--json]\n       --json and non-interactive use require both <factory> and <input>.";
	let parsed;
	try {
		parsed = parseArgs({ args: rest, options: { json: { type: "boolean" } }, allowPositionals: true });
	} catch (error) {
		process.stderr.write(`${safeCommandText(formatCommandError(error).message)}\n${usage}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	const [target, input] = parsed.positionals;
	if (parsed.positionals.length > 2 || parsed.positionals.some(arg => !arg.trim()) ||
		(input === undefined && (parsed.values.json || !process.stdin.isTTY || !process.stderr.isTTY))) {
		process.stderr.write(`${usage}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	try {
		const reader = createViewerReader({ statePath: resolveFactoryStatePath(process.env), env: process.env });
		const selection = input !== undefined && target !== undefined
			? { ...resolveFactoryTarget(reader, target), input }
			: await chooseReceipt(reader, target);
		if (!selection) return DAEMON_EXIT_CODES.ok;
		const { factoryId, factoryName } = selection;
		const receipt = reader.op({ action: "receipt", factory_id: factoryId, input: selection.input });
		process.stdout.write(`${parsed.values.json ? JSON.stringify(receipt, null, 2) : formatReceipt(factoryName, receipt)}\n`);
		return DAEMON_EXIT_CODES.ok;
	} catch (error) {
		process.stderr.write(`${safeCommandText(formatCommandError(error).message)}\n`);
		return DAEMON_EXIT_CODES.error;
	}
}

async function chooseReceipt(reader: ReturnType<typeof createViewerReader>, target: string | undefined) {
	const factories = target === undefined
		? reader.op({ action: "identities" }).map(row => ({ factoryId: row.factory_id, factoryName: row.name }))
		: [resolveFactoryTarget(reader, target)];
	let skipped = false;
	const choices = factories.flatMap(factory => {
		try {
			const view = reader.op({ action: "inspect", factory_id: factory.factoryId });
			return view.queue.length > 0 ? [{ ...factory, view }] : [];
		} catch (error) {
			if (target !== undefined) throw error;
			skipped = true;
			const diagnostic = `${factory.factoryName} (${factory.factoryId}): ${formatCommandError(error).message}`;
			process.stderr.write(`Warning: Skipping ${stripTerminalControl(diagnostic)}\n`);
			return [];
		}
	});
	if (choices.length === 0) {
		if (skipped) throw new Error("Could not browse receipts from any factory.");
		process.stderr.write(target === undefined ? "No factories have receipts.\n" : "This factory has no receipts.\n");
		return undefined;
	}
	const factoryIndex = choices.length === 1 ? 0 : await runChooser("Select a factory with receipts",
		choices.map(factory => `${factory.factoryName} (${factory.view.queue.length} inputs) [${factory.factoryId}]`));
	if (factoryIndex === undefined) return undefined;
	const { factoryId, factoryName, view } = choices[factoryIndex]!;
	const recordedOutcomes = new Map(view.outcomes?.map(row => [row.input_id, row.current.outcome]));
	const briefs = new Map(view.queue.map(item => [item.input_id, item.brief]));
	const newestFirst = buildQueueView(view).inputs.toReversed();
	const labels = newestFirst.map(row => {
		const state = queueRowStateLabel(row);
		const outcome = row.run_outcome?.replaceAll("_", " ");
		const details = [state];
		if (outcome && !state.includes(outcome)) details.push(outcome);
		const recorded = recordedOutcomes.get(row.input_id);
		if (recorded) details.push(recorded);
		const brief = sanitizeBriefPreview(briefs.get(row.input_id) ?? "", Infinity) || "(empty brief)";
		return `#${row.queue_position} [${details.join("; ")}] ${brief}`;
	});
	const index = await runChooser(`Select an input from ${factoryName}`, labels);
	if (index === undefined) return undefined;
	return { factoryId, factoryName, input: newestFirst[index]!.input_id };
}

async function runStatus(rest: string[]): Promise<number> {
	let asJson = false;
	let showAll = false;
	let verbose = false;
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
		} else if (!positionalOnly && arg === "--verbose") {
			verbose = true;
		} else if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		} else if (target === undefined) {
			target = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}

	const statePath = resolveFactoryStatePath(process.env);
	const daemon = await probeDaemonForStatus(process.env);
	const daemonStartAdvice = daemon.running ? undefined : formatDaemonStartAdvice(process.env);
	const reader = createViewerReader({ statePath, env: process.env });
	// Piped text is never wrapped, so a command stays on one line.
	const view = {
		width: process.stdout.isTTY && process.stdout.columns >= 40 ? process.stdout.columns : Infinity,
		color: colorEnabled(process.env, process.stdout),
		verbose,
		daemonStartAdvice,
	};
	if (target !== undefined) {
		if (showAll) {
			process.stderr.write(`--all cannot be combined with a factory target\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		const detail = readFactoryStatusDetail(reader, target, daemon);
		if (asJson) {
			process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
		} else {
			process.stdout.write(`${formatStatusDetail(detail, view)}\n`);
		}
		return DAEMON_EXIT_CODES.ok;
	}
	const result = readFactoryStatusList(reader, daemon);
	if (asJson) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`${formatStatusList(result, { ...view, all: showAll })}\n`);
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
	route: { socketPath?: string; out: NodeJS.WriteStream; abandon?: AbortSignal; onData?: (data: unknown) => void } = { out: process.stdout },
): Promise<number> {
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write(`Refusing to run changing command "${action}" from inside a Bootstrap worker session.\n`);
		return DAEMON_EXIT_CODES.error;
	}
	const socketPath = route.socketPath ?? resolveDaemonSocketPath(process.env);
	const request = { action, args, answers };
	const decision = action === "respond" || action === "clear";
	const display = decision || action === "apply" ? safeCommandText : (text: string) => text;
	const send = async (confirmed: boolean, digest?: string) => {
		try {
			return await sendDaemonRequest(socketPath, {
				...request, confirmed, ...(digest === undefined ? {} : { confirmation_digest: digest }),
			}, confirmed ? confirmedTimeoutMs : undefined);
		} catch (error) {
			// Apply with an explicit route is run's private manager, not the public daemon.
			if (action !== "apply" || route.socketPath === undefined) throw error;
			if (error instanceof DaemonConnectionLostError && confirmed) {
				throw new Error("Lost the private manager after sending the confirmed publication. The outcome is unclear; check `pi-factory status` before retrying.", { cause: error });
			}
			if (error instanceof DaemonDownError || error instanceof DaemonConnectionLostError) {
				throw new Error("Lost the private manager before publication was confirmed. No input was started.", { cause: error });
			}
			throw error;
		}
	};
	let res = await send(false);
	for (let attempt = 0; !res.ok && res.confirmation_required; attempt++) {
		const rawPrompt = res.confirmation_required;
		const prompt = {
			...rawPrompt,
			title: display(rawPrompt.title),
			message: display(rawPrompt.message),
		};
		if (route.abandon?.aborted) return DAEMON_EXIT_CODES.error;
		if (yes) {
			if (attempt > 0) {
				process.stderr.write(`${prompt.title}\n${prompt.message}\n`);
				process.stderr.write("Target changed before confirmation completed; re-run with --yes to confirm the updated facts.\n");
				return DAEMON_EXIT_CODES.usage;
			}
			res = await send(true, prompt.digest);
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
		if (!accepted || route.abandon?.aborted) {
			process.stderr.write("Cancelled; nothing changed.\n");
			return DAEMON_EXIT_CODES.error;
		}
		res = await send(true, prompt.digest);
	}
	if (!res.ok) {
		writeMessages(res.messages, process.stderr, display);
		if (action === "discard" && res.error === "Discard input not found") {
			process.stderr.write("The factory daemon did not recognize that input (if it is running a previous version, restart it so it runs the same version as this command).\n");
		} else if (action === "retry" && args.length === 2 && res.error.startsWith("Usage: /factory retry <factory> <input-id> <previous-attempt-id>")) {
			process.stderr.write("The factory daemon did not support omitting the attempt ID; restart it so it runs the same version as this command.\n");
		} else {
			process.stderr.write(`${display(res.error)}\n`);
		}
		return DAEMON_EXIT_CODES.error;
	}
	writeMessages(res.messages, process.stderr, display);
	if (res.data !== undefined && !decision) {
		if (route.onData) route.onData(res.data);
		else route.out.write(`${JSON.stringify(res.data, null, 2)}\n`);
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
		parsed = parseArgs({ args, options: { yes: { type: "boolean", short: "y" }, force: { type: "boolean" } }, allowPositionals: true });
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help}\n`);
		return DAEMON_EXIT_CODES.usage;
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
		parsed = parseArgs({ args: rest, options: { yes: { type: "boolean", short: "y" } }, allowPositionals: true });
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usageText()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (parsed.positionals.length > 2) {
		process.stderr.write(`Unexpected argument: ${parsed.positionals[2]}\n${usageText()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	const [target, inputId] = parsed.positionals;
	const yes = parsed.values.yes === true;
	if (inputId !== undefined) {
		return runConfirmedDaemonCommand("discard", parsed.positionals, yes, undefined, yes ? { require_exact_input: true } : undefined);
	}
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write('Refusing to run changing command "discard" from inside a Bootstrap worker session.\n');
		return DAEMON_EXIT_CODES.error;
	}
	if (!process.stdin.isTTY || !process.stderr.isTTY) {
		process.stderr.write(`Without an <input-id>, pi-factory discard needs a terminal to show its list; nothing changed.\n${usageText()}\n`);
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
		const index = await runChooser(title, labels.map(stripTerminalControl));
		if (index === undefined) process.stderr.write("Cancelled; nothing changed.\n");
		return index;
	};
	const { factories } = res.data;
	if (factories.length === 0) {
		process.stdout.write(`${safeCommandText(res.data.empty_message)}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	let factoryIndex: number | undefined;
	if (factories.length === 1) {
		factoryIndex = 0;
		if (target === undefined) {
			const only = factories[0]!;
			process.stderr.write(`Selected factory: ${stripTerminalControl(only.factory_name)} (${stripTerminalControl(only.factory_id)})\n`);
		}
	} else {
		factoryIndex = await choose("Select a factory to discard or cancel work from", factories.map(formatDiscardFactoryChoice));
	}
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

async function pickFactoryFromDaemon(
	action: "add" | "remove" | "stop" | "resume" | "cancel",
	title: string,
	options: { alwaysPrompt?: boolean } = {},
): Promise<{ status: "picked"; factoryId: string } | { status: "exit"; code: number }> {
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write(`Refusing to run changing command "${action}" from inside a Bootstrap worker session.\n`);
		return { status: "exit", code: DAEMON_EXIT_CODES.error };
	}
	if (!process.stdin.isTTY || !process.stderr.isTTY) {
		process.stderr.write(`Missing factory target\n${usageText()}\n`);
		return { status: "exit", code: DAEMON_EXIT_CODES.usage };
	}
	const res = await sendDaemonRequest(resolveDaemonSocketPath(process.env), { action, args: [] });
	if (!res.ok) {
		writeMessages(res.messages, process.stderr, safeCommandText);
		process.stderr.write(`${safeCommandText(res.error)}\n`);
		return { status: "exit", code: DAEMON_EXIT_CODES.error };
	}
	writeMessages(res.messages, process.stderr, safeCommandText);
	if (!isFactoryChoices(res.data)) {
		throw new Error(`The factory daemon did not return a ${action} list; restart it so it runs the same version as this command.`);
	}
	const { factories } = res.data;
	if (factories.length === 0) {
		process.stdout.write(`${safeCommandText(res.data.empty_message)}\n`);
		return { status: "exit", code: DAEMON_EXIT_CODES.ok };
	}
	if (factories.length === 1 && !options.alwaysPrompt) {
		const only = factories[0]!;
		process.stderr.write(`Selected factory: ${stripTerminalControl(only.factory_name)} (${stripTerminalControl(only.factory_id)})\n`);
		return { status: "picked", factoryId: only.factory_id };
	}
	const idx = await runChooser(title, factories.map(formatFactoryChoiceItem));
	if (idx === undefined) {
		process.stderr.write("Cancelled; nothing changed.\n");
		return { status: "exit", code: DAEMON_EXIT_CODES.error };
	}
	return { status: "picked", factoryId: factories[idx]!.factory_id };
}

async function runResume(rest: string[]): Promise<number> {
	let target: string | undefined;
	let positionalOnly = false;
	for (const arg of rest) {
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		if (target === undefined) {
			target = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (!target) {
		// Bare `resume` always shows the chooser even with one candidate, because it asks no confirmation.
		const picked = await pickFactoryFromDaemon("resume", "Select a stopped factory to resume", { alwaysPrompt: true });
		if (picked.status === "exit") return picked.code;
		target = picked.factoryId;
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
		} else if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		} else if (positional.length < 3) {
			positional.push(arg);
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (positional.length <= 1) {
		if (isBootstrapWorkerSession(process.env)) {
			process.stderr.write('Refusing to run changing command "retry" from inside a Bootstrap worker session.\n');
			return DAEMON_EXIT_CODES.error;
		}
		if (!process.stdin.isTTY || !process.stderr.isTTY) {
			process.stderr.write(`Usage: pi-factory retry [<factory> [<input> [previous-attempt-id]]] [--yes]\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		const res = await sendDaemonRequest(resolveDaemonSocketPath(process.env), { action: "retry", args: positional });
		if (!res.ok) {
			if (res.error.startsWith("Usage: /factory retry")) {
				process.stderr.write("The factory daemon did not return a retry list; restart it so it runs the same version as this command.\n");
				return DAEMON_EXIT_CODES.error;
			}
			writeMessages(res.messages, process.stderr, safeCommandText);
			process.stderr.write(`${safeCommandText(res.error)}\n`);
			return DAEMON_EXIT_CODES.error;
		}
		writeMessages(res.messages, process.stderr, safeCommandText);
		if (!isRetryChoices(res.data)) {
			throw new Error("The factory daemon did not return a retry list; restart it so it runs the same version as this command.");
		}
		const { factories } = res.data;
		if (factories.length === 0) {
			process.stdout.write(`${safeCommandText(res.data.empty_message)}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		let factoryIndex: number | undefined;
		if (factories.length === 1) {
			factoryIndex = 0;
			if (positional.length === 0) {
				const only = factories[0]!;
				process.stderr.write(`Selected factory: ${stripTerminalControl(only.factory_name)} (${stripTerminalControl(only.factory_id)})\n`);
			}
		} else {
			factoryIndex = await runChooser("Select a factory with a retryable launch", factories.map(formatRetryFactoryChoice));
			if (factoryIndex === undefined) {
				process.stderr.write("Cancelled; nothing changed.\n");
				return DAEMON_EXIT_CODES.error;
			}
		}
		const chosen = factories[factoryIndex]!;
		const entryIndex = await runChooser(
			`Select a retryable launch in ${stripTerminalControl(chosen.factory_name)} (${stripTerminalControl(chosen.factory_id)})`,
			chosen.entries.map(formatRetryChoiceEntry),
		);
		if (entryIndex === undefined) {
			process.stderr.write("Cancelled; nothing changed.\n");
			return DAEMON_EXIT_CODES.error;
		}
		const entry = chosen.entries[entryIndex]!;
		return runConfirmedDaemonCommand("retry", [chosen.factory_id, entry.input_id, entry.attempt_id], yes, DEFAULT_RETRY_REQUEST_TIMEOUT_MS, yes ? { require_exact_input: true } : undefined);
	}
	if (positional.length < 2 || positional.length > 3) {
		process.stderr.write(`Usage: pi-factory retry [<factory> [<input> [previous-attempt-id]]] [--yes]\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (yes && positional.length !== 3) {
		process.stderr.write(`With --yes, retry requires both the exact input and the previous attempt ID.\nUsage: pi-factory retry <factory> <input> <previous-attempt-id> --yes\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	return runConfirmedDaemonCommand("retry", positional, yes, DEFAULT_RETRY_REQUEST_TIMEOUT_MS, yes ? { require_exact_input: true } : undefined);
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
		} else if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		} else if (target === undefined) {
			target = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (!target) {
		const titles: Record<"add" | "remove" | "stop" | "cancel", string> = {
			add: "Select an unmanaged factory to add to the daemon",
			remove: "Select a daemon-managed factory to remove",
			stop: "Select a factory to stop",
			cancel: "Select a factory whose running input to cancel",
		};
		const picked = await pickFactoryFromDaemon(action, titles[action]);
		if (picked.status === "exit") return picked.code;
		target = picked.factoryId;
	}
	return runConfirmedDaemonCommand(action, [target], yes);
}

async function runServiceChange(action: "install" | "uninstall", args: string[]): Promise<number> {
	const help = `Usage: pi-factory ${action} [--yes]`;
	let parsed;
	try {
		parsed = parseArgs({ args, options: { yes: { type: "boolean", short: "y" } }, allowPositionals: false });
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${help}\n`);
		return DAEMON_EXIT_CODES.usage;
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

async function runViewer(rest: string[]): Promise<number> {
	const viewerUsage = "Usage: pi-factory viewer [status | stop]";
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
		process.stderr.write(`Unexpected argument: ${rest[0]}\n${commandHelpText("serve")}\n`);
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

function parseMonitorOptions(args: string[]): MonitorOptions | { error: string } {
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

function formatMonitorSnapshot(snapshot: MonitorSnapshot, showAll: boolean, width: number, height: number, color: boolean): string[] {
	switch (snapshot.kind) {
		case "detail": return monitorDetail(snapshot.status, { width, color }, height);
		case "list": return monitorList(snapshot.status, { width, color, all: showAll }, height);
		case "unavailable": return [monitorDaemonLine(snapshot.daemon, width), fitLine(`Status unavailable: ${snapshot.message}`, width)];
	}
}

/** `statusLines` are already fitted to the width: they may carry colour, so they are not refitted here. */
function fitMonitorFrame(header: string, statusLines: string[], width: number, height: number, color: boolean): string[] {
	// In a collapsed pane, keep liveness and the first status row ahead of the banner.
	if (height <= 3) return statusLines.slice(0, height);
	const lines = [paintRow({ text: fitLine(header, width), tone: "dim" }, color), ...statusLines];
	if (lines.length <= height) return lines;
	const truncation = fitLine("… output truncated; use status for full view …", width);
	return [...lines.slice(0, height - 1), truncation];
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
		const color = colorEnabled(process.env, process.stdout);
		const statusLines = formatMonitorSnapshot(snapshot, options.showAll, width, height, color);
		const header = `monitor ${options.intervalMs / 1000}s · Ctrl-C`;
		enterAlternateScreen();
		const lines = fitMonitorFrame(header, statusLines, width, height, color);
		// Overwrite in place inside a synchronized update (mode 2026), so a refresh does not flicker. Each row is
		// erased before it is written: erasing after a full-width row would take its last cell with it.
		const tail = lines.length < height ? `\u001b[${lines.length + 1};1H\u001b[J` : "";
		process.stdout.write(`\u001b[?2026h\u001b[H${lines.map(line => `\u001b[2K${line}`).join("\n")}${tail}\u001b[?2026l`);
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
		`Queue number: ${receipt.queue_position}`,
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
		if (!positionalOnly && arg === "--json") {
			asJson = true;
			continue;
		}
		if (!positionalOnly && (arg === "--file" || arg === "-f" || arg.startsWith("--file="))) {
			if (filePath !== undefined) {
				process.stderr.write(`--file specified more than once\n${usageText()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			const value = arg.startsWith("--file=") ? arg.slice("--file=".length) : rest[++i];
			if (value === undefined || (value === "" && !arg.startsWith("--file="))) {
				process.stderr.write(`Missing path for --file\n${usageText()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			if (!value) {
				process.stderr.write(`--file path cannot be empty\n${usageText()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			filePath = value;
			continue;
		}
		if (!positionalOnly && (arg === "--reference" || arg === "--ref" || arg.startsWith("--reference=") || arg.startsWith("--ref="))) {
			if (flagRef !== undefined) {
				process.stderr.write(`--reference specified more than once\n${usageText()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			const eqIdx = arg.indexOf("=");
			const value = eqIdx !== -1 ? arg.slice(eqIdx + 1) : rest[++i];
			if (value === undefined || value === "") {
				process.stderr.write(`Missing value for --reference\n${usageText()}\n`);
				return DAEMON_EXIT_CODES.usage;
			}
			flagRef = value;
			continue;
		}
		if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		if (target === undefined) {
			target = arg;
		} else if (positionalRef === undefined) {
			positionalRef = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
	}
	if (!target) {
		process.stderr.write(`Missing factory target\n${usageText()}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (positionalRef !== undefined && flagRef !== undefined) {
		process.stderr.write(`Pass submission reference either positionally or with --reference, not both\n${usageText()}\n`);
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
		process.stderr.write(`${message}\n${usageText()}\n`);
		return DAEMON_EXIT_CODES.usage;
	};
	const options: ParseArgsConfig["options"] = {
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
	const [target, requestId, choiceId] = positionals;
	if (action === "clear") {
		if (isBootstrapWorkerSession(process.env)) {
			process.stderr.write('Refusing to run changing command "clear" from inside a Bootstrap worker session.\n');
			return DAEMON_EXIT_CODES.error;
		}
		if (positionals.length > 1) return invalid("Clear takes at most one factory target.");
		const isInteractive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
		let reason = typeof values.reason === "string" && values.reason.trim() ? values.reason.trim() : undefined;
		let evidence = typeof values.evidence === "string" && values.evidence.trim() ? values.evidence.trim() : undefined;
		let acknowledged = values["acknowledge-unknown-effects"] === true;
		if (!isInteractive) {
			if (!target) return invalid("Clear requires exactly one factory target.");
			if (!reason || !evidence) return invalid("Clear requires both --reason and --evidence.");
			if (!acknowledged) return invalid("Clear requires --acknowledge-unknown-effects; --yes does not acknowledge unknown past effects.");
			return runConfirmedDaemonCommand(action, [target], values.yes === true, undefined, {
				reason, evidence, acknowledged_unknown_effects: true,
			});
		}
		let clearTarget = target;
		if (!clearTarget) {
			const res = await sendDaemonRequest(resolveDaemonSocketPath(process.env), { action: "clear", args: [] });
			if (!res.ok) {
				writeMessages(res.messages, process.stderr, safeCommandText);
				process.stderr.write(`${safeCommandText(res.error)}\n`);
				return DAEMON_EXIT_CODES.error;
			}
			if (!isClearChoices(res.data)) {
				throw new Error("The factory daemon did not return a clear list; restart it so it runs the same version as this command.");
			}
			for (const item of res.data.ineligible) {
				process.stderr.write(`Ineligible: ${stripTerminalControl(item.factory_name)} (${stripTerminalControl(item.factory_id)}) — ${stripTerminalControl(item.reason)}\n`);
			}
			if (res.data.factories.length === 0) {
				if (res.data.ineligible.length > 0) {
					process.stderr.write(`${safeCommandText(res.data.empty_message)}\n`);
					return DAEMON_EXIT_CODES.error;
				}
				process.stdout.write(`${safeCommandText(res.data.empty_message)}\n`);
				return DAEMON_EXIT_CODES.ok;
			}
			if (res.data.factories.length === 1) {
				const only = res.data.factories[0]!;
				process.stderr.write(`Selected factory: ${stripTerminalControl(only.factory_name)} (${stripTerminalControl(only.factory_id)})\n`);
				clearTarget = only.factory_id;
			} else {
				const idx = await runChooser("Select an eligible held factory to clear", res.data.factories.map(formatFactoryChoiceItem));
				if (idx === undefined) {
					process.stderr.write("Cancelled; nothing changed.\n");
					return DAEMON_EXIT_CODES.error;
				}
				clearTarget = res.data.factories[idx]!.factory_id;
			}
		}
		// Check eligibility before prompting for any value (also when all flags are given).
		const check = await sendDaemonRequest(resolveDaemonSocketPath(process.env), {
			action: "clear",
			args: [clearTarget],
			answers: { check_only: true },
		});
		if (!check.ok) {
			if (check.confirmation_required) {
				process.stderr.write("The factory daemon does not support preflight clearance checks; restart it so it runs the same version as this command.\n");
				return DAEMON_EXIT_CODES.error;
			}
			writeMessages(check.messages, process.stderr, safeCommandText);
			process.stderr.write(`${safeCommandText(check.error)}\n`);
			return DAEMON_EXIT_CODES.error;
		}
		const factoryName = (check.data && typeof check.data === "object" && typeof (check.data as { factory_name?: unknown }).factory_name === "string")
			? (check.data as { factory_name: string }).factory_name
			: clearTarget;
		if (!reason) {
			const input = await promptOptionalLine("Reason for clearing this hold: ");
			if (input === undefined || !input.trim()) {
				process.stderr.write("Cancelled; nothing changed.\n");
				return DAEMON_EXIT_CODES.error;
			}
			reason = input.trim();
		}
		if (!evidence) {
			const input = await promptOptionalLine("Evidence that the original work cannot resume: ");
			if (input === undefined || !input.trim()) {
				process.stderr.write("Cancelled; nothing changed.\n");
				return DAEMON_EXIT_CODES.error;
			}
			evidence = input.trim();
		}
		if (!acknowledged) {
			process.stderr.write("Warning: the original run may have changed the checkout in ways that are not recorded, and clearing does not resolve them.\n");
			const typed = await promptOptionalLine(`Type the factory name "${stripTerminalControl(factoryName)}" to acknowledge unknown past effects: `);
			if (typed === undefined || typed !== factoryName) {
				process.stderr.write("Factory name did not match; clearance cancelled and nothing changed.\n");
				return DAEMON_EXIT_CODES.error;
			}
			acknowledged = true;
		}
		return runConfirmedDaemonCommand(action, [clearTarget], values.yes === true, undefined, {
			reason, evidence, acknowledged_unknown_effects: true,
		});
	}
	if (values.file === "") return invalid("--file path cannot be empty.");
	if (values.file === "-" && values.yes !== true) return invalid("--file - requires --yes; use --file <path> to confirm interactively.");
	if (isBootstrapWorkerSession(process.env)) {
		process.stderr.write('Refusing to run changing command "respond" from inside a Bootstrap worker session.\n');
		return DAEMON_EXIT_CODES.error;
	}
	const needsChooser = !target || !requestId || (!values.decline && positionals.length === 2);
	if (needsChooser) {
		if (!process.stdin.isTTY || !process.stderr.isTTY) {
			return invalid("Respond requires a factory, request ID, and either a choice ID or --decline.");
		}
		const listArgs = [target, requestId].filter((x): x is string => x !== undefined);
		const res = await sendDaemonRequest(resolveDaemonSocketPath(process.env), {
			action: "respond",
			args: listArgs,
			answers: { list_choices: true },
		});
		if (!res.ok) {
			if (res.error.startsWith("Usage: /factory respond")) {
				process.stderr.write("The factory daemon did not return a respond list; restart it so it runs the same version as this command.\n");
				return DAEMON_EXIT_CODES.error;
			}
			writeMessages(res.messages, process.stderr, safeCommandText);
			process.stderr.write(`${safeCommandText(res.error)}\n`);
			return DAEMON_EXIT_CODES.error;
		}
		if (!isRespondChoices(res.data)) {
			throw new Error("The factory daemon did not return a respond list; restart it so it runs the same version as this command.");
		}
		const { requests } = res.data;
		if (requests.length === 0) {
			process.stdout.write(`${safeCommandText(res.data.empty_message)}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
		let pickedReq = requests[0]!;
		if (requests.length > 1) {
			const uniqueFactories = [...new Map(requests.map(r => [r.factory_id, r.factory_name])).entries()];
			let pool = requests;
			if (!target && uniqueFactories.length > 1) {
				const facIdx = await runChooser(
					"Select a factory with a pending Direction request",
					uniqueFactories.map(([id, name]) => `${name} (${id}) — ${requests.filter(r => r.factory_id === id).length} pending`),
				);
				if (facIdx === undefined) {
					process.stderr.write("Cancelled; nothing changed.\n");
					return DAEMON_EXIT_CODES.error;
				}
				const chosenFacId = uniqueFactories[facIdx]![0];
				pool = requests.filter(r => r.factory_id === chosenFacId);
			} else if (!target && uniqueFactories.length === 1) {
				process.stderr.write(`Selected factory: ${stripTerminalControl(uniqueFactories[0]![1])} (${stripTerminalControl(uniqueFactories[0]![0])})\n`);
			}
			if (pool.length === 1) {
				pickedReq = pool[0]!;
			} else {
				const reqIdx = await runChooser("Select a pending Direction request", pool.map(formatRespondRequestChoice));
				if (reqIdx === undefined) {
					process.stderr.write("Cancelled; nothing changed.\n");
					return DAEMON_EXIT_CODES.error;
				}
				pickedReq = pool[reqIdx]!;
			}
		} else if (!target) {
			process.stderr.write(`Selected factory: ${stripTerminalControl(pickedReq.factory_name)} (${stripTerminalControl(pickedReq.factory_id)})\n`);
		}
		const optLabels = pickedReq.choices.map(c => {
			const rec = pickedReq.recommendation?.choice_id === c.choice_id ? " (recommended)" : "";
			const route = c.route ? ` → ${c.route}` : "";
			return `${c.choice_id}: ${c.label}${route}${rec}`;
		});
		if (pickedReq.can_decline) optLabels.push("Decline (explicit; not approval)");
		const choiceTitle = `${pickedReq.node_id} asks: ${stripTerminalControl(pickedReq.question)}`;
		const choiceIdx = await runChooser(choiceTitle, optLabels);
		if (choiceIdx === undefined) {
			process.stderr.write("Cancelled; nothing changed.\n");
			return DAEMON_EXIT_CODES.error;
		}
		const pickedDecline = pickedReq.can_decline && choiceIdx === pickedReq.choices.length;
		const chosenOption = pickedDecline ? undefined : pickedReq.choices[choiceIdx]!;
		let guidance = typeof values.guidance === "string" ? values.guidance : undefined;
		let brief = typeof values.file === "string" ? await readSubmitBrief(values.file) : undefined;
		if (pickedReq.exhaustion && chosenOption?.choice_id === "retry") {
			while (brief === undefined) {
				const pathInput = await promptOptionalLine("Replacement brief file path (Enter to cancel): ");
				if (pathInput === undefined || !pathInput.trim()) {
					process.stderr.write("Cancelled; nothing changed.\n");
					return DAEMON_EXIT_CODES.error;
				}
				try {
					brief = await readSubmitBrief(pathInput.trim());
				} catch (error) {
					process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
				}
			}
		} else if (!pickedReq.exhaustion && guidance === undefined) {
			const rawGuidance = await promptOptionalLine("Guidance (optional, Enter for none): ");
			if (rawGuidance === undefined) {
				process.stderr.write("Cancelled; nothing changed.\n");
				return DAEMON_EXIT_CODES.error;
			}
			if (rawGuidance.trim()) guidance = rawGuidance.trim();
		}
		return runConfirmedDaemonCommand(action, [pickedReq.factory_id, pickedReq.request_id], values.yes === true, undefined, {
			choice_id: chosenOption?.choice_id,
			decline: pickedDecline ? true : undefined,
			guidance,
			brief,
		});
	}
	if (!target || !requestId || (values.decline ? positionals.length !== 2 : positionals.length !== 3 || !choiceId)) {
		return invalid("Respond requires a factory, request ID, and either a choice ID or --decline.");
	}
	const brief = typeof values.file === "string" ? await readSubmitBrief(values.file) : undefined;
	return runConfirmedDaemonCommand(action, [target, requestId], values.yes === true, undefined, {
		choice_id: choiceId, decline: values.decline, guidance: values.guidance, brief,
	});
}

function runHelp(rest: string[]): number {
	const [topic] = rest;
	const text = rest.length > 1 ? undefined
		: topic === undefined || topic === "--help" || topic === "-h" ? overviewText()
			: topic === "--man" ? manPage()
				: commandHelpText(topic);
	if (text === undefined) {
		process.stderr.write(`${rest.length > 1 ? "help takes one command" : `Unknown command: ${topic}`}\nUsage: pi-factory help [<command> | --man]\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	process.stdout.write(`${text}\n`);
	return DAEMON_EXIT_CODES.ok;
}

async function main(argv: string[]): Promise<number> {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(`${overviewText()}\n`);
		return subcommand ? DAEMON_EXIT_CODES.ok : DAEMON_EXIT_CODES.usage;
	}
	if (subcommand === "help") return runHelp(rest);
	// Every command's --help shows the same page as `pi-factory help <command>`.
	const optionsEnd = rest.indexOf("--");
	if ((optionsEnd === -1 ? rest : rest.slice(0, optionsEnd)).some(arg => arg === "--help" || arg === "-h")) {
		const help = commandHelpText(subcommand);
		if (help !== undefined) {
			process.stdout.write(`${help}\n`);
			return DAEMON_EXIT_CODES.ok;
		}
	}
	if (subcommand === "monitor") {
		const options = parseMonitorOptions(rest);
		if ("error" in options) {
			process.stderr.write(`${options.error}\n${usageText()}\n`);
			return DAEMON_EXIT_CODES.usage;
		}
		return runMonitor(resolveFactoryStatePath(process.env), options);
	}
	if (subcommand === "status") return runStatus(rest);
	if (subcommand === "receipt") return runReceipt(rest);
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
		apply: async (socketPath, path, { yes, force, abandon }) => {
			let publication: unknown;
			const code = await runConfirmedDaemonCommand("apply", [path, ...(force ? ["--force"] : [])], yes, undefined, undefined, {
				socketPath, out: process.stderr, abandon, onData: data => { publication = data; },
			});
			return { code, publication };
		},
		respond: (socketPath, factoryId, requestId, answers, abandon) => runConfirmedDaemonCommand("respond", [factoryId, requestId], false, undefined, answers, { socketPath, out: process.stderr, abandon }),
	});
	if (subcommand === "respond" || subcommand === "clear") return runDecision(subcommand, rest);
	process.stderr.write(`Unknown subcommand: ${subcommand}\n${usageText()}\n`);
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
