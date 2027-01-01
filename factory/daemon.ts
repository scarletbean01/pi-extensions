import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { processIncarnation } from "./authority.ts";
import { SERVICE_ENABLE_COMMAND, SERVICE_INSTALL_COMMAND } from "./service.ts";

export const DAEMON_EXIT_CODES = {
	ok: 0,
	error: 1,
	usage: 2,
	daemonDown: 3,
	connectionLost: 4,
} as const;

export const MAX_UNIX_SOCKET_PATH_BYTES = 107;
const MAX_CONTROL_MESSAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Covers max ready_timeout_ms (300_000ms) plus per-node host launch startup (up to 32 nodes * 30_000ms) and commit overhead. */
export const DEFAULT_RETRY_REQUEST_TIMEOUT_MS = 300_000 + 32 * 30_000 + 60_000;
const DEFAULT_REQUEST_READ_TIMEOUT_MS = 10_000;
const INITIAL_RESTART_DELAY_MS = 250;
const MAX_RESTART_DELAY_MS = 5_000;
const STABLE_RUNTIME_MS = 10_000;

export interface FactoryCommandMessage {
	level: "info" | "warning" | "error";
	text: string;
}

export interface DaemonConfirmationPrompt {
	title: string;
	message: string;
	digest: string;
	kind?: string;
}

export interface DaemonRequest {
	id: string;
	action: string;
	args?: string[];
	confirmed?: boolean;
	confirmation_digest?: string;
	answers?: Record<string, unknown>;
}

export type DaemonResponse =
	| {
		id: string;
		ok: true;
		data?: unknown;
		messages: FactoryCommandMessage[];
	}
	| {
		id: string;
		ok: false;
		error: string;
		messages: FactoryCommandMessage[];
		confirmation_required?: DaemonConfirmationPrompt;
	};

export interface DaemonTakeoverFailure {
	factory_id?: string;
	factory_name?: string;
	reason: string;
}

export type DaemonAdvanceErrorPhase = "launch" | "advance";

export interface DaemonAdvanceError {
	factory_id: string;
	factory_name?: string;
	phase?: DaemonAdvanceErrorPhase;
	reason: string;
}

export interface DaemonStatusInfo {
	running: boolean;
	socket_path: string;
	pid?: number;
	manager_pid?: number;
	error?: string;
	starting?: boolean;
	takeover_failures?: DaemonTakeoverFailure[];
	advance_errors?: DaemonAdvanceError[];
}

export class DaemonDownError extends Error {
	readonly code = "daemon_down" as const;
	readonly socketPath: string;
	constructor(socketPath: string, reason: string) {
		super(`Factory daemon is not running (socket ${socketPath}: ${reason}). Start it with \`pi-factory serve\` and retry; nothing was sent.`);
		this.name = "DaemonDownError";
		this.socketPath = socketPath;
	}
}

export class DaemonConnectionLostError extends Error {
	readonly code = "connection_lost" as const;
	readonly socketPath: string;
	constructor(socketPath: string, reason: string) {
		super(`Outcome unclear: lost connection to the factory daemon after sending the request (${reason}). Check \`pi-factory status\` before retrying.`);
		this.name = "DaemonConnectionLostError";
		this.socketPath = socketPath;
	}
}

export function confirmationDigest(prompt: { title: string; message: string; kind?: string }): string {
	return createHash("sha256")
		.update(JSON.stringify(["factory-confirm-v1", prompt.title, prompt.message, prompt.kind ?? null]))
		.digest("hex");
}

export function isBootstrapWorkerSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_BOOTSTRAP_WORKER === "1" || Boolean(env.BOOTSTRAP_ATTEMPT_ID);
}

/** Single source of truth for the factory SQLite store path across daemon, CLI, status, and extension. */
export function resolveFactoryStatePath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	if (env.FACTORY_STATE_PATH !== undefined) {
		if (!env.FACTORY_STATE_PATH.trim()) {
			throw new Error("FACTORY_STATE_PATH cannot be empty.");
		}
		return resolve(env.FACTORY_STATE_PATH);
	}
	return resolve(join(
		env.PI_FACTORY_STATE_DIR ?? env.PI_BOOTSTRAP_STATE_DIR ?? join(home, ".pi", "agent", "bootstrap-sessions"),
		"factories.sqlite",
	));
}

