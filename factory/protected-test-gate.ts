/**
 * Deterministic `node:test` gate for `code-droid-fast` (`pre-build` admission and `post-build` verification).
 *
 * Deployment assumptions (N1):
 * - Template materialization resolves `__PROTECTED_TEST_GATE__` to the absolute `fileURLToPath` path of
 *   this file inside the extension checkout and freezes that path into published Factory definition versions
 *   (moving or reinstalling the extension invalidates versions referencing the previous checkout path).
 * - Command nodes invoke `node` from `PATH` directly against this `.ts` entrypoint, assuming Node with
 *   native TypeScript type stripping enabled (Node >= 22.18 / 23.6; tested on Node 26.15).
 *
 * Infrastructure errors (truncated reporter NDJSON, missing/corrupt post-build upstream index or summary,
 * spawn/signal failures, child timeout, or unexpected uncaught gate exceptions) exit `2` so `verify-cmd`
 * (`reject_exit_codes: [1]`) never routes crashes back to `implementer` as a test rejection.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resultHash, type UpstreamIndex } from "../bootstrap/contracts.ts";
import { errorMessage, isRecord, readRegularJsonNoSymlink, type BootstrapResult } from "../bootstrap/session-store.ts";
import { evaluateWriteScopePaths, normalizeWriteScopePath } from "../bootstrap/write-scope.ts";

export const SUPPORTED_TEST_RUNNER = "node:test";
export const PROTECTED_TEST_WRITE_PATHS = ["test/**"] as const;
export const DEFAULT_TEST_RUN_TIMEOUT_MS = 120_000;
const REPORTER_PATH = fileURLToPath(new URL("./protected-test-reporter.mjs", import.meta.url));
const TEST_AUTHOR_NODE_ID = "test-author";

export interface RegressionTestSpec {
	file?: string;
	test_name: string;
	expected_failure?: string;
}

export interface ProtectedTestSpec {
	testFiles: string[];
	resolvedFiles: Map<string, string>;
	regressionTests: RegressionTestSpec[];
}

export interface GateOutcome {
	exitCode: 0 | 1 | 2;
	message: string;
	stdout?: string;
	stderr?: string;
}

export interface ReporterError {
	name?: string;
	message?: string;
	code?: string;
	failureType?: string;
	cause?: {
		name?: string;
		message?: string;
		code?: string;
	};
}

export interface ReporterEventData {
	name?: string;
	file?: string;
	entryFile?: string;
	skip?: unknown;
	todo?: unknown;
	details?: {
		type?: string;
		error?: ReporterError;
	};
	success?: boolean;
	counts?: {
		tests?: number;
		failed?: number;
		passed?: number;
		cancelled?: number;
		skipped?: number;
		todo?: number;
	};
}

export interface ReporterEvent {
	type: "test:pass" | "test:fail" | "test:summary";
	data: ReporterEventData;
}

export interface NodeTestRunResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut?: boolean;
	timeoutMs?: number;
	spawnError?: string;
	stdout: string;
	stderr: string;
	events: ReporterEvent[];
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
	const rel = relative(rootDir, candidatePath);
	return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

function resolveProjectTestFile(realProjectCwd: string, rawPath: string): { rel: string; real: string } {
	if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0") || isAbsolute(rawPath)) {
		throw new Error(`test_files entry ${JSON.stringify(rawPath)} must be a non-empty project-relative path`);
	}
	const lexicalRel = normalizeWriteScopePath(realProjectCwd, rawPath, "test_files");
	if (evaluateWriteScopePaths([lexicalRel], PROTECTED_TEST_WRITE_PATHS).length > 0) {
		throw new Error(
			`Declared test file ${JSON.stringify(rawPath)} is outside test-only write scope (${PROTECTED_TEST_WRITE_PATHS.join(", ")})`,
		);
	}
	const joined = resolve(realProjectCwd, rawPath);
	if (!isInsideDir(realProjectCwd, joined)) {
		throw new Error(`test_files entry ${JSON.stringify(rawPath)} escapes project_cwd`);
	}
	if (!existsSync(joined)) {
		throw new Error(`Declared test file not found: ${rawPath}`);
	}
	const st = statSync(joined);
	if (!st.isFile()) {
		throw new Error(`Declared test path is not a regular file: ${rawPath}`);
	}
	const real = realpathSync(joined);
	if (!isInsideDir(realProjectCwd, real)) {
		throw new Error(`Declared test file ${JSON.stringify(rawPath)} resolves via symlink outside project_cwd`);
	}
	const rel = relative(realProjectCwd, real).split(sep).join("/");
	if (evaluateWriteScopePaths([rel], PROTECTED_TEST_WRITE_PATHS).length > 0) {
		throw new Error(
			`Declared test file ${JSON.stringify(rawPath)} (resolved: ${rel}) is outside test-only write scope (${PROTECTED_TEST_WRITE_PATHS.join(", ")})`,
		);
	}
	return { rel, real };
}

/** Validate and normalize `test-author`'s `test_files` and `regression_tests` outputs. */
export function parseTestAuthorProtectedSpec(
	outputs: Record<string, unknown> | undefined,
	projectCwd: string,
): ProtectedTestSpec {
	if (!outputs || !isRecord(outputs)) {
		throw new Error("test-author produced no structured outputs");
	}
	if (!Array.isArray(outputs.test_files) || outputs.test_files.length === 0) {
		throw new Error("test-author outputs.test_files must be a non-empty array of test file paths");
	}
	const realProjectCwd = realpathSync(projectCwd);
	const testFiles: string[] = [];
	const resolvedFiles = new Map<string, string>();
	for (const rawFile of outputs.test_files) {
		const { rel, real } = resolveProjectTestFile(realProjectCwd, typeof rawFile === "string" ? rawFile : "");
		if (!resolvedFiles.has(rel)) {
			testFiles.push(rel);
			resolvedFiles.set(rel, real);
		}
	}

	if (!Array.isArray(outputs.regression_tests)) {
		throw new Error("test-author outputs.regression_tests must be an array");
	}
	const regressionTests: RegressionTestSpec[] = outputs.regression_tests.map((entry, index) => {
		if (typeof entry === "string") {
			const trimmed = entry.trim();
			if (!trimmed) throw new Error(`regression_tests[${index}] string cannot be blank`);
			return {
				...(testFiles.length === 1 ? { file: testFiles[0] } : {}),
				test_name: trimmed,
			};
		}
		if (!isRecord(entry)) {
			throw new Error(`regression_tests[${index}] must be a string or object`);
		}
		if (typeof entry.test_name !== "string" || !entry.test_name.trim()) {
			throw new Error(`regression_tests[${index}].test_name must be a non-empty string`);
		}
		let normalizedFile: string | undefined;
		if (entry.file !== undefined) {
			if (typeof entry.file !== "string" || !entry.file.trim()) {
				throw new Error(`regression_tests[${index}].file must be a non-empty string`);
			}
			const resolved = resolveProjectTestFile(realProjectCwd, entry.file);
			if (!resolvedFiles.has(resolved.rel)) {
				throw new Error(`regression_tests[${index}].file ${JSON.stringify(entry.file)} is not listed in test_files`);
			}
			normalizedFile = resolved.rel;
		} else if (testFiles.length === 1) {
			normalizedFile = testFiles[0];
		}
		let expectedFailure: string | undefined;
		if (entry.expected_failure !== undefined) {
			if (typeof entry.expected_failure !== "string" || !entry.expected_failure.trim()) {
				throw new Error(`regression_tests[${index}].expected_failure must be a non-empty string`);
			}
			expectedFailure = entry.expected_failure;
		}
		return {
			...(normalizedFile !== undefined ? { file: normalizedFile } : {}),
			test_name: entry.test_name,
			...(expectedFailure !== undefined ? { expected_failure: expectedFailure } : {}),
		};
	});

	return { testFiles, resolvedFiles, regressionTests };
}

