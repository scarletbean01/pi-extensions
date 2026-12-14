/** The suite runner: one command per suite, isolated state, honest reporting, and no leaked children. */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ALL_SUITES, classifyTestFile, runSuite, runSuites, suiteFiles, SUITES } from "./run-tests.ts";
import { TYPECHECK_PI_ROOT_ENV, TYPECHECK_TSC_ENV, productionTypecheckRoots, runTypecheck } from "./test-support/typecheck-suite.ts";
import { gate, probeCommand } from "./test-harness.ts";

const spawnReady = await probeCommand(process.execPath, ["-e", "0"]);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function fixtureDir(t: { after: (fn: () => void) => void }, files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "run-tests-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
	return dir;
}
const passing = `import test from "node:test"; test("ok", () => {});`;
const quiet = { write: () => {} };

function typecheckFixture(t: { after: (fn: () => void) => void }): { root: string; projectRoot: string; piRoot: string; compiler: string; log: string } {
	const root = mkdtempSync(join(tmpdir(), "run-tests-typecheck-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectRoot = join(root, "extension-checkout");
	const piRoot = join(root, "installed-pi");
	mkdirSync(projectRoot, { recursive: true });
	mkdirSync(piRoot, { recursive: true });
	for (const file of ["bootstrap.ts", "coms.ts", "subagent-widget.ts", "bootstrap/services.ts", "factory/viewer/cli.ts", "subagent-widget/scheduling.ts"]) {
		const path = join(projectRoot, file);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "export {};\n");
	}
	for (const file of ["bootstrap/skip.test.ts", "bootstrap/test-support/skip.ts", "bootstrap/run-tests.ts", "bootstrap/test-harness.ts", "factory/skip.test.ts", "subagent-widget/subagent-widget.test-helpers.ts"]) {
		const path = join(projectRoot, file);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "export {};\n");
	}
	const pkg = (directory: string, name: string, version: string, types: string) => {
		mkdirSync(join(directory, types, ".."), { recursive: true });
		writeFileSync(join(directory, "package.json"), JSON.stringify({ name, version, types }));
		writeFileSync(join(directory, types), "export {};\n");
	};
	pkg(piRoot, "@earendil-works/pi-coding-agent", "1.8.0", "dist/index.d.ts");
	pkg(join(piRoot, "node_modules", "@earendil-works", "pi-agent-core"), "@earendil-works/pi-agent-core", "1.8.0", "dist/index.d.ts");
	const aiRoot = join(piRoot, "node_modules", "@earendil-works", "pi-ai");
	pkg(aiRoot, "@earendil-works/pi-ai", "1.8.0", "dist/index.d.ts");
	for (const subpath of ["compat", "models", "oauth", "providers/all"]) {
		const file = join(aiRoot, "dist", `${subpath}.d.ts`);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, "export {};\n");
	}
	pkg(join(piRoot, "node_modules", "@earendil-works", "pi-tui"), "@earendil-works/pi-tui", "1.8.0", "dist/index.d.ts");
	const typeboxRoot = join(piRoot, "node_modules", "typebox");
	pkg(typeboxRoot, "typebox", "1.3.27", "build/index.d.mts");
	for (const subpath of ["compile", "value"]) {
		const file = join(typeboxRoot, "build", subpath, "index.d.mts");
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, "export {};\n");
	}
	pkg(join(piRoot, "node_modules", "@types", "node"), "@types/node", "22.19.19", "index.d.ts");
	const compiler = join(root, "fake-tsc.cjs");
	const log = join(root, "compiler-log.json");
	writeFileSync(compiler, `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nif (args[0] === "--version") { console.log("Version 6.0.3-test"); process.exit(0); }\nconst configPath = args[args.indexOf("--project") + 1];\nconst config = JSON.parse(fs.readFileSync(configPath, "utf8"));\nconst aiViewPath = config.compilerOptions.paths["@earendil-works/pi-ai"][0];\nfs.writeFileSync(process.env.FAKE_TSC_LOG, JSON.stringify({ args, configPath, config, aiViewPath, aiView: fs.readFileSync(aiViewPath, "utf8") }));\nif (process.env.FAKE_TSC_DIAGNOSTIC) console.error("bootstrap.ts(1,1): error TS9999: fake compiler diagnostic");\nprocess.exit(Number(process.env.FAKE_TSC_EXIT || 0));\n`);
	chmodSync(compiler, 0o755);
	return { root, projectRoot, piRoot, compiler, log };
}