export function rawDaemonSocketPath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	if (env.PI_FACTORY_DAEMON_SOCKET !== undefined) {
		const trimmed = env.PI_FACTORY_DAEMON_SOCKET.trim();
		if (!trimmed) throw new Error("PI_FACTORY_DAEMON_SOCKET cannot be empty.");
		return resolve(trimmed);
	}
	return join(dirname(resolveFactoryStatePath(env, home)), "daemon.sock");
}

export function resolveDaemonSocketPath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	const socketPath = rawDaemonSocketPath(env, home);
	if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
		throw new Error(`Factory daemon socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes: ${socketPath}`);
	}
	return socketPath;
}

export function canonicalStatePath(statePath: string): string {
	const resolved = resolve(statePath);
	const parent = dirname(resolved);
	try {
		return join(realpathSync(parent), basename(resolved));
	} catch {
		return resolved;
	}
}

/** Key single-daemon lock to the canonical state store path, independent of PI_FACTORY_DAEMON_SOCKET. */
export function resolveDaemonLockPath(statePath: string): string {
	return `${canonicalStatePath(statePath)}.daemon.lock`;
}

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
		? (error as { code: string }).code
		: undefined;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function sendDaemonRequest(
	socketPath: string,
	input: Omit<DaemonRequest, "id"> & { id?: string },
	timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<DaemonResponse> {
	const id = input.id ?? randomUUID();
	const payload: DaemonRequest = {
		id,
		action: input.action,
		...(input.args ? { args: input.args } : {}),
		...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
		...(input.confirmation_digest !== undefined ? { confirmation_digest: input.confirmation_digest } : {}),
		...(input.answers ? { answers: input.answers } : {}),
	};

	if (signal?.aborted) return Promise.reject(new Error("Factory daemon request aborted"));
	if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
		return Promise.reject(new Error(`Factory daemon socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes: ${socketPath}`));
	}

	try {
		const st = lstatSync(socketPath);
		if (!st.isSocket()) {
			return Promise.reject(new Error(`Factory daemon control path is not a socket: ${socketPath}`));
		}
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") {
			return Promise.reject(new DaemonDownError(socketPath, "socket file does not exist"));
		}
		if (code === "EACCES" || code === "EPERM") {
			return Promise.reject(new Error(`Cannot access factory daemon socket ${socketPath}: ${errorText(error)}`));
		}
		return Promise.reject(new DaemonDownError(socketPath, errorText(error)));
	}

	return new Promise<DaemonResponse>((resolvePromise, rejectPromise) => {
		let settled = false;
		let sent = false;
		let buffer = "";
		let socket: Socket | undefined;

		const finish = (err: Error | null, value?: DaemonResponse) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			try { socket?.destroy(); } catch { /* already closed */ }
			if (err) rejectPromise(err);
			else resolvePromise(value!);
		};
		const onAbort = () => finish(new Error("Factory daemon request aborted"));

		const timer = setTimeout(() => {
			if (sent) finish(new DaemonConnectionLostError(socketPath, `timed out after ${timeoutMs}ms waiting for response`));
			else finish(new DaemonDownError(socketPath, `timed out after ${timeoutMs}ms connecting to daemon`));
		}, timeoutMs);
		timer.unref?.();
		if (signal?.aborted) {
			finish(new Error("Factory daemon request aborted"));
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		socket = createConnection({ path: socketPath });
		socket.setEncoding("utf8");

		socket.on("error", err => {
			const code = errorCode(err);
			if (!sent) {
				if (code === "EACCES" || code === "EPERM") {
					finish(new Error(`Permission denied connecting to factory daemon socket ${socketPath}: ${err.message}`));
				} else {
					finish(new DaemonDownError(socketPath, err.message));
				}
				return;
			}
			finish(new DaemonConnectionLostError(socketPath, err.message));
		});

		socket.on("connect", () => {
			if (settled || !socket) return;
			sent = true;
			const encoded = `${JSON.stringify(payload)}\n`;
			socket.write(encoded, err => {
				if (err) finish(new DaemonConnectionLostError(socketPath, err.message));
			});
		});

		socket.on("data", chunk => {
			if (settled) return;
			buffer += chunk;
			if (Buffer.byteLength(buffer, "utf8") > MAX_CONTROL_MESSAGE_BYTES) {
				finish(new DaemonConnectionLostError(socketPath, "response exceeded maximum size"));
				return;
			}
			const newlineIdx = buffer.indexOf("\n");
			if (newlineIdx === -1) return;
			const line = buffer.slice(0, newlineIdx).trim();
			if (!line) {
				finish(new DaemonConnectionLostError(socketPath, "received empty response"));
				return;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch (error) {
				finish(new DaemonConnectionLostError(socketPath, `malformed response (${errorText(error)})`));
				return;
			}
			if (
				!parsed
				|| typeof parsed !== "object"
				|| (parsed as { id?: unknown }).id !== id
				|| typeof (parsed as { ok?: unknown }).ok !== "boolean"
				|| !Array.isArray((parsed as { messages?: unknown }).messages)
			) {
				finish(new DaemonConnectionLostError(socketPath, "response did not match request envelope"));
				return;
			}
			finish(null, parsed as DaemonResponse);
		});

		socket.on("end", () => {
			if (settled) return;
			if (sent) finish(new DaemonConnectionLostError(socketPath, "connection closed before response arrived"));
			else finish(new DaemonDownError(socketPath, "connection closed before request was sent"));
		});

		socket.on("close", () => {
			if (settled) return;
			if (sent) finish(new DaemonConnectionLostError(socketPath, "connection closed before response arrived"));
			else finish(new DaemonDownError(socketPath, "connection closed before request was sent"));
		});
	});
}

