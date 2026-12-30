/** Manual-only scale benchmark for the shared filesystem snapshot path. Not included in the test suite. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, platform, release, totalmem, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { captureSnapshot, diffSnapshots, type RepoSnapshot, type SnapshotFileCacheEntry } from "./snapshot.ts";

export const SNAPSHOT_BENCHMARK_FILE_COUNT = 100_000;
export const SNAPSHOT_BENCHMARK_FILE_BYTES = 1024;
export const SNAPSHOT_BENCHMARK_IGNORED_FILE_COUNT = 1_000;
export const SNAPSHOT_BENCHMARK_LATENCY_CEILING_MS = 5_000;

const FIXTURE_GITIGNORE = "ignored/\n!untracked/\n!untracked/**\n";

export interface SnapshotBenchmarkFixtureOptions {
	fileCount?: number;
	fileBytes?: number;
	ignoredFileCount?: number;
}

export interface SnapshotBenchmarkFixture {
	projectRoot: string;
	fileCount: number;
	fileBytes: number;
	ignoredFileCount: number;
	untrackedFileCount: number;
	dataBytes: number;
	ignoredPath: string;
	untrackedPath: string;
}

function assertCount(value: number, name: string, minimum: number): void {
	if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be a safe integer >= ${minimum}`);
}

function bucketPath(category: "ignored" | "untracked", index: number): string {
	const bucket = Math.floor(index / 1000).toString().padStart(3, "0");
	const file = index.toString().padStart(6, "0");
	return `${category}/${bucket}/file-${file}.bin`;
}

/** Build a Git checkout whose data files are untracked, with the first subset ignored by .gitignore. */
export function createSnapshotBenchmarkFixture(
	projectRoot: string,
	options: SnapshotBenchmarkFixtureOptions = {},
): SnapshotBenchmarkFixture {
	const fileCount = options.fileCount ?? SNAPSHOT_BENCHMARK_FILE_COUNT;
	const fileBytes = options.fileBytes ?? SNAPSHOT_BENCHMARK_FILE_BYTES;
	const ignoredFileCount = options.ignoredFileCount ?? SNAPSHOT_BENCHMARK_IGNORED_FILE_COUNT;
	assertCount(fileCount, "fileCount", 2);
	assertCount(fileBytes, "fileBytes", 1);
	assertCount(ignoredFileCount, "ignoredFileCount", 1);
	if (ignoredFileCount >= fileCount) throw new Error("ignoredFileCount must leave at least one untracked data file");
	if (existsSync(projectRoot) && readdirSync(projectRoot).length > 0) {
		throw new Error(`Fixture directory is not empty: ${projectRoot}`);
	}

	mkdirSync(projectRoot, { recursive: true });
	writeFileSync(join(projectRoot, ".gitignore"), FIXTURE_GITIGNORE);
	execFileSync("git", ["init", "--quiet"], { cwd: projectRoot, stdio: "ignore" });
	const payload = Buffer.alloc(fileBytes, 0x61);
	let ignoredPath = "";
	let untrackedPath = "";
	const writeCategory = (category: "ignored" | "untracked", count: number): void => {
		for (let index = 0; index < count; index++) {
			const relPath = bucketPath(category, index);
			const fullPath = join(projectRoot, relPath);
			mkdirSync(dirname(fullPath), { recursive: true });
			writeFileSync(fullPath, payload);
			if (index === 0) {
				if (category === "ignored") ignoredPath = relPath;
				else untrackedPath = relPath;
			}
		}
	};
	writeCategory("ignored", ignoredFileCount);
	writeCategory("untracked", fileCount - ignoredFileCount);
	if (!ignoredPath || !untrackedPath) throw new Error("Fixture requires at least one ignored and one untracked file");

	const fixture: SnapshotBenchmarkFixture = {
		projectRoot,
		fileCount,
		fileBytes,
		ignoredFileCount,
		untrackedFileCount: fileCount - ignoredFileCount,
		dataBytes: fileCount * fileBytes,
		ignoredPath,
		untrackedPath,
	};
	assertGitClassification(fixture);
	return fixture;
}

export function createSnapshotBenchmarkExpectedSnapshot(fixture: SnapshotBenchmarkFixture): RepoSnapshot {
	const contentHash = createHash("sha256").update(Buffer.alloc(fixture.fileBytes, 0x61)).digest("hex");
	const dataEntry = {
		kind: "file" as const,
		sha256: contentHash,
		size: fixture.fileBytes,
		...(platform() !== "win32" ? { executable: false } : {}),
	};
	const files: RepoSnapshot["files"] = {
		".gitignore": {
			kind: "file",
			sha256: createHash("sha256").update(FIXTURE_GITIGNORE).digest("hex"),
			size: Buffer.byteLength(FIXTURE_GITIGNORE),
			...(platform() !== "win32" ? { executable: false } : {}),
		},
	};
	for (let index = 0; index < fixture.ignoredFileCount; index++) files[bucketPath("ignored", index)] = dataEntry;
	for (let index = 0; index < fixture.untrackedFileCount; index++) files[bucketPath("untracked", index)] = dataEntry;
	return {
		captured_at: new Date(0).toISOString(),
		project_cwd: resolve(fixture.projectRoot),
		scope_kind: "conservative",
		complete: true,
		files,
	};
}