function typecheckEnv(fx: ReturnType<typeof typecheckFixture>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		[TYPECHECK_PI_ROOT_ENV]: fx.piRoot,
		[TYPECHECK_TSC_ENV]: fx.compiler,
		FAKE_TSC_LOG: fx.log,
	};
	delete env.PI_BOOTSTRAP_TEST_STRICT;
	return env;
}
function pathDiscoveryEnv(fx: ReturnType<typeof typecheckFixture>, includePi = true): NodeJS.ProcessEnv {
	const bin = join(fx.root, "path-bin");
	mkdirSync(bin, { recursive: true });
	const tsc = join(bin, "tsc");
	writeFileSync(tsc, readFileSync(fx.compiler));
	chmodSync(tsc, 0o755);
	const paths = [bin];
	if (includePi) {
		const piBin = join(fx.piRoot, "bin");
		mkdirSync(piBin, { recursive: true });
		const pi = join(piBin, "pi");
		writeFileSync(pi, `#!${process.execPath}\nprocess.exit(0);\n`);
		chmodSync(pi, 0o755);
		paths.push(piBin);
	}
	const env = typecheckEnv(fx);
	delete env[TYPECHECK_TSC_ENV];
	delete env[TYPECHECK_PI_ROOT_ENV];
	env.PATH = paths.join(delimiter);
	return env;
}

test("test files are split by name into deterministic, runtime and live suites", () => {
	assert.deepEqual(SUITES, ["deterministic", "runtime", "live", "typecheck"]);
	assert.equal(classifyTestFile("lifecycle.test.ts"), "deterministic");
	assert.equal(classifyTestFile("run-tests.test.ts"), "deterministic");
	assert.equal(classifyTestFile("runtime-smoke.test.ts"), "runtime");
	assert.equal(classifyTestFile("runtime-isolation.test.ts"), "runtime");
	assert.equal(classifyTestFile("live-herdr.test.ts"), "live");
	assert.equal(classifyTestFile("session-store.ts"), undefined);
	assert.deepEqual(ALL_SUITES, ["deterministic", "typecheck", "runtime"], "all includes typecheck but deliberately excludes live");
	const real = new URL(".", import.meta.url).pathname;
	const all = SUITES.flatMap(suite => suiteFiles(real, suite));
	assert.equal(new Set(all).size, all.length, "no file belongs to two suites");
	assert.ok(suiteFiles(real, "deterministic").includes("lifecycle.test.ts"));
	assert.ok(suiteFiles(real, "runtime").includes("runtime-smoke.test.ts"));
	assert.deepEqual(suiteFiles(real, "live"), ["live-hc.test.ts", "live-herdr.test.ts"]);
	assert.deepEqual(suiteFiles(real, "typecheck"), [], "typecheck is a named gate, not a node:test file group");
});