function parseTakeoverFailures(raw: unknown): DaemonTakeoverFailure[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const parsed: DaemonTakeoverFailure[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const reason = (entry as { reason?: unknown }).reason;
		if (typeof reason !== "string" || !reason.trim()) continue;
		const factory_id = typeof (entry as { factory_id?: unknown }).factory_id === "string" && (entry as { factory_id: string }).factory_id.trim()
			? (entry as { factory_id: string }).factory_id
			: undefined;
		const factory_name = typeof (entry as { factory_name?: unknown }).factory_name === "string" && (entry as { factory_name: string }).factory_name.trim()
			? (entry as { factory_name: string }).factory_name
			: undefined;
		parsed.push({
			...(factory_id ? { factory_id } : {}),
			...(factory_name ? { factory_name } : {}),
			reason,
		});
	}
	return parsed.length > 0 ? parsed : undefined;
}

function parseAdvanceErrors(raw: unknown): DaemonAdvanceError[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const parsed: DaemonAdvanceError[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const factory_id = typeof (entry as { factory_id?: unknown }).factory_id === "string" && (entry as { factory_id: string }).factory_id.trim()
			? (entry as { factory_id: string }).factory_id
			: undefined;
		const reason = typeof (entry as { reason?: unknown }).reason === "string" && (entry as { reason: string }).reason.trim()
			? (entry as { reason: string }).reason
			: undefined;
		if (!factory_id || !reason) continue;
		const factory_name = typeof (entry as { factory_name?: unknown }).factory_name === "string" && (entry as { factory_name: string }).factory_name.trim()
			? (entry as { factory_name: string }).factory_name
			: undefined;
		const rawPhase = (entry as { phase?: unknown }).phase;
		const phase: DaemonAdvanceErrorPhase = rawPhase === "launch" ? "launch" : "advance";
		parsed.push({
			factory_id,
			...(factory_name ? { factory_name } : {}),
			phase,
			reason,
		});
	}
	return parsed.length > 0 ? parsed : undefined;
}

