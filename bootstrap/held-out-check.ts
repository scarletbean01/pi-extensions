/**
 * Held-out checks for `/factory review-proposal`: human-declared commands run on explicit request.
 * Changes to the checkout are detected by snapshots, not prevented. This is not a sandbox.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { acquireCheckoutObservation, type CheckoutObservationLease } from "./checkout-observation.ts";
import { buildCommandEnv, sanitizeExcerptControlChars } from "./command-runner.ts";
import { readBootstrapConfig } from "./model-utils.ts";
import { errorMessage, isRecord, killProcessGroup, processGroupAlive, processStartTime, validateCommandArgs, validateCommandString } from "./session-store.ts";
import { captureSnapshot, diffSnapshots, type SnapshotOptions } from "./snapshot.ts";

export const HELD_OUT_CHECK_DEFAULT_TIMEOUT_MS = 120_000;
export const HELD_OUT_CHECK_MAX_TIMEOUT_MS = 600_000;
const MAX_CHECKS = 32;
const CHECK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const OUTPUT_CAPTURE_BYTES = 8 * 1024;
const TAIL_MAX_LINES = 20;
const TAIL_MAX_CHARS = 2000;
const LISTED_CHANGES = 10;

export interface HeldOutCheck {
	name: string;
	argv: string[];
	timeoutMs: number;
}

export interface HeldOutCheckResult {
	check: HeldOutCheck;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: string;
	timedOut: boolean;
	durationMs: number;
	outputTail: string;
	outputTruncated: boolean;
	/** Why the result cannot be trusted; unset when the checkout was observed unchanged. */
	invalid?: string;
}

/** Read the `heldOutChecks` allow-list from the checkout's project config only. */
export function readHeldOutChecks(checkout: string): HeldOutCheck[] {
	const path = join(checkout, ".pi", "bootstrap.json");
	const raw = readBootstrapConfig(path).heldOutChecks;
	if (raw === undefined) return [];
	const fail = (reason: string): never => { throw new Error(`${path}: heldOutChecks ${reason}`); };
	if (!isRecord(raw)) return fail("must be an object of named checks");
	const entries = Object.entries(raw);
	if (entries.length > MAX_CHECKS) fail(`declares more than ${MAX_CHECKS} checks`);
	return entries.map(([name, value]) => {
		if (!CHECK_NAME.test(name)) fail(`has an invalid check name ${JSON.stringify(name)}`);
		if (!isRecord(value) || Object.keys(value).some(key => key !== "argv" && key !== "timeout_ms")) {
			return fail(`"${name}" must be { "argv": [...], "timeout_ms"?: number }`);
		}
		const argv = validateCommandArgs(value.argv, `${path}: heldOutChecks "${name}" argv`);
		validateCommandString(argv[0], `${path}: heldOutChecks "${name}" argv[0]`);
		const timeoutMs = value.timeout_ms ?? HELD_OUT_CHECK_DEFAULT_TIMEOUT_MS;
		if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > HELD_OUT_CHECK_MAX_TIMEOUT_MS) {
			fail(`"${name}" timeout_ms must be an integer between 1 and ${HELD_OUT_CHECK_MAX_TIMEOUT_MS}`);
		}
		return { name, argv, timeoutMs: timeoutMs as number };
	});
}

interface Execution {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: string;
	timedOut: boolean;
	survivingWriter: boolean;
	output: Buffer;
	outputTruncated: boolean;
}