test("all runs typecheck between deterministic and runtime and preserves missing-capability behavior", { timeout: 120_000 }, async t => {
	if (!gate(t, spawnReady)) return;
	const fx = typecheckFixture(t);
	const dir = join(fx.projectRoot, "bootstrap");
	writeFileSync(join(dir, "all-deterministic.test.ts"), passing);
	writeFileSync(join(dir, "runtime-all-probe.test.ts"), passing);
	const missingCompiler = { ...typecheckEnv(fx), [TYPECHECK_TSC_ENV]: join(fx.root, "missing-tsc") };
	const missingPiRoot = join(fx.root, "missing-pi");
	mkdirSync(missingPiRoot);
	const missingDeclarations = { ...typecheckEnv(fx), [TYPECHECK_PI_ROOT_ENV]: missingPiRoot };

	for (const [capability, env, reason] of [
		["compiler", missingCompiler, /UNVERIFIED.*does not name an executable compiler/i],
		["Pi declarations", missingDeclarations, /UNVERIFIED.*Pi coding-agent declarations not found/i],
	] as const) {
		for (const strict of [false, true]) {
			const started: string[] = [];
			const results = await runSuites(ALL_SUITES, { dir, env, strict, timeoutMs: 30_000, out: quiet }, suite => started.push(suite));
			assert.deepEqual(started, ["deterministic", "typecheck", "runtime"], `${capability}, strict=${strict}`);
			assert.equal(results[0].ran, true, "deterministic runs first");
			assert.equal(results[1].ran, false, "missing typecheck prerequisite is reported, not attempted");
			assert.match(results[1].summary, reason);
			assert.equal(results[1].exitCode, strict ? 1 : 0, `typecheck ${capability}, strict=${strict}`);
			assert.equal(results[2].ran, true, "runtime still runs after the typecheck result");
			assert.deepEqual(results[2].files, ["runtime-all-probe.test.ts"]);
			assert.equal(results[2].exitCode, 0, results[2].output);
		}
	}
	assert.equal(existsSync(fx.log), false, "missing compiler or declarations must not invoke tsc");
});

test("a suite runs on isolated Pi state and passes through its exit status", { timeout: 60_000 }, async t => {
	if (!gate(t, spawnReady)) return;
	const dir = fixtureDir(t, {
		"a.test.ts": `import test from "node:test"; import assert from "node:assert/strict"; import { homedir } from "node:os";
			test("env is isolated", () => { assert.match(process.env.PI_CODING_AGENT_DIR, /bootstrap-host-/); assert.match(homedir(), /bootstrap-host-/); assert.equal(process.env.OPENAI_API_KEY, undefined); });`,
		"runtime-b.test.ts": `import test from "node:test"; test("must not run in deterministic", () => { throw new Error("wrong suite"); });`,
	});
	const result = await runSuite({ suite: "deterministic", dir, env: { ...process.env, OPENAI_API_KEY: "leak-me" }, timeoutMs: 30_000, out: quiet });
	assert.equal(result.exitCode, 0, result.output);
	assert.deepEqual(result.files, ["a.test.ts"]);
	assert.deepEqual(result.leaks, []);
	assert.equal(result.timedOut, false);
	assert.equal(existsSync(result.isolatedRoot), false, "temporary state is removed afterwards");
	const failing = fixtureDir(t, { "f.test.ts": `import test from "node:test"; test("bad", () => { throw new Error("nope"); });` });
	assert.notEqual((await runSuite({ suite: "deterministic", dir: failing, timeoutMs: 30_000, out: quiet })).exitCode, 0);
});

test("skipped tests are reported as unverified and fail strict runs", { timeout: 60_000 }, async t => {
	if (!gate(t, spawnReady)) return;
	const dir = fixtureDir(t, { "s.test.ts": `import test from "node:test"; test("needs pi", { skip: "UNVERIFIED: pi not found" }, () => {}); test("real", () => {});` });
	const laxEnv = { ...process.env };
	delete laxEnv.PI_BOOTSTRAP_TEST_STRICT;
	const lax = await runSuite({ suite: "deterministic", dir, env: laxEnv, timeoutMs: 30_000, out: quiet });
	assert.equal(lax.exitCode, 0);
	assert.equal(lax.skipped, 1);
	assert.match(lax.summary, /UNVERIFIED.*1 .*skipped/is);
	const strict = await runSuite({ suite: "deterministic", dir, timeoutMs: 30_000, strict: true, out: quiet });
	assert.notEqual(strict.exitCode, 0);
	assert.match(strict.summary, /strict/i);
});