export async function probeDaemon(socketPath: string, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, signal?: AbortSignal): Promise<DaemonStatusInfo> {
	try {
		const res = await sendDaemonRequest(socketPath, { action: "ping" }, timeoutMs, signal);
		if (!res.ok) {
			return { running: false, socket_path: socketPath, error: res.error };
		}
		const pid = res.data && typeof res.data === "object" && typeof (res.data as { pid?: unknown }).pid === "number"
			? (res.data as { pid: number }).pid
			: undefined;
		const manager_pid = res.data && typeof res.data === "object" && typeof (res.data as { manager_pid?: unknown }).manager_pid === "number"
			? (res.data as { manager_pid: number }).manager_pid
			: undefined;
		const starting = res.data && typeof res.data === "object" && (res.data as { starting?: unknown }).starting === true
			? true
			: undefined;
		const takeoverFailures = res.data && typeof res.data === "object"
			? parseTakeoverFailures((res.data as { takeover_failures?: unknown }).takeover_failures)
			: undefined;
		const advanceErrors = res.data && typeof res.data === "object"
			? parseAdvanceErrors((res.data as { advance_errors?: unknown }).advance_errors)
			: undefined;
		return {
			running: true,
			socket_path: socketPath,
			...(pid !== undefined ? { pid } : {}),
			...(manager_pid !== undefined ? { manager_pid } : {}),
			...(starting ? { starting: true } : {}),
			...(takeoverFailures ? { takeover_failures: takeoverFailures } : {}),
			...(advanceErrors ? { advance_errors: advanceErrors } : {}),
		};
	} catch (error) {
		if (error instanceof DaemonDownError) {
			return { running: false, socket_path: socketPath };
		}
		return { running: false, socket_path: socketPath, error: errorText(error) };
	}
}

export interface DaemonControlServerHandle {
	readonly socketPath: string;
	close(): Promise<void>;
}

function isSocketListening(socketPath: string, timeoutMs = 800): Promise<"listening" | "stale" | "error"> {
	return new Promise(resolvePromise => {
		let settled = false;
		const finish = (state: "listening" | "stale" | "error") => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try { socket.destroy(); } catch { /* ignore */ }
			resolvePromise(state);
		};
		const timer = setTimeout(() => finish("listening"), timeoutMs);
		timer.unref?.();
		const socket = createConnection({ path: socketPath });
		socket.once("connect", () => finish("listening"));
		socket.once("error", err => {
			const code = errorCode(err);
			if (code === "ECONNREFUSED" || code === "ENOENT") finish("stale");
			else finish("error");
		});
	});
}

function writeJsonLine(socket: Socket, value: DaemonResponse): void {
	if (socket.destroyed) return;
	try {
		socket.write(`${JSON.stringify(value)}\n`);
	} catch {
		/* client disconnected before response could be delivered */
	}
}

