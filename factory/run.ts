/**
 * `pi-factory run`: one **Factory input**, start to final state, without a daemon. The command starts a private
 * manager (a wrapped Pi, as `serve` does) on its own socket, has it claim the factory and accept the input,
 * waits on the stored records, and has it release the factory again.
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { errorMessage } from "../bootstrap/session-store.ts";
import {
	DAEMON_EXIT_CODES,
	DEFAULT_RETRY_REQUEST_TIMEOUT_MS,
	isBootstrapWorkerSession,
	MAX_UNIX_SOCKET_PATH_BYTES,
	probeDaemon,
	resolveDaemonSocketPath,
	resolveFactoryStatePath,
	sendDaemonRequest,
	spawnManagerPi,
	type DaemonAdvanceError,
	type DaemonRequest,
} from "./daemon.ts";
import type { Inspection } from "./operations.ts";
import { RUN_MANAGER_ENV } from "./run-manager.ts";
import { askDirection } from "./run-prompt.ts";
import { holdsCapacity, inputOutcome, waitForStop, type ManagerState, type RunState, type RunStop } from "./run-wait.ts";
import type { WatcherState } from "./scheduler.ts";
import { resolveFactoryTarget, stripTerminalControl, type ViewerReader } from "./status.ts";
import { createViewerReader } from "./viewer/server.ts";

/** Exit codes of `run` only. The others keep the daemon CLI's meanings. */
const RUN_EXIT_CODES = { succeeded: 0, notSucceeded: 5, needsYou: 6, stillHeld: 7 } as const;

const HELP = [
	"Usage: pi-factory run <factory> [--file <path|->] [--reference <ref>] [--takeover] [--timeout <seconds>] [--json]",
	"  --takeover  take over a factory left managed by a process that is gone; a live manager is never replaced",
	"  Ctrl-C cancels the run and waits for it to settle; a second Ctrl-C releases the factory and exits at once.",
].join("\n");
const MANAGER_READY_TIMEOUT_MS = 120_000;
/** How long leaving at once waits for the private manager to release the factory. */
const LEAVE_RELEASE_TIMEOUT_MS = 10_000;
/** How long a prompt that closed by itself, as on a hang-up, waits for the signal that closed it. */
const HANG_UP_SIGNAL_MS = 200;

export interface RunCommandContext {
	env: NodeJS.ProcessEnv;
	cwd: string;
	bootstrapPath: string;
	/** Reads the brief from a file, or from standard input when no path or `-` is given. */
	readBrief: (filePath: string | undefined) => Promise<string>;
	/** Confirm and send a response to the manager at `socketPath`, as `respond` does; returns its exit code. `abandon` closes a confirmation prompt. */
	respond: (socketPath: string, factoryId: string, requestId: string, answers: Record<string, unknown>, abandon: AbortSignal) => Promise<number>;
}

interface RunResult {
	factory_id: string;
	factory_name: string;
	input_id: string;
	reference: string;
	run_ids: string[];
	/** The **Run outcome**, or where the input is while it has none. */
	outcome: string;
	state: RunState;
	reason?: string;
	request_ids?: string[];
	next_steps?: string[];
}

interface StartedRun {
	input_id: string;
	reference: string;
}

function isStartedRun(value: unknown): value is StartedRun {
	return Boolean(value && typeof value === "object"
		&& "input_id" in value && typeof value.input_id === "string"
		&& "reference" in value && typeof value.reference === "string");
}

/** What the operator's signals have asked for so far. */
interface Interrupts {
	/** The first Ctrl-C: cancel the run and wait for it to settle. */
	readonly cancel: boolean;
	/** A second Ctrl-C, a termination or a hang-up: release the factory and exit at once. */
	readonly leave: boolean;
	/** Resolve on the first signal, and once `leave` is set, for a wait that a signal has to end. */
	readonly signalled: Promise<void>;
	readonly left: Promise<void>;
	/** Ctrl-C typed at a prompt, which reads the terminal itself and so raises no signal. */
	interrupt(): void;
	dispose(): void;
}

