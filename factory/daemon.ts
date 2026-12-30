import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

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

export interface FactoryCommandMessage {
	level: "info" | "warning" | "error";
	text: string;
}

export interface DaemonConfirmationPrompt {
	title: string;
	message: string;
	kind?: string;
}

export interface DaemonRequest {
	id: string;
	action: string;
	args?: string[];
	confirmed?: boolean;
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

export interface DaemonStatusInfo {
	running: boolean;
	socket_path: string;
	pid?: number;
	error?: string;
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

export function isBootstrapWorkerSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_BOOTSTRAP_WORKER === "1" || Boolean(env.BOOTSTRAP_ATTEMPT_ID);
}

export function resolveDaemonSocketPath(
	env: NodeJS.ProcessEnv = process.env,
	home: string = homedir(),
): string {
	let socketPath: string;
	if (env.PI_FACTORY_DAEMON_SOCKET !== undefined) {
		const trimmed = env.PI_FACTORY_DAEMON_SOCKET.trim();
		if (!trimmed) throw new Error("PI_FACTORY_DAEMON_SOCKET cannot be empty.");
		socketPath = resolve(trimmed);
	} else {
		const statePath = env.FACTORY_STATE_PATH !== undefined && env.FACTORY_STATE_PATH.trim()
			? env.FACTORY_STATE_PATH
			: join(env.PI_FACTORY_STATE_DIR ?? env.PI_BOOTSTRAP_STATE_DIR ?? join(home, ".pi", "agent", "bootstrap-sessions"), "factories.sqlite");
		socketPath = join(dirname(resolve(statePath)), "daemon.sock");
	}
	if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
		throw new Error(`Factory daemon socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES} bytes: ${socketPath}`);
	}
	return socketPath;
}

export function resolveDaemonLockPath(socketPath: string): string {
	return `${socketPath}.lock`;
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
): Promise<DaemonResponse> {
	const id = input.id ?? randomUUID();
	const payload: DaemonRequest = {
		id,
		action: input.action,
		...(input.args ? { args: input.args } : {}),
		...(input.confirmed !== undefined ? { confirmed: input.confirmed } : {}),
		...(input.answers ? { answers: input.answers } : {}),
	};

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
			try { socket?.destroy(); } catch { /* already closed */ }
			if (err) rejectPromise(err);
			else resolvePromise(value!);
		};

		const timer = setTimeout(() => {
			if (sent) finish(new DaemonConnectionLostError(socketPath, `timed out after ${timeoutMs}ms waiting for response`));
			else finish(new DaemonDownError(socketPath, `timed out after ${timeoutMs}ms connecting to daemon`));
		}, timeoutMs);
		timer.unref?.();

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

export async function probeDaemon(socketPath: string, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<DaemonStatusInfo> {
	try {
		const res = await sendDaemonRequest(socketPath, { action: "ping" }, timeoutMs);
		if (!res.ok) {
			return { running: false, socket_path: socketPath, error: res.error };
		}
		const pid = res.data && typeof res.data === "object" && typeof (res.data as { pid?: unknown }).pid === "number"
			? (res.data as { pid: number }).pid
			: undefined;
		return {
			running: true,
			socket_path: socketPath,
			...(pid !== undefined ? { pid } : {}),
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
}): Promise<DaemonControlServerHandle> {
	const { socketPath, onRequest, onError } = options;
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

	const server: Server = createServer(socket => {
		socket.setEncoding("utf8");
		let buffer = "";
		let handling = false;

		socket.on("error", () => { /* client reset or disconnect */ });
		socket.on("data", chunk => {
			if (handling) return;
			buffer += chunk;
			if (Buffer.byteLength(buffer, "utf8") > MAX_CONTROL_MESSAGE_BYTES) {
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
			await new Promise<void>(r => server.close(() => r()));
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

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

function acquireDaemonLock(lockPath: string, socketPath: string): () => void {
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, socketPath, startedAt: new Date().toISOString() }), "utf8");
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
			let holderPid: number | undefined;
			try {
				const raw = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
				if (typeof raw.pid === "number") holderPid = raw.pid;
			} catch { /* corrupt or half-written lock */ }
			if (holderPid !== undefined && isPidAlive(holderPid)) {
				throw new Error(`Another factory daemon (PID ${holderPid}) already holds ${lockPath}`);
			}
			// Stale lock from a dead process; remove and retry once.
			if (attempt === 0) {
				try { unlinkSync(lockPath); } catch { /* raced */ }
				continue;
			}
			throw new Error(`Cannot acquire factory daemon lock at ${lockPath}`);
		}
	}
	throw new Error(`Cannot acquire factory daemon lock at ${lockPath}`);
}

export async function runDaemonServe(options: {
	env: NodeJS.ProcessEnv;
	cwd: string;
	bootstrapPath: string;
}): Promise<number> {
	const { env, cwd, bootstrapPath } = options;
	const socketPath = resolveDaemonSocketPath(env);
	const lockPath = resolveDaemonLockPath(socketPath);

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
		releaseLock = acquireDaemonLock(lockPath, socketPath);
	} catch (error) {
		process.stderr.write(`${errorText(error)}\n`);
		return DAEMON_EXIT_CODES.error;
	}

	const childEnv: NodeJS.ProcessEnv = {
		...env,
		PI_FACTORY_DAEMON: "1",
		PI_FACTORY_DAEMON_SOCKET: socketPath,
	};

	let shuttingDown = false;
	const child = spawn("pi", [
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-context-files",
		"--offline",
		"--no-session",
		"--mode", "rpc",
		"-e", bootstrapPath,
	], {
		cwd,
		env: childEnv,
		stdio: ["pipe", "pipe", "pipe"],
	});

	// Drain Pi RPC stdout so the child never blocks on a full pipe; command results travel over the control socket.
	child.stdout.on("data", () => { /* intentionally drained */ });
	child.stderr.on("data", chunk => {
		process.stderr.write(chunk);
	});

	const stopChild = () => {
		if (shuttingDown) return;
		shuttingDown = true;
		if (child.exitCode === null && child.signalCode === null) {
			try { child.kill("SIGTERM"); } catch { /* already gone */ }
			const killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) {
					try { child.kill("SIGKILL"); } catch { /* already gone */ }
				}
			}, 4_000);
			killTimer.unref?.();
		}
	};

	const onSigInt = () => stopChild();
	const onSigTerm = () => stopChild();
	process.on("SIGINT", onSigInt);
	process.on("SIGTERM", onSigTerm);

	try {
		const exitCode = await new Promise<number>(resolveExit => {
			child.once("error", err => {
				process.stderr.write(`Failed to start pi daemon process: ${err.message}\n`);
				resolveExit(DAEMON_EXIT_CODES.error);
			});
			child.once("exit", (code, signal) => {
				if (shuttingDown) resolveExit(DAEMON_EXIT_CODES.ok);
				else if (typeof code === "number") resolveExit(code === 0 ? DAEMON_EXIT_CODES.error : code);
				else resolveExit(signal ? DAEMON_EXIT_CODES.error : DAEMON_EXIT_CODES.error);
			});
		});
		return exitCode;
	} finally {
		process.off("SIGINT", onSigInt);
		process.off("SIGTERM", onSigTerm);
		releaseLock?.();
	}
}

export async function promptConfirmation(prompt: DaemonConfirmationPrompt): Promise<boolean> {
	process.stderr.write(`${prompt.title}\n${prompt.message}\nProceed? [y/N] `);
	const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
	try {
		const answer = await new Promise<string>(resolveAnswer => {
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
		return /^y(es)?$/i.test(answer.trim());
	} finally {
		rl.close();
	}
}