export async function createDaemonControlServer(options: {
	socketPath: string;
	onRequest: (req: DaemonRequest) => Promise<DaemonResponse>;
	onError?: (error: Error) => void;
	readTimeoutMs?: number;
}): Promise<DaemonControlServerHandle> {
	const { socketPath, onRequest, onError, readTimeoutMs = DEFAULT_REQUEST_READ_TIMEOUT_MS } = options;
	if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
		throw new Error(`Factory daemon socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes: ${socketPath}`);
	}

	const parentDir = dirname(socketPath);
	mkdirSync(parentDir, { recursive: true, mode: 0o700 });

	let existingStat: ReturnType<typeof lstatSync> | undefined;
	try {
		existingStat = lstatSync(socketPath);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	if (existingStat) {
		if (!existingStat.isSocket()) {
			throw new Error(`Refusing to overwrite non-socket path at ${socketPath}`);
		}
		const probe = await isSocketListening(socketPath);
		if (probe === "listening") {
			throw new Error(`Another factory daemon is already listening on ${socketPath}`);
		}
		if (probe === "error") {
			throw new Error(`Cannot inspect existing factory daemon socket at ${socketPath}`);
		}
		unlinkSync(socketPath);
	}

	let closed = false;
	let socketIno: number | undefined;
	const openSockets = new Set<Socket>();

	const server: Server = createServer(socket => {
		if (closed) {
			socket.destroy();
			return;
		}
		openSockets.add(socket);
		socket.setEncoding("utf8");
		let buffer = "";
		let handling = false;

		const readTimer = setTimeout(() => {
			if (handling || socket.destroyed) return;
			handling = true;
			writeJsonLine(socket, {
				id: "",
				ok: false,
				error: `Control request read timed out after ${readTimeoutMs}ms`,
				messages: [],
			});
			socket.destroy();
		}, readTimeoutMs);
		readTimer.unref?.();

		const clearReadTimer = () => {
			clearTimeout(readTimer);
		};

		socket.once("close", () => {
			clearReadTimer();
			openSockets.delete(socket);
		});
		socket.on("error", () => { /* client reset or disconnect */ });
		socket.on("data", chunk => {
			if (handling) return;
			buffer += chunk;
			if (Buffer.byteLength(buffer, "utf8") > MAX_CONTROL_MESSAGE_BYTES) {
				handling = true;
				clearReadTimer();
				writeJsonLine(socket, {
					id: "",
					ok: false,
					error: "Control request exceeded maximum size",
					messages: [],
				});
				socket.end();
				return;
			}
			const newlineIdx = buffer.indexOf("\n");
			if (newlineIdx === -1) return;
			handling = true;
			clearReadTimer();
			const line = buffer.slice(0, newlineIdx).trim();
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch (error) {
				writeJsonLine(socket, {
					id: "",
					ok: false,
					error: `Malformed control request JSON: ${errorText(error)}`,
					messages: [],
				});
				socket.end();
				return;
			}
			if (
				!parsed
				|| typeof parsed !== "object"
				|| typeof (parsed as { id?: unknown }).id !== "string"
				|| !(parsed as { id: string }).id.trim()
				|| typeof (parsed as { action?: unknown }).action !== "string"
				|| !(parsed as { action: string }).action.trim()
			) {
				writeJsonLine(socket, {
					id: parsed && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "string"
						? (parsed as { id: string }).id
						: "",
					ok: false,
					error: "Control request must be a JSON object with non-empty string id and action",
					messages: [],
				});
				socket.end();
				return;
			}
			const req = parsed as DaemonRequest;
			if (req.args !== undefined && (!Array.isArray(req.args) || req.args.some(arg => typeof arg !== "string"))) {
				writeJsonLine(socket, {
					id: req.id,
					ok: false,
					error: "Control request args must be an array of strings",
					messages: [],
				});
				socket.end();
				return;
			}
			void (async () => {
				try {
					const res = await onRequest(req);
					writeJsonLine(socket, res);
				} catch (error) {
					onError?.(error instanceof Error ? error : new Error(String(error)));
					writeJsonLine(socket, {
						id: req.id,
						ok: false,
						error: errorText(error),
						messages: [],
					});
				} finally {
					socket.end();
				}
			})();
		});
	});

	// Restrict umask before bind so the socket inode is never created world- or group-readable.
	const prevUmask = process.umask(0o177);
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			const onListenError = (err: Error) => rejectListen(err);
			server.once("error", onListenError);
			server.listen(socketPath, () => {
				server.off("error", onListenError);
				resolveListen();
			});
		});
	} finally {
		process.umask(prevUmask);
	}

	try {
		chmodSync(socketPath, 0o600);
		const st = statSync(socketPath);
		if ((st.mode & 0o077) !== 0) {
			throw new Error(`Factory daemon socket ${socketPath} permissions are too open (${(st.mode & 0o777).toString(8)}); expected 0600`);
		}
		socketIno = st.ino;
	} catch (error) {
		await new Promise<void>(r => server.close(() => r()));
		try { unlinkSync(socketPath); } catch { /* ignore */ }
		throw error;
	}

	server.on("error", err => onError?.(err));

	return {
		socketPath,
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			const closeDone = new Promise<void>(r => server.close(() => r()));
			for (const socket of openSockets) {
				try { socket.destroy(); } catch { /* already destroyed */ }
			}
			openSockets.clear();
			await closeDone;
			if (socketIno !== undefined) {
				try {
					if (lstatSync(socketPath).ino === socketIno) unlinkSync(socketPath);
				} catch {
					/* already removed */
				}
			}
		},
	};
}

interface DaemonLockRecord {
	pid: number;
	boot?: string;
	start?: string;
	statePath?: string;
	socketPath?: string;
	startedAt?: string;
}