test("writes outside the isolated state, into the user's HOME, fail the suite", { timeout: 60_000 }, async t => {
	if (!gate(t, spawnReady)) return;
	const dir = fixtureDir(t, { "leak.test.ts": `import test from "node:test"; import { mkdirSync, writeFileSync } from "node:fs"; import { homedir } from "node:os"; import { join } from "node:path";
		test("writes to home", () => { mkdirSync(join(homedir(), ".pi", "agent"), { recursive: true }); writeFileSync(join(homedir(), ".pi", "agent", "trust.json"), "{}"); });` });
	const result = await runSuite({ suite: "deterministic", dir, timeoutMs: 30_000, out: quiet });
	assert.notEqual(result.exitCode, 0);
	assert.deepEqual(result.leaks, [join(".pi", "agent", "trust.json")]);
	assert.match(result.summary, /leak.*trust\.json/is);
});

test("a suite that exceeds its timeout is killed with every descendant", { timeout: 60_000 }, async t => {
	if (!gate(t, spawnReady)) return;
	const pidFile = join(tmpdir(), `run-tests-pid-${process.pid}`);
	t.after(() => rmSync(pidFile, { force: true }));
	const dir = fixtureDir(t, { "hang.test.ts": `import test from "node:test"; import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
		test("hangs", async () => { const c = spawn("sleep", ["120"], { stdio: "ignore" }); writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); await new Promise(() => setInterval(() => {}, 1000)); });` });
	const started = Date.now();
	const result = await runSuite({ suite: "deterministic", dir, timeoutMs: 3000, graceMs: 200, out: quiet });
	assert.equal(result.timedOut, true);
	assert.notEqual(result.exitCode, 0);
	assert.match(result.summary, /timed out/i);
	assert.ok(Date.now() - started < 20_000);
	const pid = Number(readFileSync(pidFile, "utf8"));
	for (let i = 0; i < 100 && alive(pid); i++) await new Promise(r => setTimeout(r, 50));
	assert.equal(alive(pid), false, "grandchild sleep must be gone");
});

test("the live Herdr suite never runs without an explicit opt-in and says why", { timeout: 60_000 }, async t => {
	if (!gate(t, spawnReady)) return;
	const dir = fixtureDir(t, { "live-x.test.ts": `import test from "node:test"; test("touches herdr", () => { throw new Error("must not run"); });` });
	const env = { ...process.env }; delete env.PI_BOOTSTRAP_LIVE_HERDR; delete env.PI_BOOTSTRAP_TEST_STRICT;
	const result = await runSuite({ suite: "live", dir, env, timeoutMs: 30_000, out: quiet });
	assert.equal(result.ran, false);
	assert.equal(result.exitCode, 0);
	assert.match(result.summary, /UNVERIFIED.*PI_BOOTSTRAP_LIVE_HERDR=1/s);
	const strict = await runSuite({ suite: "live", dir, env, timeoutMs: 30_000, strict: true, out: quiet });
	assert.notEqual(strict.exitCode, 0);
});

test("typecheck reports a missing compiler as UNVERIFIED by default and fails under --strict", { timeout: 60_000 }, async t => {
	const fx = typecheckFixture(t);
	const env = { ...typecheckEnv(fx), [TYPECHECK_TSC_ENV]: join(fx.root, "missing-tsc") };
	const lax = await runTypecheck({ projectRoot: fx.projectRoot, env, out: quiet });
	assert.equal(lax.ran, false);
	assert.equal(lax.exitCode, 0);
	assert.match(lax.summary, /UNVERIFIED.*does not name an executable compiler/i);
	const strict = await runTypecheck({ projectRoot: fx.projectRoot, env, strict: true, out: quiet });
	assert.equal(strict.ran, false);
	assert.equal(strict.exitCode, 1);
	assert.match(strict.summary, /UNVERIFIED/);
	assert.equal(existsSync(fx.log), false, "missing compiler must not invoke the compiler");

	const noPath = typecheckFixture(t);
	const noPathEnv = typecheckEnv(noPath);
	delete noPathEnv[TYPECHECK_TSC_ENV];
	noPathEnv.PATH = join(noPath.root, "empty-path");
	mkdirSync(noPathEnv.PATH, { recursive: true });
	const missingOnPath = await runTypecheck({ projectRoot: noPath.projectRoot, env: noPathEnv, out: quiet });
	assert.equal(missingOnPath.exitCode, 0);
	assert.match(missingOnPath.summary, /UNVERIFIED.*tsc.*not found on PATH/i);
	assert.equal(existsSync(noPath.log), false);
});

