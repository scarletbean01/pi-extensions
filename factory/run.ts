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
import { holdsCapacity, inputOutcome, waitForStop, type RunState, type RunStop } from "./run-wait.ts";
import { resolveFactoryTarget, stripTerminalControl } from "./status.ts";
import { createViewerReader } from "./viewer/server.ts";

/** Exit codes of `run` only. The others keep the daemon CLI's meanings. */
const RUN_EXIT_CODES = { succeeded: 0, notSucceeded: 5, needsYou: 6, stillHeld: 7 } as const;

const HELP = "Usage: pi-factory run <factory> [--file <path|->] [--reference <ref>] [--timeout <seconds>] [--json]";
const MANAGER_READY_TIMEOUT_MS = 120_000;

export interface RunCommandContext {
	env: NodeJS.ProcessEnv;
	cwd: string;
	bootstrapPath: string;
	/** Reads the brief from a file, or from standard input when no path or `-` is given. */
	readBrief: (filePath: string | undefined) => Promise<string>;
	/** Confirm and send a response to the manager at `socketPath`, as `respond` does; returns its exit code. */
	respond: (socketPath: string, factoryId: string, requestId: string, answers: Record<string, unknown>) => Promise<number>;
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

interface PrivateManager {
	socketPath: string;
	/** Send one control request; a refusal or a lost manager throws with the reason. */
	request(request: Omit<DaemonRequest, "id">): Promise<unknown>;
	assertAlive(): void;
	stop(): Promise<void>;
}

async function startPrivateManager(context: RunCommandContext, statePath: string): Promise<PrivateManager> {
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
		child = spawnManagerPi({ bootstrapPath: context.bootstrapPath, cwd: context.cwd, env });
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
		async request(request) {
			assertAlive();
			let response;
			try {
				response = await sendDaemonRequest(socketPath, request, DEFAULT_RETRY_REQUEST_TIMEOUT_MS);
			} catch (error) {
				// Not the daemon's socket: do not report the daemon as down or suggest `serve`.
				throw new Error(`Lost the private manager while sending "${request.action}": ${errorMessage(error)}`);
			}
			if (!response.ok) throw new Error(response.error);
			return response.data;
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
	timeoutSeconds?: number;
}

async function runOneInput(context: RunCommandContext, { target, reference, brief, timeoutSeconds }: RunRequest): Promise<{ result: RunResult; held: boolean }> {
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

	const manager = await startPrivateManager(context, statePath);
	const answer = async (request: DirectionRequestView): Promise<boolean> => {
		const given = await askDirection(request, deadline?.at);
		if (!given) return false;
		const { briefPath, ...answers } = given;
		const newBrief = briefPath ? { brief: await context.readBrief(briefPath) } : {};
		return await context.respond(manager.socketPath, factoryId, request.request_id, { ...answers, ...newBrief }) === DAEMON_EXIT_CODES.ok;
	};
	try {
		const started = await manager.request({ action: "start_run", args: [factoryId, reference], answers: { brief } });
		if (!isStartedRun(started)) throw new Error("The private manager did not return the accepted input.");
		let stop: RunStop;
		try {
			process.stderr.write(`Accepted input ${started.input_id} (reference ${stripTerminalControl(started.reference)}); waiting until it is final.\n`);
			stop = await waitForStop({
				reader,
				factoryId,
				inputId: started.input_id,
				deadline,
				assertAlive: manager.assertAlive,
				advanceErrors: async () => {
					const status = await manager.request({ action: "ping" }) as { advance_errors?: DaemonAdvanceError[] };
					return status.advance_errors ?? [];
				},
				...(process.stdin.isTTY && process.stderr.isTTY && !process.stdin.readableEnded ? { answer } : {}),
			});
		} finally {
			try {
				await manager.request({ action: "finish_run", args: [factoryId] });
			} catch (error) {
				process.stderr.write(`Could not release the factory: ${errorMessage(error)}\n`);
			}
		}
		const view = inspect();
		return { result: buildResult(view, started.input_id, stop), held: holdsCapacity(view, started.input_id) };
	} finally {
		await manager.stop();
	}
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
	const { result, held } = await runOneInput(context, { target, reference, brief: await context.readBrief(values.file), timeoutSeconds });
	process.stdout.write(`${values.json ? JSON.stringify(result, null, 2) : formatResult(result)}\n`);
	return exitCodeOf(result, held);
}