function lockHolderStillAlive(record: DaemonLockRecord, lockPath: string): boolean {
	if (!Number.isInteger(record.pid) || record.pid <= 0) {
		throw new Error(`Daemon lock ${lockPath} has an invalid PID; remove it only after verifying no daemon is running.`);
	}
	if (typeof record.boot !== "string" || typeof record.start !== "string" || !record.boot || !record.start) {
		throw new Error(`Daemon lock ${lockPath} lacks boot/process-start identity for PID ${record.pid}; refusing to steal it automatically.`);
	}
	const currentBoot = processIncarnation(process.pid).boot;
	if (record.boot !== currentBoot) return false;
	try {
		const holder = processIncarnation(record.pid);
		if (holder.start !== record.start) return false;
		if (holder.state === "Z" || holder.state === "X" || holder.state === "x") return false;
		return true;
	} catch (error) {
		if (/ENOENT|ESRCH/.test(errorText(error))) return false;
		throw error;
	}
}

function acquireDaemonLock(lockPath: string, statePath: string, socketPath: string): () => void {
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	const ownIdentity = processIncarnation(process.pid);
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				const record: DaemonLockRecord = {
					pid: process.pid,
					boot: ownIdentity.boot,
					start: ownIdentity.start,
					statePath: canonicalStatePath(statePath),
					socketPath,
					startedAt: new Date().toISOString(),
				};
				writeFileSync(fd, JSON.stringify(record), "utf8");
			} finally {
				closeSync(fd);
			}
			const ownIno = statSync(lockPath).ino;
			return () => {
				try {
					if (lstatSync(lockPath).ino === ownIno) unlinkSync(lockPath);
				} catch { /* already cleaned */ }
			};
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			let record: DaemonLockRecord | undefined;
			try {
				const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as unknown;
				if (parsed && typeof parsed === "object" && typeof (parsed as { pid?: unknown }).pid === "number") {
					record = parsed as DaemonLockRecord;
				}
			} catch (readError) {
				throw new Error(`Cannot read existing daemon lock ${lockPath}: ${errorText(readError)}. Verify no daemon is running before removing it.`);
			}
			if (!record) {
				throw new Error(`Daemon lock ${lockPath} is malformed; verify no daemon is running before removing it.`);
			}
			if (lockHolderStillAlive(record, lockPath)) {
				throw new Error(`Another factory daemon (PID ${record.pid}) already holds ${lockPath}`);
			}
			// Verified stale lock (different boot, different process start time, dead, or zombie); reclaim once.
			if (attempt === 0) {
				try { unlinkSync(lockPath); } catch { /* raced */ }
				continue;
			}
			throw new Error(`Cannot acquire factory daemon lock at ${lockPath}`);
		}
	}
	throw new Error(`Cannot acquire factory daemon lock at ${lockPath}`);
}

function formatDaemonReadyMessage(pid: number, socketPath: string): string {
	return [
		`Factory daemon ready (pid ${pid}, socket ${socketPath}).`,
		"To run in the background, use the systemd user service:",
		`  ${SERVICE_INSTALL_COMMAND}`,
		`  ${SERVICE_ENABLE_COMMAND}`,
	].join("\n");
}

/** The wrapped Pi that manages factories, for `serve` and for the private manager of `run`. */
export function spawnManagerPi(options: { bootstrapPath: string; cwd: string; env: NodeJS.ProcessEnv; detached?: boolean }): ChildProcessWithoutNullStreams {
	return spawn("pi", [
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-context-files",
		"--offline",
		"--no-session",
		"--mode", "rpc",
		"-e", options.bootstrapPath,
	], {
		cwd: options.cwd,
		env: options.env,
		stdio: ["pipe", "pipe", "pipe"],
		detached: options.detached,
	});
}