function watchInterrupts(): Interrupts {
	let cancel = false;
	let leave = false;
	const signalled = Promise.withResolvers<void>();
	const left = Promise.withResolvers<void>();
	const onLeave = () => {
		leave = true;
		signalled.resolve();
		left.resolve();
	};
	const onInterrupt = () => {
		if (cancel) return onLeave();
		cancel = true;
		signalled.resolve();
	};
	process.on("SIGINT", onInterrupt);
	process.on("SIGTERM", onLeave);
	process.on("SIGHUP", onLeave);
	// After a hang-up, or with a closed pipe, a failed write must not end the command before the release.
	const ignore = () => { /* nobody is left to read it */ };
	process.stdin.on("error", ignore);
	process.stdout.on("error", ignore);
	process.stderr.on("error", ignore);
	return {
		get cancel() { return cancel; },
		get leave() { return leave; },
		signalled: signalled.promise,
		left: left.promise,
		interrupt: onInterrupt,
		dispose() {
			process.off("SIGINT", onInterrupt);
			process.off("SIGTERM", onLeave);
			process.off("SIGHUP", onLeave);
		},
	};
}

/** The command ends before the input is final; the reason goes to stderr. */
class Interrupted extends Error {
	readonly exitCode: number;
	/** What `--json` prints for an input that was accepted and left behind. */
	readonly result: RunResult | undefined;
	constructor(message: string, exitCode: number, result?: RunResult) {
		super(message);
		this.exitCode = exitCode;
		this.result = result;
	}
}

const nothingStarted = () => new Interrupted("Interrupted before the input was accepted; nothing was started.", DAEMON_EXIT_CODES.error);

interface PrivateManager {
	socketPath: string;
	/** Send one control request; a refusal or a lost manager throws with the reason. */
	request(request: Omit<DaemonRequest, "id">, timeoutMs?: number): Promise<unknown>;
	assertAlive(): void;
	stop(): Promise<void>;
}

async function startPrivateManager(context: RunCommandContext, statePath: string, interrupts: Interrupts): Promise<PrivateManager> {
	const directory = mkdtempSync(join(tmpdir(), "pi-run-"));
	const socketPath = join(directory, "control.sock");
	const removeDirectory = () => rmSync(directory, { recursive: true, force: true });
	if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
		removeDirectory();
		throw new Error(`Private manager socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes; set TMPDIR to a shorter path.`);
	}
	const env: NodeJS.ProcessEnv = {
		...context.env,
		PI_FACTORY_DAEMON: "1",
		PI_FACTORY_DAEMON_SOCKET: socketPath,
		PI_FACTORY_DAEMON_SUPERVISOR_PID: String(process.pid),
		[RUN_MANAGER_ENV]: "1",
		...(context.env.FACTORY_STATE_PATH !== undefined ? { FACTORY_STATE_PATH: statePath } : {}),
	};
	delete env.PI_FACTORY_DAEMON_PID;

	let child: ChildProcessWithoutNullStreams;
	try {
		// Its own process group: Ctrl-C and a hang-up reach this command, which has the manager release first.
		child = spawnManagerPi({ bootstrapPath: context.bootstrapPath, cwd: context.cwd, env, detached: true });
	} catch (error) {
		removeDirectory();
		throw error;
	}
	let ended: string | undefined;
	const exited = new Promise<void>(resolveExit => {
		child.once("error", error => { ended ??= error.message; resolveExit(); });
		child.once("exit", (code, signal) => { ended ??= signal ? `signal=${signal}` : `code=${code}`; resolveExit(); });
	});
	child.stdin.on("error", () => { /* the manager exited first */ });
	child.stdout.on("data", () => { /* drained: results travel over the control socket */ });
	child.stderr.on("data", chunk => { process.stderr.write(chunk); });
	const stderrEnded = new Promise<void>(resolveEnd => { child.stderr.once("close", () => resolveEnd()); });

	const assertAlive = () => {
		if (ended !== undefined) throw new Error(`The private manager (pi) exited unexpectedly: ${ended}`);
	};
	const stop = async () => {
		if (ended === undefined) {
			child.kill("SIGTERM");
			const killTimer = setTimeout(() => { child.kill("SIGKILL"); }, 4_000);
			await exited;
			clearTimeout(killTimer);
		}
		// Let the last progress lines through, without waiting on anything that inherited the pipe.
		await Promise.race([stderrEnded, delay(500, undefined, { ref: false })]);
		child.stdout.destroy();
		child.stderr.destroy();
		removeDirectory();
	};

	try {
		const deadline = Date.now() + MANAGER_READY_TIMEOUT_MS;
		for (;;) {
			assertAlive();
			if (interrupts.cancel || interrupts.leave) throw nothingStarted();
			const status = await probeDaemon(socketPath);
			if (status.running && !status.starting) break;
			if (Date.now() >= deadline) throw new Error("Timed out waiting for the private manager (pi) to start.");
			await delay(100);
		}
	} catch (error) {
		await stop();
		throw error;
	}

	return {
		socketPath,
		assertAlive,
		stop,
		async request(request, timeoutMs = DEFAULT_RETRY_REQUEST_TIMEOUT_MS) {
			assertAlive();
			let response;
			try {
				response = await sendDaemonRequest(socketPath, request, timeoutMs);
			} catch (error) {
				// Not the daemon's socket: do not report the daemon as down or suggest `serve`.
				throw new Error(`Lost the private manager while sending "${request.action}": ${errorMessage(error)}`);
			}
			if (!response.ok) throw new Error(response.error);
			return response.data;
		},
	};
}