function assertGitClassification(fixture: SnapshotBenchmarkFixture): void {
	execFileSync("git", ["check-ignore", "--quiet", "--no-index", fixture.ignoredPath], {
		cwd: fixture.projectRoot,
		stdio: "ignore",
	});
	const visibleUntracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", fixture.untrackedPath], {
		cwd: fixture.projectRoot,
		encoding: "utf8",
	}).trim();
	if (visibleUntracked !== fixture.untrackedPath) {
		throw new Error(`Expected ${fixture.untrackedPath} to be non-ignored and untracked; Git listed ${JSON.stringify(visibleUntracked)}`);
	}
}

interface TimedSnapshot {
	captureMs: number;
	comparisonMs: number;
	endToEndMs: number;
	fileReads: number;
	applicationHashHits: number;
	changedPaths: string[];
}

function assertCompleteSnapshot(snapshot: RepoSnapshot, fixture: SnapshotBenchmarkFixture): void {
	if (!snapshot.complete) throw new Error(`Snapshot incomplete: ${snapshot.reason ?? "no reason supplied"}`);
	const paths = Object.keys(snapshot.files);
	if (paths.length !== fixture.fileCount + 1) {
		throw new Error(`Captured ${paths.length} entries; expected ${fixture.fileCount} data files plus .gitignore`);
	}
	if (!snapshot.files[fixture.ignoredPath] || !snapshot.files[fixture.untrackedPath]) {
		throw new Error("Snapshot omitted the ignored or untracked fixture probe");
	}
	let bytes = 0;
	for (const entry of Object.values(snapshot.files)) {
		if (entry.kind !== "file" || entry.size === undefined) throw new Error("Fixture snapshot contains a non-regular or unmeasured entry");
		bytes += entry.size;
	}
	if (bytes <= 64 * 1024 * 1024) throw new Error(`Captured fixture is only ${bytes} bytes; expected more than 64 MiB`);
}

function timedCapture(
	fixture: SnapshotBenchmarkFixture,
	expected: RepoSnapshot,
	fileHashCache: Map<string, SnapshotFileCacheEntry>,
): TimedSnapshot {
	let fileReads = 0;
	const start = performance.now();
	const snapshot = captureSnapshot(fixture.projectRoot, undefined, {
		fileHashCache,
		onBeforeRead: (_relPath, _fullPath, kind) => {
			if (kind === "file") fileReads++;
		},
	});
	const captured = performance.now();
	assertCompleteSnapshot(snapshot, fixture);
	const expectedFileReads = Object.keys(expected.files).length;
	if (fileReads > expectedFileReads) throw new Error(`Capture read ${fileReads} files; fixture has only ${expectedFileReads}`);
	const applicationHashHits = expectedFileReads - fileReads;
	const changedPaths = diffSnapshots(expected.files, snapshot.files);
	const finished = performance.now();
	if (changedPaths.length !== 0) throw new Error(`Capture differs from fixture contents at ${changedPaths.length} paths: ${changedPaths.slice(0, 10).join(", ")}`);
	return {
		captureMs: captured - start,
		comparisonMs: finished - captured,
		endToEndMs: finished - start,
		fileReads,
		applicationHashHits,
		changedPaths,
	};
}

interface TimedOversizedPrecheck {
	captureMs: number;
	fileReads: number;
	reason: string;
}

export function timedOversizedPrecheck(fixture: SnapshotBenchmarkFixture): TimedOversizedPrecheck {
	let fileReads = 0;
	const maxBytes = fixture.dataBytes - 1;
	const start = performance.now();
	const snapshot = captureSnapshot(fixture.projectRoot, undefined, {
		maxBytes,
		onBeforeRead: (_relPath, _fullPath, kind) => {
			if (kind === "file") fileReads++;
		},
	});
	const captureMs = performance.now() - start;
	if (snapshot.complete) throw new Error(`Expected oversized pre-check to fail with maxBytes=${maxBytes}`);
	if (snapshot.reason !== `Snapshot exceeded ${maxBytes} bytes`) {
		throw new Error(`Unexpected pre-check failure reason: ${JSON.stringify(snapshot.reason)}`);
	}
	if (fileReads !== 0) throw new Error(`Expected 0 file reads on oversized pre-check; observed ${fileReads}`);
	return { captureMs, fileReads, reason: snapshot.reason };
}