export async function runDaemonServe(options: {
	env: NodeJS.ProcessEnv;
	cwd: string;
	bootstrapPath: string;
}): Promise<number> {
	const { env, cwd, bootstrapPath } = options;
	const statePath = resolveFactoryStatePath(env);
	const socketPath = resolveDaemonSocketPath(env);
	const lockPath = resolveDaemonLockPath(statePath);

	// Refuse immediately if another daemon is already serving on this socket.
	if (existsSync(socketPath)) {
		const probe = await isSocketListening(socketPath);
		if (probe === "listening") {
			process.stderr.write(`Another factory daemon is already running on ${socketPath}\n`);
			return DAEMON_EXIT_CODES.error;
		}
	}

	let releaseLock: (() => void) | undefined;
	try {
		releaseLock = acquireDaemonLock(lockPath, statePath, socketPath);
	} catch (error) {
		process.stderr.write(`${errorText(error)}\n`);
		return DAEMON_EXIT_CODES.error;
	}

	const childEnv: NodeJS.ProcessEnv = {
		...env,
		PI_FACTORY_DAEMON: "1",
		PI_FACTORY_DAEMON_SOCKET: socketPath,
		PI_FACTORY_DAEMON_SUPERVISOR_PID: String(process.pid),
		...(env.FACTORY_STATE_PATH !== undefined ? { FACTORY_STATE_PATH: statePath } : {}),
	};
	delete childEnv.PI_FACTORY_DAEMON_PID;

	let shuttingDown = false;
	let currentChild: ChildProcess | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let cancelRestartWait: (() => void) | undefined;
	let readyReported = false;
	let readyProbeAbort: AbortController | undefined;
	let readyPollTimer: ReturnType<typeof setTimeout> | undefined;

	const clearKillTimer = () => {
		if (killTimer) {
			clearTimeout(killTimer);
			killTimer = undefined;
		}
	};

	const clearReadyWait = () => {
		if (readyPollTimer) {
			clearTimeout(readyPollTimer);
			readyPollTimer = undefined;
		}
		readyProbeAbort?.abort();
		readyProbeAbort = undefined;
	};

	const watchUntilReady = (child: ChildProcess) => {
		if (readyReported || shuttingDown) return;
		clearReadyWait();
		const poll = async () => {
			if (readyReported || shuttingDown || currentChild !== child) return;
			const controller = new AbortController();
			readyProbeAbort = controller;
			const status = await probeDaemon(socketPath, undefined, controller.signal);
			if (readyProbeAbort === controller) readyProbeAbort = undefined;
			if (readyReported || shuttingDown || currentChild !== child) return;
			if (status.running && !status.starting) {
				readyReported = true;
				process.stdout.write(`${formatDaemonReadyMessage(process.pid, socketPath)}\n`);
				return;
			}
			readyPollTimer = setTimeout(() => { void poll(); }, 50);
			readyPollTimer.unref?.();
		};
		void poll();
	};

	const cleanupStaleSocket = async () => {
		try {
			const st = lstatSync(socketPath);
			if (st.isSocket() && (await isSocketListening(socketPath)) === "stale") {
				unlinkSync(socketPath);
			}
		} catch {
			/* already removed */
		}
	};

	const stopChild = () => {
		if (shuttingDown) return;
		shuttingDown = true;
		clearReadyWait();
		cancelRestartWait?.();
		const active = currentChild;
		if (active && active.exitCode === null && active.signalCode === null) {
			try { active.kill("SIGTERM"); } catch { /* already gone */ }
			clearKillTimer();
			killTimer = setTimeout(() => {
				if (active.exitCode === null && active.signalCode === null) {
					try { active.kill("SIGKILL"); } catch { /* already gone */ }
				}
			}, 4_000);
			killTimer.unref?.();
		}
	};

	const waitForRestart = (delayMs: number): Promise<void> => {
		if (shuttingDown) return Promise.resolve();
		return new Promise(resolveWait => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				if (cancelRestartWait === finish) cancelRestartWait = undefined;
				resolveWait();
			};
			const timer = setTimeout(finish, delayMs);
			cancelRestartWait = finish;
		});
	};

	const onSigInt = () => stopChild();
	const onSigTerm = () => stopChild();
	const onSigHup = () => stopChild();
	process.on("SIGINT", onSigInt);
	process.on("SIGTERM", onSigTerm);
	process.on("SIGHUP", onSigHup);

	try {
		let nextRestartDelayMs = INITIAL_RESTART_DELAY_MS;
		while (!shuttingDown) {
			const startedAt = Date.now();
			const child = spawnManagerPi({ bootstrapPath, cwd, env: childEnv });
			currentChild = child;
			watchUntilReady(child);

			// Drain Pi RPC stdout so the child never blocks on a full pipe; command results travel over the control socket.
			child.stdout.on("data", () => { /* intentionally drained */ });
			child.stderr.on("data", chunk => {
				process.stderr.write(chunk);
			});

			const outcome = await new Promise<
				| { kind: "error"; error: Error }
				| { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
			>(resolveExit => {
				let settled = false;
				child.once("error", err => {
					if (settled) return;
					settled = true;
					resolveExit({ kind: "error", error: err });
				});
				child.once("exit", (code, signal) => {
					if (settled) return;
					settled = true;
					resolveExit({ kind: "exit", code, signal });
				});
			});

			clearKillTimer();
			clearReadyWait();
			if (currentChild === child) currentChild = undefined;
			if (shuttingDown) {
				await cleanupStaleSocket();
				return DAEMON_EXIT_CODES.ok;
			}

			if (outcome.kind === "error") {
				const code = errorCode(outcome.error);
				if (code === "ENOENT" || code === "EACCES") {
					process.stderr.write(`[factory-daemon] [error] Failed to start pi daemon process: ${outcome.error.message}\n`);
					return DAEMON_EXIT_CODES.error;
				}
			}

			const uptimeMs = Date.now() - startedAt;
			const delayMs = uptimeMs >= STABLE_RUNTIME_MS ? INITIAL_RESTART_DELAY_MS : nextRestartDelayMs;
			nextRestartDelayMs = Math.min(delayMs * 2, MAX_RESTART_DELAY_MS);
			if (outcome.kind === "error") {
				process.stderr.write(`[factory-daemon] [error] Failed to start pi daemon process: ${outcome.error.message}; restarting in ${delayMs}ms\n`);
			} else {
				const pidLabel = child.pid !== undefined ? ` (PID ${child.pid})` : "";
				const detail = outcome.signal ? `signal=${outcome.signal}` : `code=${outcome.code ?? "unknown"}`;
				process.stderr.write(`[factory-daemon] [warning] Wrapped pi process${pidLabel} exited (${detail}); restarting in ${delayMs}ms\n`);
			}
			await waitForRestart(delayMs);
		}
		if (shuttingDown) await cleanupStaleSocket();
		return DAEMON_EXIT_CODES.ok;
	} finally {
		clearKillTimer();
		clearReadyWait();
		cancelRestartWait?.();
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
		process.off("SIGHUP", onSigHup);
		releaseLock?.();
	}
}