/**
 * Have the private manager release the factory, after it has closed what an ended run left. Leaving, also when
 * asked for meanwhile, does not wait for that. Returns whether it was waited for.
 */
async function releaseFactory(manager: PrivateManager, factoryId: string, interrupts: Interrupts): Promise<boolean> {
	const release = (leaving: boolean) => manager.request(
		{ action: "finish_run", args: [factoryId], answers: { leaving } },
		leaving ? LEAVE_RELEASE_TIMEOUT_MS : undefined,
	);
	if (!interrupts.leave && await Promise.race([release(false).then(() => true), interrupts.left.then(() => false)])) return true;
	await release(true);
	return false;
}

function inspectFactory(reader: ViewerReader, factoryId: string): Inspection {
	return reader.op({ action: "inspect", factory_id: factoryId });
}

function isCancellation(value: unknown): value is { cancelled: "run" | "input" | "nothing" } {
	return Boolean(value && typeof value === "object" && "cancelled" in value && typeof value.cancelled === "string");
}

/**
 * Ask the private manager to cancel the input. Called on every poll after Ctrl-C and never waited for, so that a
 * second Ctrl-C is not held up. A refused request, such as while a launch is starting, is made again.
 */
function createCancellation(manager: PrivateManager, factoryId: string, inputId: string, interrupts: Interrupts) {
	let announced = false;
	let pending = false;
	let requested = false;
	let refusal: string | undefined;
	return {
		get requested() { return requested; },
		request(restartPending: boolean): void {
			if (!announced) {
				announced = true;
				process.stderr.write(`Interrupted: cancelling input ${inputId} and waiting for it to settle. Press Ctrl-C again to exit at once.\n`);
			}
			if (pending || (requested && !restartPending)) return;
			pending = true;
			manager.request({ action: "cancel_input", args: [factoryId, inputId] }).then(response => {
				if (!isCancellation(response) || response.cancelled === "nothing" || requested) return;
				requested = true;
				process.stderr.write(response.cancelled === "run"
					? "Cancellation recorded; capacity stays held until the run settles. A run that cannot settle needs Operator clearance, which run never records.\n"
					: "The input was discarded before a run of it was released.\n");
			}).catch((error: unknown) => {
				// Leaving at once ends the manager under a request that is still in flight.
				if (interrupts.leave) return;
				const message = errorMessage(error);
				if (message !== refusal) process.stderr.write(`Could not cancel yet: ${message}\n`);
				refusal = message;
			}).finally(() => { pending = false; });
		},
	};
}