function readVerifiedUpstreamIndex(realSessionDir: string, upstreamIndexPath?: string): UpstreamIndex {
	const indexFile = upstreamIndexPath ? resolve(realSessionDir, upstreamIndexPath) : join(realSessionDir, "upstream-index.json");
	if (!existsSync(indexFile)) {
		throw new Error(`Missing upstream-index.json for test-author verification: ${indexFile}`);
	}
	if (!isInsideDir(realSessionDir, realpathSync(indexFile))) {
		throw new Error(`upstream-index.json path escapes session_dir: ${indexFile}`);
	}
	const raw = readRegularJsonNoSymlink<unknown>(indexFile, "upstream-index.json");
	if (!isRecord(raw) || raw.version !== 2 || !Array.isArray(raw.entries)) {
		throw new Error(`Unsupported or malformed upstream-index.json at ${indexFile}`);
	}
	return raw as unknown as UpstreamIndex;
}

/**
 * Resolve `test-author` outputs while always verifying `result_hash` against `upstream-index.json`
 * (using `options.upstreamIndexPath` when provided; failing closed if the index or hash is absent).
 */
function readVerifiedTestAuthorOutputs(options: {
	mode: "pre-build" | "post-build";
	sessionDir: string;
	upstreamIndexPath?: string;
	predecessorPathsJson?: string;
}): Record<string, unknown> | undefined {
	const realSessionDir = realpathSync(options.sessionDir);
	let resultFilePath: string | undefined;

	if (options.mode === "pre-build" && options.predecessorPathsJson) {
		const predMap = JSON.parse(options.predecessorPathsJson) as unknown;
		if (isRecord(predMap) && typeof predMap[TEST_AUTHOR_NODE_ID] === "string") {
			resultFilePath = predMap[TEST_AUTHOR_NODE_ID];
		}
	}

	const index = readVerifiedUpstreamIndex(realSessionDir, options.upstreamIndexPath);
	const entry = index.entries.findLast(item => item.node_id === TEST_AUTHOR_NODE_ID);
	if (!entry) {
		throw new Error("Missing test-author entry in upstream-index.json");
	}
	if (entry.status !== "success") {
		throw new Error(`test-author did not succeed (status: ${entry.status})`);
	}
	if (typeof entry.result_hash !== "string" || !entry.result_hash) {
		throw new Error("test-author entry in upstream-index.json is missing result_hash");
	}
	if (!resultFilePath) resultFilePath = entry.result_path;
	if (!resultFilePath) {
		throw new Error("Missing test-author result path");
	}
	const st = lstatSync(resultFilePath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`test-author result path must be a regular non-symlink file: ${resultFilePath}`);
	}
	if (!isInsideDir(realSessionDir, realpathSync(resultFilePath))) {
		throw new Error(`test-author result path escapes session_dir: ${resultFilePath}`);
	}
	const completion = readRegularJsonNoSymlink<{ result?: BootstrapResult }>(resultFilePath, "test-author result");
	if (!completion?.result || completion.result.status !== "success") {
		throw new Error(`test-author result is not successful (status: ${completion?.result?.status ?? "missing"})`);
	}
	if (resultHash(completion.result) !== entry.result_hash) {
		throw new Error("test-author result hash mismatch against upstream-index.json");
	}
	return completion.result.outputs;
}