test("typecheck reports missing Pi declarations and invalid declaration paths before invoking tsc", { timeout: 60_000 }, async t => {
	const missing = typecheckFixture(t);
	rmSync(join(missing.piRoot, "node_modules", "@earendil-works", "pi-ai"), { recursive: true, force: true });
	const missingEnv = typecheckEnv(missing);
	const lax = await runTypecheck({ projectRoot: missing.projectRoot, env: missingEnv, out: quiet });
	assert.equal(lax.ran, false);
	assert.equal(lax.exitCode, 0);
	assert.match(lax.summary, /UNVERIFIED.*Pi AI declarations not found/i);
	const strict = await runTypecheck({ projectRoot: missing.projectRoot, env: missingEnv, strict: true, out: quiet });
	assert.equal(strict.exitCode, 1);
	assert.equal(existsSync(missing.log), false, "missing declarations must be found before compiler invocation");

	const badPath = typecheckFixture(t);
	writeFileSync(join(badPath.piRoot, "node_modules", "@earendil-works", "pi-tui", "package.json"), JSON.stringify({
		name: "@earendil-works/pi-tui", version: "1.8.0", types: "../../outside.d.ts",
	}));
	const bad = await runTypecheck({ projectRoot: badPath.projectRoot, env: typecheckEnv(badPath), out: quiet });
	assert.equal(bad.ran, false);
	assert.equal(bad.exitCode, 0);
	assert.match(bad.summary, /UNVERIFIED.*Pi TUI declarations not found/i);
	assert.doesNotMatch(bad.summary, /error TS\d+/i, "invalid declaration paths produce one clear message, not compiler noise");
	assert.equal(existsSync(badPath.log), false, "invalid declarations must not invoke the compiler");

	const badRoot = typecheckFixture(t);
	const badRootEnv = typecheckEnv(badRoot);
	badRootEnv[TYPECHECK_PI_ROOT_ENV] = join(badRoot.root, "not-a-directory");
	const invalidRoot = await runTypecheck({ projectRoot: badRoot.projectRoot, env: badRootEnv, out: quiet });
	assert.equal(invalidRoot.exitCode, 0);
	assert.match(invalidRoot.summary, /UNVERIFIED.*PI_BOOTSTRAP_TYPECHECK_PI_ROOT.*existing Pi package root/i);
	assert.equal(existsSync(badRoot.log), false, "invalid override path must be rejected before invoking the compiler");
});

test("runSuite wires the extension root and discovers fake tsc and Pi packages from PATH", { timeout: 60_000 }, async t => {
	const fx = typecheckFixture(t);
	const env = pathDiscoveryEnv(fx);
	const result = await runSuite({ suite: "typecheck", dir: join(fx.projectRoot, "bootstrap"), env, timeoutMs: 10_000, out: quiet });
	assert.equal(result.exitCode, 0, result.summary);
	assert.equal(result.ran, true);
	assert.equal(result.piRoot, fx.piRoot);
	assert.equal(result.compilerPath, join(fx.root, "path-bin", "tsc"));
	const invocation = JSON.parse(readFileSync(fx.log, "utf8")) as { config: any };
	assert.ok(invocation.config.files.includes(join(fx.projectRoot, "bootstrap.ts")), "runSuite derives projectRoot from dir/..");
});