function buildResult(view: Inspection, inputId: string, stop: RunStop): RunResult {
	const input = view.queue.find(entry => entry.input_id === inputId)!;
	const runs = view.attempts.filter(attempt => attempt.input_id === inputId && attempt.release_authorized);
	const outcome = inputOutcome(view, input);
	const leftHeld = stop.state === "finished" && holdsCapacity(view, inputId);
	return {
		factory_id: view.factory.factory_id,
		factory_name: view.factory.name,
		input_id: inputId,
		reference: input.reference,
		run_ids: runs.map(attempt => attempt.task_id),
		outcome,
		state: leftHeld ? "held" : stop.state,
		...(leftHeld ? {
			reason: `The run finished but its capacity is still held by run ${view.capacity.blocking_hold!.task_id}.`,
			next_steps: [`Look: pi-factory status ${view.factory.factory_id}`],
		} : {}),
		...(stop.reason ? { reason: stop.reason } : {}),
		...(stop.requestIds ? { request_ids: stop.requestIds } : {}),
		...(stop.nextSteps ? { next_steps: stop.nextSteps } : {}),
	};
}

function formatResult(result: RunResult): string {
	const clean = (value: string) => stripTerminalControl(value);
	return [
		...(result.state === "finished" ? [] : [`State: ${result.state.replaceAll("_", " ")}`]),
		...(result.reason ? [`Reason: ${clean(result.reason)}`] : []),
		`Outcome: ${clean(result.outcome)}`,
		`Factory: ${clean(result.factory_name)} (${result.factory_id})`,
		`Input ID: ${result.input_id}`,
		`Reference: ${clean(result.reference)}`,
		`Run IDs: ${result.run_ids.join(", ") || "none"}`,
		...(result.request_ids ? [`Request IDs: ${result.request_ids.join(", ")}`] : []),
		...(result.next_steps ? ["Next:", ...result.next_steps.map(step => `  ${clean(step)}`)] : []),
	].join("\n");
}

function exitCodeOf(result: RunResult, held: boolean): number {
	if (result.state === "finished") return result.outcome === "succeeded" ? RUN_EXIT_CODES.succeeded : RUN_EXIT_CODES.notSucceeded;
	if (result.state === "needs_you") return RUN_EXIT_CODES.needsYou;
	// Nothing ran and nothing is held: the launch is simply refused.
	if (result.state === "not_started" && !held) return DAEMON_EXIT_CODES.error;
	return RUN_EXIT_CODES.stillHeld;
}

interface RunRequest {
	target: string;
	reference: string;
	brief: string;
	takeover: boolean;
	timeoutSeconds?: number;
}

/** Ask at the terminal and send the answer; false leaves the request unanswered, also when a signal ends the question. */
function answerAtTerminal(context: RunCommandContext, manager: PrivateManager, factoryId: string, interrupts: Interrupts, deadlineAt: number | undefined) {
	const answer = async (request: DirectionRequestView): Promise<boolean> => {
		const abandoned = new AbortController();
		void interrupts.signalled.then(() => abandoned.abort());
		const left = interrupts.left.then(() => undefined);
		const given = await askDirection(request, { deadlineAt, signal: abandoned.signal, onInterrupt: interrupts.interrupt });
		if (!given) {
			await Promise.race([left, delay(HANG_UP_SIGNAL_MS)]);
			return false;
		}
		const { briefPath, ...answers } = given;
		let newBrief: { brief?: string } = {};
		try {
			if (briefPath) newBrief = { brief: await context.readBrief(briefPath) };
		} catch (error) {
			process.stderr.write(`Could not read the brief: ${stripTerminalControl(errorMessage(error))}\n`);
			return answer(request);
		}
		const sent = context.respond(manager.socketPath, factoryId, request.request_id, { ...answers, ...newBrief }, abandoned.signal);
		return await Promise.race([sent, left]) === DAEMON_EXIT_CODES.ok;
	};
	return answer;
}

function managerState(manager: PrivateManager, factoryId: string, interrupts: Interrupts) {
	return async (): Promise<ManagerState> => {
		const ping = manager.request({ action: "ping" }) as Promise<{ watcher?: WatcherState; advance_errors?: DaemonAdvanceError[] }>;
		const status = await Promise.race([ping, interrupts.left.then(() => undefined)]);
		return {
			watcher: status?.watcher ?? { watching: true, busy: true, passes: 0 },
			errors: (status?.advance_errors ?? []).filter(entry => entry.factory_id === factoryId),
		};
	};
}