function printHardware(projectRoot: string): void {
	const cpu = cpus()[0]?.model ?? "unknown CPU";
	const loadAverage = loadavg().map(value => value.toFixed(2)).join("/");
	process.stdout.write(`hardware: ${platform()} ${process.arch}, kernel ${release()}, ${cpus().length} logical CPUs, ${cpu}, RAM ${Math.round(totalmem() / (1024 ** 3))} GiB, load average (1/5/15 min): ${loadAverage}\n`);
	process.stdout.write(`runtime: Node ${process.version}; fixture filesystem directory ${projectRoot}\n`);
}

function printTiming(label: string, timing: TimedSnapshot): void {
	process.stdout.write(`${label}: capture=${timing.captureMs.toFixed(2)} ms, compare=${timing.comparisonMs.toFixed(2)} ms, end-to-end=${timing.endToEndMs.toFixed(2)} ms, file_reads=${timing.fileReads}, application_hash_hits=${timing.applicationHashHits}, changed_paths=${timing.changedPaths.length}\n`);
	if (timing.endToEndMs > SNAPSHOT_BENCHMARK_LATENCY_CEILING_MS) {
		throw new Error(`${label} exceeded the ${SNAPSHOT_BENCHMARK_LATENCY_CEILING_MS} ms latency ceiling`);
	}
}

async function delay(ms: number): Promise<void> {
	await new Promise<void>(resolveDelay => setTimeout(resolveDelay, ms));
}

async function runBenchmark(keepFixture: boolean): Promise<void> {
	const tempRoot = mkdtempSync(join(tmpdir(), "bootstrap-snapshot-benchmark-"));
	const projectRoot = join(tempRoot, "fixture");
	try {
		const fixture = createSnapshotBenchmarkFixture(projectRoot);
		if (fixture.fileCount !== SNAPSHOT_BENCHMARK_FILE_COUNT || fixture.dataBytes <= 64 * 1024 * 1024) {
			throw new Error("Default fixture must contain exactly 100,000 data files and exceed 64 MiB");
		}
		const expected = createSnapshotBenchmarkExpectedSnapshot(fixture);
		printHardware(projectRoot);
		process.stdout.write(`fixture: ${fixture.fileCount} data files (${fixture.ignoredFileCount} ignored, ${fixture.untrackedFileCount} untracked), ${fixture.dataBytes} bytes (${(fixture.dataBytes / (1024 ** 2)).toFixed(2)} MiB), plus .gitignore\n`);
		process.stdout.write(`measurement condition: baseline and ${SNAPSHOT_BENCHMARK_LATENCY_CEILING_MS} ms latency ceiling assume an otherwise idle host\n`);
		process.stdout.write("cache semantics: cold is the first capture with an empty application hash cache; warm repeats scan the same fixture with the production 250,000-entry LRU and prior filesystem reads. OS page cache is not forcibly dropped; per-file instrumentation reports actual reads and application hash hits.\n");
		await delay(2100); // The snapshot hash cache intentionally refuses metadata-only reuse for files younger than two seconds.

		const warmCache = new Map<string, SnapshotFileCacheEntry>();
		const cold = timedCapture(fixture, expected, warmCache);
		printTiming("within-limit cold capture + comparison", cold);
		for (let iteration = 1; iteration <= 3; iteration++) {
			const warm = timedCapture(fixture, expected, warmCache);
			printTiming(`within-limit warm filesystem repeat ${iteration} capture + comparison`, warm);
		}
		const oversized = timedOversizedPrecheck(fixture);
		process.stdout.write(`oversized stat-only pre-check (maxBytes=${fixture.dataBytes - 1}): capture=${oversized.captureMs.toFixed(2)} ms, file_reads=${oversized.fileReads}, reason=${JSON.stringify(oversized.reason)}\n`);
		process.stdout.write(`repeatability: PASS (all captures complete, ${Object.keys(expected.files).length} expected entries, >64 MiB verified, zero changed paths)\n`);
		process.stdout.write(`latency ceiling: ${SNAPSHOT_BENCHMARK_LATENCY_CEILING_MS} ms end-to-end per capture + comparison\n`);
	} finally {
		if (keepFixture) process.stdout.write(`fixture retained at ${projectRoot}\n`);
		else rmSync(tempRoot, { recursive: true, force: true });
	}
}

async function main(argv: string[]): Promise<number> {
	if (argv.some(arg => arg !== "--keep-fixture")) {
		process.stderr.write("usage: node bootstrap/snapshot-benchmark.ts [--keep-fixture]\n");
		return 2;
	}
	try {
		await runBenchmark(argv.includes("--keep-fixture"));
		return 0;
	} catch (error) {
		process.stderr.write(`snapshot benchmark failed: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	process.exitCode = await main(process.argv.slice(2));
}