test("runSuite passes strict and honors PI_BOOTSTRAP_TEST_STRICT for unverified typecheck", { timeout: 60_000 }, async t => {
	const fx = typecheckFixture(t);
	const dir = join(fx.projectRoot, "bootstrap");
	const env = pathDiscoveryEnv(fx, false);
	const lax = await runSuite({ suite: "typecheck", dir, env, out: quiet });
	assert.equal(lax.exitCode, 0);
	assert.equal(lax.ran, false);
	assert.match(lax.summary, /UNVERIFIED.*packaged Pi root from the pi executable/i);
	const strict = await runSuite({ suite: "typecheck", dir, env, strict: true, out: quiet });
	assert.equal(strict.exitCode, 1);
	const strictEnv = { ...env, PI_BOOTSTRAP_TEST_STRICT: "1" };
	const envFallback = await runSuite({ suite: "typecheck", dir, env: strictEnv, out: quiet });
	assert.equal(envFallback.exitCode, 1);
	assert.match(envFallback.summary, /FAILED: --strict requires/);
	assert.equal(existsSync(fx.log), false, "no compiler invocation when Pi declarations cannot be discovered");
});

test("typecheck requires TypeBox and packaged Node 22 declarations", { timeout: 60_000 }, async t => {
	const missingTypebox = typecheckFixture(t);
	rmSync(join(missingTypebox.piRoot, "node_modules", "typebox"), { recursive: true, force: true });
	const noTypebox = await runTypecheck({ projectRoot: missingTypebox.projectRoot, env: typecheckEnv(missingTypebox), out: quiet });
	assert.equal(noTypebox.exitCode, 0);
	assert.match(noTypebox.summary, /UNVERIFIED.*Pi-packaged TypeBox declarations not found/);
	assert.equal(existsSync(missingTypebox.log), false);

	const missingNode = typecheckFixture(t);
	rmSync(join(missingNode.piRoot, "node_modules", "@types", "node"), { recursive: true, force: true });
	const noNode = await runTypecheck({ projectRoot: missingNode.projectRoot, env: typecheckEnv(missingNode), out: quiet });
	assert.equal(noNode.exitCode, 0);
	assert.match(noNode.summary, /UNVERIFIED.*Node 22 declarations \(@types\/node\) not found/);
	assert.equal(existsSync(missingNode.log), false);

	const wrongNode = typecheckFixture(t);
	writeFileSync(join(wrongNode.piRoot, "node_modules", "@types", "node", "package.json"), JSON.stringify({ name: "@types/node", version: "24.12.4", types: "index.d.ts" }));
	const wrongMajor = await runTypecheck({ projectRoot: wrongNode.projectRoot, env: typecheckEnv(wrongNode), out: quiet });
	assert.equal(wrongMajor.exitCode, 0);
	assert.match(wrongMajor.summary, /UNVERIFIED.*found @types\/node 24\.12\.4.*requires the packaged Node 22 declarations/);
	assert.equal(existsSync(wrongNode.log), false);
});