async function runOneInput(context: RunCommandContext, { target, reference, brief, takeover, timeoutSeconds }: RunRequest): Promise<{ result: RunResult; held: boolean }> {
	const deadline = timeoutSeconds === undefined ? undefined : { at: Date.now() + timeoutSeconds * 1000, seconds: timeoutSeconds };
	const statePath = resolveFactoryStatePath(context.env);
	const reader = createViewerReader({ statePath, env: context.env });
	const { factoryId } = resolveFactoryTarget(reader, target);
	const inspect = () => reader.op({ action: "inspect", factory_id: factoryId });
	const current = inspect();
	if (current.factory.management === "managed") {
		const daemon = await probeDaemon(resolveDaemonSocketPath(context.env));
		if (daemon.running && current.manager_pid !== undefined && current.manager_pid === (daemon.manager_pid ?? daemon.pid)) {
			throw new Error(`Cannot run factory "${current.factory.name}" (${factoryId}): the Factory daemon manages it. Submit with \`pi-factory submit ${factoryId}\`.`);
		}
	}

	const interrupts = watchInterrupts();
	try {
		const manager = await startPrivateManager(context, statePath, interrupts);
		try {
			if (interrupts.cancel || interrupts.leave) throw nothingStarted();
			const started = await manager.request({ action: "start_run", args: [factoryId, reference], answers: { brief, takeover } });
			if (!isStartedRun(started)) throw new Error("The private manager did not return the accepted input.");
			const cancellation = createCancellation(manager, factoryId, started.input_id, interrupts);
			let stop: RunStop | undefined;
			let released = false;
			try {
				process.stderr.write(`Accepted input ${started.input_id} (reference ${stripTerminalControl(started.reference)}); waiting until it is final.\n`);
				const terminal = process.stdin.isTTY && process.stderr.isTTY && !process.stdin.readableEnded;
				stop = await waitForStop({
					reader,
					factoryId,
					inputId: started.input_id,
					deadline,
					assertAlive: manager.assertAlive,
					manager: managerState(manager, factoryId, interrupts),
					signals: interrupts,
					requestCancel: cancellation.request,
					...(terminal ? { answer: answerAtTerminal(context, manager, factoryId, interrupts, deadline?.at) } : {}),
				});
				if (stop) {
					const over = stop.state === "finished" ? "The input is final" : "The wait is over";
					void interrupts.signalled.then(() => {
						if (!interrupts.leave) process.stderr.write(`${over}; releasing the factory. Press Ctrl-C again to exit at once.\n`);
					});
				}
			} finally {
				try {
					if (!await releaseFactory(manager, factoryId, interrupts) && stop?.state === "finished") {
						process.stderr.write("Released the factory without waiting for the ended run's terminals to close.\n");
					}
					released = true;
				} catch (error) {
					process.stderr.write(`Could not release the factory: ${errorMessage(error)}\n`);
				}
			}
			const cancelled = cancellation.requested ? "recorded" : interrupts.cancel ? "unconfirmed" : "none";
			if (!stop) {
				const behind = describeLeftBehind(reader, factoryId, started, { released, cancellation: cancelled });
				let result: RunResult | undefined;
				try {
					result = buildResult(inspectFactory(reader, factoryId), started.input_id, { state: "interrupted", reason: behind.reason, nextSteps: behind.nextSteps });
				} catch { /* the message on stderr stands */ }
				throw new Interrupted(behind.message, RUN_EXIT_CODES.stillHeld, result);
			}
			if (cancelled !== "none" && stop.state !== "finished") stop = { ...stop, reason: [stop.reason, CANCELLATION[cancelled]].filter(Boolean).join(" ") };
			const view = inspectFactory(reader, factoryId);
			return { result: buildResult(view, started.input_id, stop), held: holdsCapacity(view, started.input_id) };
		} finally {
			await manager.stop();
		}
	} finally {
		interrupts.dispose();
	}
}

const CANCELLATION = { recorded: "Its cancellation is recorded.", unconfirmed: "Its cancellation was not confirmed.", none: "It was not cancelled." } as const;