/** One line typed at the terminal; empty when standard input has ended. */
async function promptLine(text: string, signal?: AbortSignal): Promise<string> {
	if (process.stdin.readableEnded || process.stdin.destroyed) return "";
	process.stderr.write(text);
	const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false, signal });
	try {
		return await new Promise<string>(resolveAnswer => {
			let done = false;
			rl.once("line", line => {
				if (done) return;
				done = true;
				resolveAnswer(line);
			});
			rl.once("close", () => {
				if (done) return;
				done = true;
				resolveAnswer("");
			});
		});
	} finally {
		rl.close();
	}
}

export async function promptConfirmation(prompt: Pick<DaemonConfirmationPrompt, "title" | "message">, signal?: AbortSignal): Promise<boolean> {
	return /^y(es)?$/i.test((await promptLine(`${prompt.title}\n${prompt.message}\nProceed? [y/N] `, signal)).trim());
}

/** A numbered list; returns the chosen index, or undefined for anything that is not a listed number. */
export async function promptChoice(title: string, labels: readonly string[]): Promise<number | undefined> {
	const list = labels.map((label, index) => `  ${index + 1}) ${label}`).join("\n");
	const answer = (await promptLine(`${title}\n${list}\nNumber (Enter to cancel): `)).trim();
	const picked = /^\d+$/.test(answer) ? Number(answer) : 0;
	return picked >= 1 && picked <= labels.length ? picked - 1 : undefined;
}