test("typecheck rejects missing main declarations and unsupported Pi versions clearly", { timeout: 60_000 }, async t => {
	const missingMain = typecheckFixture(t);
	writeFileSync(join(missingMain.piRoot, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0" }));
	const fallbackMain = join(missingMain.piRoot, "node_modules", "@earendil-works", "pi-coding-agent");
	mkdirSync(join(fallbackMain, "dist"), { recursive: true });
	writeFileSync(join(fallbackMain, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.8.0", types: "dist/index.d.ts" }));
	writeFileSync(join(fallbackMain, "dist", "index.d.ts"), "export {};\n");
	const noMain = await runTypecheck({ projectRoot: missingMain.projectRoot, env: typecheckEnv(missingMain), out: quiet });
	assert.equal(noMain.exitCode, 0);
	assert.equal(noMain.summary.split("\n").length, 1);
	assert.match(noMain.summary, /Pi package at .* has no valid TypeScript declarations; set PI_BOOTSTRAP_TYPECHECK_PI_ROOT/);
	assert.doesNotMatch(noMain.summary, /Pi AI declarations not found|Pi TUI declarations not found/);
	assert.equal(existsSync(missingMain.log), false);

	const unsupported = typecheckFixture(t);
	for (const packageName of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui"]) {
		const packageDir = packageName === "@earendil-works/pi-coding-agent"
			? unsupported.piRoot
			: join(unsupported.piRoot, "node_modules", "@earendil-works", packageName.split("/")[1]);
		const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
		packageJson.version = "0.80.2";
		writeFileSync(join(packageDir, "package.json"), JSON.stringify(packageJson));
	}
	const unsupportedVersion = await runTypecheck({ projectRoot: unsupported.projectRoot, env: typecheckEnv(unsupported), out: quiet });
	assert.equal(unsupportedVersion.exitCode, 0);
	assert.match(unsupportedVersion.summary, /UNVERIFIED.*Pi version 0\.80\.2 is outside the supported range 1\.5\.x–1\.8\.0, 1\.10\.0/);
	assert.equal(existsSync(unsupported.log), false);

	const mismatched = typecheckFixture(t);
	const aiPackage = join(mismatched.piRoot, "node_modules", "@earendil-works", "pi-ai", "package.json");
	const aiMetadata = JSON.parse(readFileSync(aiPackage, "utf8"));
	aiMetadata.version = "1.7.0";
	writeFileSync(aiPackage, JSON.stringify(aiMetadata));
	const mismatch = await runTypecheck({ projectRoot: mismatched.projectRoot, env: typecheckEnv(mismatched), out: quiet });
	assert.equal(mismatch.exitCode, 0);
	assert.match(mismatch.summary, /UNVERIFIED.*Pi package versions do not match: Pi 1\.8\.0, Pi AI 1\.7\.0, Pi TUI 1\.8\.0/);
	assert.equal(existsSync(mismatched.log), false);
});

test("typecheck runs strict no-emit production roots outside the checkout and diagnostics fail in both modes", { timeout: 60_000 }, async t => {
	for (const strict of [false, true]) {
		const fx = typecheckFixture(t);
		const env = { ...typecheckEnv(fx), FAKE_TSC_DIAGNOSTIC: "1", FAKE_TSC_EXIT: "2" };
		const result = await runTypecheck({ projectRoot: fx.projectRoot, env, strict, timeoutMs: 10_000, out: quiet });
		assert.equal(result.ran, true);
		assert.equal(result.exitCode, 2, `strict=${strict}`);
		assert.match(result.output, /fake compiler diagnostic/);
		assert.match(result.summary, /TypeScript compiler: 6\.0\.3-test/);
		assert.match(result.summary, /Pi declarations: Pi 1\.8\.0, Pi agent-core 1\.8\.0, Pi AI 1\.8\.0, Pi TUI 1\.8\.0, TypeBox 1\.3\.27, Node declarations @types\/node 22\.19\.19/);
		assert.match(result.summary, /Node 22 declarations.*do not establish Node 26 type coverage/);
		const invocation = JSON.parse(readFileSync(fx.log, "utf8")) as { args: string[]; configPath: string; config: any; aiViewPath: string; aiView: string };
		assert.deepEqual(invocation.args.slice(0, 1), ["--project"]);
		assert.equal(invocation.configPath.startsWith(fx.projectRoot), false, "generated config must be outside the extension checkout");
		assert.equal(existsSync(join(fx.projectRoot, "package.json")), false);
		assert.equal(existsSync(join(fx.projectRoot, "node_modules")), false);
		assert.equal(invocation.config.compilerOptions.target, "ES2024");
		assert.equal(invocation.config.compilerOptions.moduleResolution, "Bundler");
		assert.equal(invocation.config.compilerOptions.module, "ESNext");
		assert.equal(invocation.config.compilerOptions.strict, true);
		assert.equal(invocation.config.compilerOptions.noEmit, true);
		assert.equal(invocation.config.compilerOptions.skipLibCheck, true);
		const piTypes = [join(fx.piRoot, "dist", "index.d.ts")];
		const coreTypes = [join(fx.piRoot, "node_modules", "@earendil-works", "pi-agent-core", "dist", "index.d.ts")];
		const aiRoot = join(fx.piRoot, "node_modules", "@earendil-works", "pi-ai", "dist");
		const tuiTypes = [join(fx.piRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.d.ts")];
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-agent-core"], coreTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-agent-core"], coreTypes);
		const aiViewPath = invocation.aiViewPath as string;
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-ai"], [aiViewPath]);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-ai"], [aiViewPath]);
		assert.match(invocation.aiView, /export \* from/);
		assert.match(invocation.aiView, /export \{ Type, Static, TSchema \} from/);
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-coding-agent"], piTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-coding-agent"], piTypes);
		for (const scope of ["@mariozechner/pi-ai", "@earendil-works/pi-ai"]) {
			for (const subpath of ["compat", "models", "oauth", "providers/all"]) {
				assert.deepEqual(invocation.config.compilerOptions.paths[`${scope}/${subpath}`], [join(aiRoot, `${subpath}.d.ts`)]);
			}
		}
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-tui"], tuiTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-tui"], tuiTypes);
		const typeboxRoot = join(fx.piRoot, "node_modules", "typebox", "build");
		assert.deepEqual(invocation.config.compilerOptions.paths["typebox"], [join(typeboxRoot, "index.d.mts")]);
		assert.deepEqual(invocation.config.compilerOptions.paths["@sinclair/typebox"], [join(typeboxRoot, "index.d.mts")]);
		for (const name of ["typebox", "@sinclair/typebox"]) {
			for (const subpath of ["compile", "value"]) {
				assert.deepEqual(invocation.config.compilerOptions.paths[`${name}/${subpath}`], [join(typeboxRoot, subpath, "index.d.mts")]);
			}
		}
		const rooted = invocation.config.files.map((file: string) => file.slice(fx.projectRoot.length + 1).replaceAll("\\", "/"));
		assert.deepEqual(rooted, ["bootstrap.ts", "bootstrap/services.ts", "coms.ts", "factory/viewer/cli.ts", "subagent-widget.ts", "subagent-widget/scheduling.ts"].sort());
		assert.equal(existsSync(invocation.configPath), false, "temporary TypeScript config must be removed");
		assert.equal(existsSync(aiViewPath), false, "temporary Pi AI extension view must be removed");
	}
});