/** What leaving at once leaves running, and how to pick it up again. */
function describeLeftBehind(reader: ViewerReader, factoryId: string, started: StartedRun, facts: { released: boolean; cancellation: keyof typeof CANCELLATION }): { message: string; reason: string; nextSteps: string[] } {
	const rerun = `run the same brief with --reference ${stripTerminalControl(started.reference)}${facts.released ? "" : " --takeover"}`;
	let state = `Input ${started.input_id} is not final; check \`pi-factory status ${factoryId}\`.`;
	let next = `To wait for it again, ${rerun}.`;
	try {
		const hold = inspectFactory(reader, factoryId).capacity.blocking_hold;
		if (hold?.factory_id !== factoryId || hold.input_id !== started.input_id) {
			state = `Input ${started.input_id} is not final, and no run of it holds capacity.`;
		} else if (hold.release_authorized) {
			state = `Still running: run ${hold.task_id} of input ${started.input_id}. Its nodes keep running and capacity stays held.`;
		} else {
			// A launch that failed or was still starting: no node of it may work, so waiting alone can last for ever.
			state = `The launch of run ${hold.task_id} was not released, so no node of input ${started.input_id} is working; capacity stays held.`;
			// A rerun would only report the failed launch again, so both ways on need another manager.
			next = `Unless an automatic Restart relaunches it, it has to be retried or discarded. With a Factory daemon running (\`pi-factory serve\`), run \`pi-factory add ${factoryId}\`, then \`pi-factory retry ${factoryId} ${hold.input_id} ${hold.attempt_id}\` or \`pi-factory discard ${factoryId} ${hold.input_id}\`.`;
		}
	} catch { /* the general lines stand */ }
	const said = [
		facts.released ? "Interrupted: released the factory and left without a result." : "Interrupted: left without releasing the factory.",
		state,
		CANCELLATION[facts.cancellation],
	];
	return { message: [...said, next].join("\n"), reason: said.join(" "), nextSteps: [next] };
}

export async function runRunCommand(args: string[], context: RunCommandContext): Promise<number> {
	let parsed;
	try {
		parsed = parseArgs({
			args,
			options: {
				help: { type: "boolean", short: "h" },
				file: { type: "string", short: "f" },
				reference: { type: "string" },
				takeover: { type: "boolean" },
				timeout: { type: "string" },
				json: { type: "boolean" },
			},
			allowPositionals: true,
		});
	} catch (error) {
		process.stderr.write(`${errorMessage(error)}\n${HELP}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	const { values, positionals } = parsed;
	if (values.help) {
		process.stdout.write(`${HELP}\n`);
		return DAEMON_EXIT_CODES.ok;
	}
	const [target] = positionals;
	if (!target || positionals.length !== 1 || values.file === "" || values.reference === "") {
		process.stderr.write(`${HELP}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	const timeoutSeconds = values.timeout === undefined ? undefined : Number(values.timeout);
	if (timeoutSeconds !== undefined && !(Number.isFinite(timeoutSeconds) && timeoutSeconds > 0)) {
		process.stderr.write(`--timeout needs a positive number of seconds\n${HELP}\n`);
		return DAEMON_EXIT_CODES.usage;
	}
	if (isBootstrapWorkerSession(context.env)) {
		process.stderr.write('Refusing to run changing command "run" from inside a Bootstrap worker session.\n');
		return DAEMON_EXIT_CODES.error;
	}
	const reference = values.reference ?? `run-${randomUUID()}`;
	const brief = await context.readBrief(values.file);
	let result: RunResult;
	let held: boolean;
	try {
		({ result, held } = await runOneInput(context, { target, reference, brief, takeover: values.takeover === true, timeoutSeconds }));
	} catch (error) {
		if (!(error instanceof Interrupted)) throw error;
		process.stderr.write(`${error.message}\n`);
		if (values.json && error.result) process.stdout.write(`${JSON.stringify(error.result, null, 2)}\n`);
		return error.exitCode;
	}
	process.stdout.write(`${values.json ? JSON.stringify(result, null, 2) : formatResult(result)}\n`);
	return exitCodeOf(result, held);
}