/** Parse structured NDJSON events emitted by `protected-test-reporter.mjs`. */
export function parseReporterEvents(raw: string): ReporterEvent[] {
	const events: ReporterEvent[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const parsed = JSON.parse(trimmed) as unknown;
		if (!isRecord(parsed) || typeof parsed.type !== "string" || !isRecord(parsed.data)) {
			throw new Error(`Malformed reporter event record: ${trimmed.slice(0, 120)}`);
		}
		events.push(parsed as unknown as ReporterEvent);
	}
	return events;
}

async function execNodeTestRunner(
	projectCwd: string,
	testFiles: string[],
	options?: { reporterPath?: string; timeoutMs?: number },
): Promise<NodeTestRunResult> {
	const reporterPath = options?.reporterPath ?? REPORTER_PATH;
	const timeoutMs = options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
		? Math.floor(options.timeoutMs)
		: DEFAULT_TEST_RUN_TIMEOUT_MS;
	const tempDir = mkdtempSync(join(tmpdir(), "protected-test-gate-"));
	const eventsFile = join(tempDir, "events.ndjson");
	try {
		const childEnv: NodeJS.ProcessEnv = { ...process.env };
		delete childEnv.NODE_TEST_CONTEXT;
		const args = [
			"--test",
			`--test-reporter=${reporterPath}`,
			`--test-reporter-destination=${eventsFile}`,
			"--test-reporter=spec",
			"--test-reporter-destination=stdout",
			...testFiles,
		];
		const run = await new Promise<{
			exitCode: number | null;
			signal: NodeJS.Signals | null;
			timedOut: boolean;
			spawnError?: string;
			stdout: string;
			stderr: string;
		}>(resolveRun => {
			let stdout = "";
			let stderr = "";
			let spawnError: string | undefined;
			let timedOut = false;
			let settled = false;
			let killTimer: NodeJS.Timeout | undefined;
			let child: ReturnType<typeof spawn> | undefined;
			const finish = (result: {
				exitCode: number | null;
				signal: NodeJS.Signals | null;
				timedOut: boolean;
				spawnError?: string;
				stdout: string;
				stderr: string;
			}) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeoutTimer);
				if (killTimer) clearTimeout(killTimer);
				resolveRun(result);
			};

			const timeoutTimer = setTimeout(() => {
				timedOut = true;
				try { child?.kill("SIGTERM"); } catch { /* ignore */ }
				killTimer = setTimeout(() => {
					try { child?.kill("SIGKILL"); } catch { /* ignore */ }
				}, 500);
				killTimer.unref();
			}, timeoutMs);

			try {
				child = spawn(process.execPath, args, {
					cwd: projectCwd,
					shell: false,
					env: childEnv,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				finish({ exitCode: null, signal: null, timedOut: false, spawnError: errorMessage(error), stdout, stderr });
				return;
			}
			child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
			child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
			child.on("error", err => {
				spawnError = errorMessage(err);
				finish({ exitCode: null, signal: null, timedOut, spawnError, stdout, stderr });
			});
			child.on("close", (exitCode, signal) => {
				finish({ exitCode, signal, timedOut, spawnError, stdout, stderr });
			});
		});

		const events = existsSync(eventsFile)
			? parseReporterEvents(readFileSync(eventsFile, "utf8"))
			: [];
		return { ...run, timeoutMs, events };
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

function normalizeEventEntryFile(ev: ReporterEvent): string | undefined {
	if (!ev.data.entryFile) return undefined;
	try {
		return realpathSync(ev.data.entryFile);
	} catch {
		return ev.data.entryFile;
	}
}

function isAssertionError(error: ReporterError | undefined): boolean {
	if (!error || error.failureType !== "testCodeFailure") return false;
	return error.cause?.code === "ERR_ASSERTION" && error.cause?.name === "AssertionError";
}

function matchesSpecEntry(
	ev: ReporterEvent,
	spec: RegressionTestSpec,
	resolvedFiles: Map<string, string>,
): boolean {
	if (!ev.data.entryFile || ev.data.details?.type === "suite") return false;
	if (ev.data.name !== spec.test_name) return false;
	if (!spec.file) return true;
	const expectedReal = resolvedFiles.get(spec.file);
	return expectedReal !== undefined && normalizeEventEntryFile(ev) === expectedReal;
}

/** Classify a `pre-build` runner execution against `test-author`'s declared regression specs. */
export function classifyPreBuildRun(
	spec: ProtectedTestSpec,
	run: NodeTestRunResult,
): GateOutcome {
	if (run.timedOut) {
		const msg = `Protected test runner timed out after ${run.timeoutMs ?? DEFAULT_TEST_RUN_TIMEOUT_MS}ms during pre-build check`;
		return { exitCode: 2, message: msg, stderr: [msg, run.stderr.trim()].filter(Boolean).join("\n") };
	}
	if (run.spawnError || run.signal !== null) {
		const msg = `Protected test runner failed (${run.spawnError ?? `signal ${run.signal}`})`;
		return { exitCode: 2, message: msg, stderr: [msg, run.stderr.trim()].filter(Boolean).join("\n") };
	}

	const fileLevelFailure = run.events.find(ev => ev.type === "test:fail" && !ev.data.entryFile);
	if (fileLevelFailure) {
		const errSummary = fileLevelFailure.data.details?.error?.message ?? "module load or syntax failure";
		const msg = `BLOCKED: Setup or load error in ${fileLevelFailure.data.file ?? fileLevelFailure.data.name ?? "test file"}: ${errSummary}`;
		return { exitCode: 1, message: msg, stderr: [msg, run.stderr.trim(), run.stdout.trim()].filter(Boolean).join("\n") };
	}

	const hookFailure = run.events.find(ev => ev.type === "test:fail" && ev.data.details?.error?.failureType === "hookFailed");
	if (hookFailure) {
		const causeMsg = hookFailure.data.details?.error?.cause?.message ?? hookFailure.data.details?.error?.message ?? "hook failed";
		const msg = `BLOCKED: Setup/teardown hook error in ${hookFailure.data.name ?? "test"}: ${causeMsg}`;
		return { exitCode: 1, message: msg, stderr: [msg, run.stdout.trim()].filter(Boolean).join("\n") };
	}

	const leafEvents = run.events.filter(ev =>
		(ev.type === "test:pass" || ev.type === "test:fail")
		&& Boolean(ev.data.entryFile)
		&& ev.data.details?.type !== "suite",
	);
	const matchedLeafSet = new Set<ReporterEvent>();

	for (const entry of spec.regressionTests) {
		const matches = leafEvents.filter(ev => matchesSpecEntry(ev, entry, spec.resolvedFiles));
		if (matches.length === 0) {
			const msg = `BLOCKED: Named regression test ${JSON.stringify(entry.test_name)} was not found or did not execute in ${entry.file ?? spec.testFiles.join(", ")}`;
			return { exitCode: 1, message: msg, stderr: [msg, run.stdout.trim()].filter(Boolean).join("\n") };
		}
		for (const ev of matches) matchedLeafSet.add(ev);
		if (matches.some(ev => ev.data.skip !== undefined || ev.data.todo !== undefined)) {
			const msg = `BLOCKED: Regression test ${JSON.stringify(entry.test_name)} was skipped or marked todo instead of reproducing the expected failure`;
			return { exitCode: 1, message: msg, stderr: msg };
		}
		if (matches.some(ev => ev.type === "test:pass")) {
			const msg = `BLOCKED: Regression test ${JSON.stringify(entry.test_name)} already passed against unfixed source`;
			return { exitCode: 1, message: msg, stderr: msg };
		}
		for (const failEv of matches) {
			const err = failEv.data.details?.error;
			if (!isAssertionError(err)) {
				const errKind = err?.cause?.name ?? err?.name ?? "Error";
				const errText = err?.cause?.message ?? err?.message ?? "unrecognized failure";
				const msg = `BLOCKED: Unrecognized non-assertion failure in regression test ${JSON.stringify(entry.test_name)} (${errKind}: ${errText})`;
				return { exitCode: 1, message: msg, stderr: [msg, run.stdout.trim()].filter(Boolean).join("\n") };
			}
			if (entry.expected_failure !== undefined) {
				const haystack = [err?.cause?.message, err?.message].filter((s): s is string => typeof s === "string").join("\n");
				if (!haystack.includes(entry.expected_failure)) {
					const msg = `BLOCKED: Regression test ${JSON.stringify(entry.test_name)} failed with unexpected assertion (${err?.cause?.message ?? err?.message ?? "none"}) instead of expected (${entry.expected_failure})`;
					return { exitCode: 1, message: msg, stderr: msg };
				}
			}
		}
	}

	const unrelatedFailure = leafEvents.find(ev =>
		ev.type === "test:fail"
		&& !matchedLeafSet.has(ev)
		&& ev.data.details?.error?.failureType !== "subtestsFailed",
	);
	if (unrelatedFailure) {
		const err = unrelatedFailure.data.details?.error;
		const msg = `BLOCKED: Unrelated test ${JSON.stringify(unrelatedFailure.data.name ?? "unknown")} failed during pre-build check (${err?.cause?.message ?? err?.message ?? "failed"})`;
		return { exitCode: 1, message: msg, stderr: [msg, run.stdout.trim()].filter(Boolean).join("\n") };
	}

	const msg = `Pre-build check admitted implementer: ${spec.regressionTests.length} regression test(s) reproduced expected assertion failure`;
	return {
		exitCode: 0,
		message: msg,
		stdout: JSON.stringify({
			status: "success",
			summary: msg,
			outputs: {
				runner: SUPPORTED_TEST_RUNNER,
				pre_build_verified: true,
				test_files: spec.testFiles,
				verified_regression_tests: spec.regressionTests.map(r => r.test_name),
			},
		}),
	};
}

/** Classify a `post-build` runner execution over `test-author`'s declared protected test files. */
export function classifyPostBuildRun(
	spec: ProtectedTestSpec,
	run: NodeTestRunResult,
): GateOutcome {
	if (run.timedOut) {
		const msg = `Protected test runner timed out after ${run.timeoutMs ?? DEFAULT_TEST_RUN_TIMEOUT_MS}ms`;
		return { exitCode: 2, message: msg, stderr: [msg, run.stderr.trim()].filter(Boolean).join("\n") };
	}
	if (run.spawnError || run.signal !== null) {
		const msg = `Protected test runner failed (${run.spawnError ?? `signal ${run.signal}`})`;
		return { exitCode: 2, message: msg, stderr: [msg, run.stderr.trim()].filter(Boolean).join("\n") };
	}
	const overallSummary = [...run.events].reverse().find(ev => ev.type === "test:summary" && ev.data.file === undefined);
	if (!overallSummary?.data.counts) {
		const msg = "Protected test runner produced no overall summary";
		return { exitCode: 2, message: msg, stderr: [msg, run.stderr.trim(), run.stdout.trim()].filter(Boolean).join("\n") };
	}

	const leafPasses = run.events.filter(ev =>
		ev.type === "test:pass"
		&& Boolean(ev.data.entryFile)
		&& ev.data.details?.type !== "suite",
	);
	for (const entry of spec.regressionTests) {
		const passed = leafPasses.filter(ev => matchesSpecEntry(ev, entry, spec.resolvedFiles));
		if (passed.length === 0) {
			const msg = `Protected regression test ${JSON.stringify(entry.test_name)} did not pass`;
			return { exitCode: 1, message: msg, stderr: msg, stdout: run.stdout };
		}
		if (passed.some(ev => ev.data.skip !== undefined || ev.data.todo !== undefined)) {
			const msg = `Protected regression test ${JSON.stringify(entry.test_name)} was skipped or marked todo`;
			return { exitCode: 1, message: msg, stderr: msg, stdout: run.stdout };
		}
	}

	const counts = overallSummary.data.counts;
	if (run.exitCode !== 0 || !overallSummary.data.success || (counts.tests ?? 0) === 0 || (counts.failed ?? 0) > 0 || (counts.cancelled ?? 0) > 0) {
		const msg = `Declared protected test file(s) failed (${counts.passed ?? 0} passed, ${counts.failed ?? 0} failed, ${counts.tests ?? 0} total)`;
		return { exitCode: 1, message: msg, stderr: [msg, run.stderr.trim()].filter(Boolean).join("\n"), stdout: run.stdout };
	}

	const msg = `All ${counts.tests} test(s) across ${spec.testFiles.length} declared protected test file(s) passed`;
	return {
		exitCode: 0,
		message: msg,
		stdout: JSON.stringify({
			status: "success",
			summary: msg,
			outputs: {
				runner: SUPPORTED_TEST_RUNNER,
				verified_test_files: spec.testFiles,
				verified_regression_tests: spec.regressionTests.map(r => r.test_name),
				passed_count: counts.passed ?? counts.tests ?? 0,
			},
		}),
	};
}

/** Run the deterministic `node:test` protected-test gate in `pre-build` or `post-build` mode. */
export async function runProtectedTestGate(options: {
	mode: "pre-build" | "post-build";
	projectCwd: string;
	sessionDir: string;
	upstreamIndexPath?: string;
	predecessorPathsJson?: string;
	reporterPath?: string;
	timeoutMs?: number;
}): Promise<GateOutcome> {
	let spec: ProtectedTestSpec;
	try {
		const outputs = readVerifiedTestAuthorOutputs(options);
		spec = parseTestAuthorProtectedSpec(outputs, options.projectCwd);
		if (options.mode === "pre-build" && spec.regressionTests.length === 0) {
			const msg = "BLOCKED: test-author declared no regression_tests; pre-build check requires at least one named regression test reproducing the expected behavioral failure";
			return { exitCode: 1, message: msg, stderr: msg };
		}
	} catch (error) {
		const msg = `${options.mode === "pre-build" ? "BLOCKED: " : ""}${errorMessage(error)}`;
		return { exitCode: options.mode === "pre-build" ? 1 : 2, message: msg, stderr: msg };
	}

	try {
		const run = await execNodeTestRunner(options.projectCwd, spec.testFiles, {
			reporterPath: options.reporterPath,
			timeoutMs: options.timeoutMs,
		});
		return options.mode === "pre-build"
			? classifyPreBuildRun(spec, run)
			: classifyPostBuildRun(spec, run);
	} catch (error) {
		const msg = `Protected test gate internal error: ${errorMessage(error)}`;
		return { exitCode: 2, message: msg, stderr: msg };
	}
}

async function main(argv: string[]): Promise<number> {
	try {
		const modeIdx = argv.indexOf("--mode");
		const mode = modeIdx >= 0 ? argv[modeIdx + 1] : undefined;
		if (mode !== "pre-build" && mode !== "post-build") {
			process.stderr.write("Usage: protected-test-gate.ts --mode <pre-build|post-build>\n");
			return 2;
		}
		const projectCwd = process.env.BOOTSTRAP_PROJECT_CWD ?? process.cwd();
		const sessionDir = process.env.BOOTSTRAP_SESSION_DIR;
		if (!sessionDir) {
			process.stderr.write("BOOTSTRAP_SESSION_DIR is required\n");
			return 2;
		}
		const outcome = await runProtectedTestGate({
			mode,
			projectCwd,
			sessionDir,
			upstreamIndexPath: process.env.BOOTSTRAP_UPSTREAM_INDEX_PATH,
			predecessorPathsJson: process.env.BOOTSTRAP_PREDECESSOR_PATHS,
		});
		if (outcome.stdout) process.stdout.write(outcome.stdout.endsWith("\n") ? outcome.stdout : `${outcome.stdout}\n`);
		if (outcome.stderr) process.stderr.write(outcome.stderr.endsWith("\n") ? outcome.stderr : `${outcome.stderr}\n`);
		return outcome.exitCode;
	} catch (error) {
		process.stderr.write(`Protected test gate internal error: ${errorMessage(error)}\n`);
		return 2;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	main(process.argv.slice(2)).then(
		code => { process.exitCode = code; },
		error => {
			process.stderr.write(`Protected test gate internal error: ${errorMessage(error)}\n`);
			process.exitCode = 2;
		},
	);
}