test("compiler startup errors return a FAILED diagnostic instead of crashing", { timeout: 60_000 }, async t => {
	const probeFailure = typecheckFixture(t);
	const noShebang = join(probeFailure.root, "not-a-compiler");
	writeFileSync(noShebang, "this is not an executable script\n");
	chmodSync(noShebang, 0o755);
	const probeEnv = { ...typecheckEnv(probeFailure), [TYPECHECK_TSC_ENV]: noShebang };
	const versionProbe = await runTypecheck({ projectRoot: probeFailure.projectRoot, env: probeEnv, out: quiet });
	assert.equal(versionProbe.exitCode, 1);
	assert.equal(versionProbe.ran, true);
	assert.match(versionProbe.summary, /FAILED: could not start compiler version probe:.*(?:ENOEXEC|exec format)/i);
	assert.doesNotMatch(versionProbe.summary, /at .*\.ts:\d+/);

	const projectFailure = typecheckFixture(t);
	const selfRemoving = join(projectFailure.root, "self-removing-tsc.cjs");
	writeFileSync(selfRemoving, `#!${process.execPath}\nconst fs = require("node:fs");\nif (process.argv[2] === "--version") { console.log("Version 6.0.3-test"); fs.unlinkSync(__filename); }\n`);
	chmodSync(selfRemoving, 0o755);
	const projectEnv = { ...typecheckEnv(projectFailure), [TYPECHECK_TSC_ENV]: selfRemoving };
	const projectStart = await runTypecheck({ projectRoot: projectFailure.projectRoot, env: projectEnv, out: quiet });
	assert.equal(projectStart.exitCode, 1);
	assert.equal(projectStart.ran, true);
	assert.match(projectStart.summary, /FAILED: could not start compiler:.*ENOENT/);
	assert.doesNotMatch(projectStart.summary, /at .*\.ts:\d+/);
});