async function execute(check: HeldOutCheck, cwd: string, env: NodeJS.ProcessEnv, lease: CheckoutObservationLease): Promise<Execution> {
	let output = Buffer.alloc(0);
	let outputTruncated = false;
	let timedOut = false;
	const [command, ...args] = check.argv;
	let child;
	try {
		child = spawn(command!, args, { cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	} catch (error) {
		return { exitCode: null, signal: null, spawnError: errorMessage(error), timedOut, survivingWriter: false, output, outputTruncated };
	}
	const pid = child.pid;
	const startTime = pid ? processStartTime(pid) : undefined;
	// If this session exits mid-check, take the check's process group with it.
	const killOnExit = () => { try { if (pid) process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } };
	process.once("exit", killOnExit);
	const collect = (chunk: Buffer) => {
		output = Buffer.concat([output, chunk]);
		if (output.length > OUTPUT_CAPTURE_BYTES) {
			output = Buffer.from(output.subarray(output.length - OUTPUT_CAPTURE_BYTES));
			outputTruncated = true;
		}
	};
	child.stdout.on("data", collect);
	child.stderr.on("data", collect);

	let timer: NodeJS.Timeout | undefined;
	let spawnError: string | undefined;
	let survivingWriter = false;
	try {
		const finished = new Promise<void>(resolve => {
			child.on("error", error => { spawnError = errorMessage(error); resolve(); });
			child.on("exit", () => {
				// A process outside the group can hold the pipes open, so "close" is not awaited for long.
				const drain = setTimeout(resolve, 500);
				child.once("close", () => { clearTimeout(drain); resolve(); });
			});
			timer = setTimeout(() => {
				timedOut = true;
				const kill = pid ? killProcessGroup(pid, 1000, startTime) : Promise.resolve(true);
				void kill.catch(() => false).then(() => setTimeout(resolve, 1000));
			}, check.timeoutMs);
		});
		if (pid) lease.trackProcessGroup(pid, startTime);
		await finished;
	} finally {
		clearTimeout(timer);
		try {
			if (pid && processGroupAlive(pid, startTime)) {
				survivingWriter = !(await killProcessGroup(pid, 1000, startTime)) || processGroupAlive(pid, startTime);
			}
		} catch { survivingWriter = true; }
		if (survivingWriter) lease.keepForSurvivingWriter();
		process.off("exit", killOnExit);
		child.stdout.destroy();
		child.stderr.destroy();
		child.unref();
	}
	return { exitCode: child.exitCode, signal: child.signalCode, spawnError, timedOut, survivingWriter, output, outputTruncated };
}

/** Run one declared check under an exclusive checkout lease. Throws without running anything if the checkout is held. */
export async function runHeldOutCheck(request: {
	checkout: string;
	check: HeldOutCheck;
	proposalId: string;
	env?: NodeJS.ProcessEnv;
	snapshotOptions?: SnapshotOptions;
}): Promise<HeldOutCheckResult> {
	const { checkout, check } = request;
	const refuse = (reason: string): never => { throw new Error(`Held-out check "${check.name}" not run: ${reason}`); };
	const instanceId = `held-out-check-${randomUUID()}`;
	let lease: CheckoutObservationLease;
	try {
		lease = await acquireCheckoutObservation({
			projectCwd: checkout,
			runId: `held-out-check:${request.proposalId}`,
			nodeId: check.name,
			instanceId,
			attemptId: instanceId,
			mode: "exclusive",
			waitMs: 0,
		});
	} catch (error) {
		return refuse(errorMessage(error).replace("Timed out waiting for checkout observation window", "the checkout is in use"));
	}
	try {
		const before = captureSnapshot(checkout, undefined, request.snapshotOptions);
		if (!before.complete) refuse(`the checkout snapshot is incomplete, so changes could not be detected (${before.reason})`);
		const started = Date.now();
		const run = await execute(check, checkout, buildCommandEnv(request.env ?? process.env), lease);
		const durationMs = Date.now() - started;
		const after = captureSnapshot(checkout, undefined, request.snapshotOptions);
		const changed = after.complete ? diffSnapshots(before.files, after.files) : [];
		const leaseError = lease.observationError();
		const invalid = !after.complete ? `the checkout could not be re-read after the check (${after.reason})`
			: changed.length ? `the check changed the checkout: ${changed.slice(0, LISTED_CHANGES).map(path => JSON.stringify(path)).join(", ")}${changed.length > LISTED_CHANGES ? ` (+${changed.length - LISTED_CHANGES} more)` : ""}`
			: run.survivingWriter ? "a check process may still be running; the checkout stays held until it stops"
			: leaseError;
		return {
			check,
			exitCode: run.exitCode,
			signal: run.signal,
			...(run.spawnError ? { spawnError: run.spawnError } : {}),
			timedOut: run.timedOut,
			durationMs,
			outputTail: run.output.toString("utf8"),
			outputTruncated: run.outputTruncated,
			...(invalid ? { invalid } : {}),
		};
	} finally {
		lease.release(); // A no-op once the lease is retained for a surviving writer.
	}
}

const GIT_STATUS_TIMEOUT_MS = 5000;

export function heldOutCheckConfigWarning(checkout: string): string | undefined {
	try {
		const status = execFileSync(
			"git",
			[
				"-c", "core.fsmonitor=false",
				"-c", "core.untrackedCache=false",
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignored",
				"--",
				"./.pi/bootstrap.json",
			],
			{
				cwd: checkout,
				encoding: "utf8",
				timeout: GIT_STATUS_TIMEOUT_MS,
				env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
		if (status.length > 0) {
			return "WARNING: .pi/bootstrap.json has uncommitted or untracked changes in git; verify the full command before running.";
		}
	} catch {
		// Not a git repository or git unavailable; skip git-diff warning.
	}
	return undefined;
}

export function formatHeldOutCheckConfirmDetail(check: HeldOutCheck, checkout: string): string {
	const fullArgv = sanitizeExcerptControlChars(JSON.stringify(check.argv));
	const warning = heldOutCheckConfigWarning(checkout);
	return [
		...(warning ? [warning] : []),
		`Check: ${check.name}`,
		`Checkout: ${checkout}`,
		`Timeout: ${check.timeoutMs}ms`,
		`Full argv: ${fullArgv}`,
	].join("\n");
}

export function formatHeldOutCheckLabel(check: HeldOutCheck): string {
	const argv = sanitizeExcerptControlChars(JSON.stringify(check.argv));
	return `${check.name}: ${argv.length > 120 ? `${argv.slice(0, 119)}…` : argv}`;
}

export function formatHeldOutCheckResult(result: HeldOutCheckResult): string {
	const clean = sanitizeExcerptControlChars(stripVTControlCharacters(result.outputTail)).trimEnd();
	const lines = clean.split("\n");
	const tail = Array.from(lines.slice(-TAIL_MAX_LINES).join("\n"));
	const clipped = result.outputTruncated || lines.length > TAIL_MAX_LINES || tail.length > TAIL_MAX_CHARS;
	const status = result.spawnError ? `failed to start (${sanitizeExcerptControlChars(result.spawnError)})`
		: result.timedOut ? `timed out after ${result.check.timeoutMs}ms`
		: result.signal ? `killed by ${result.signal}`
		: `exit ${result.exitCode}`;
	return [
		`Held-out check "${result.check.name}" (advisory; not stored)`,
		...(result.invalid ? [`!!! INVALID RESULT: ${result.invalid} !!!`] : []),
		`Exit status: ${status}`,
		`Duration: ${(result.durationMs / 1000).toFixed(1)}s`,
		`Output tail${clipped ? " (truncated)" : ""}:`,
		// Prefixed so printed text cannot pose as part of the dialog.
		...(clean ? tail.slice(-TAIL_MAX_CHARS).join("").split("\n").map(line => `  | ${line}`) : ["  (no output)"]),
		"A pass shows only what the check printed; it does not prove the rule correct.",
	].join("\n");
}
