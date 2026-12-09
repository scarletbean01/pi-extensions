/** The suite runner: one command per suite, isolated state, honest reporting, and no leaked children. */
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_SUITES, classifyTestFile, runSuite, suiteFiles, SUITES } from "./run-tests.ts";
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
	pkg(join(piRoot, "node_modules", "@earendil-works", "pi-ai"), "@earendil-works/pi-ai", "1.8.0", "dist/index.d.ts");
	pkg(join(piRoot, "node_modules", "@earendil-works", "pi-tui"), "@earendil-works/pi-tui", "1.8.0", "dist/index.d.ts");
	pkg(join(piRoot, "node_modules", "typebox"), "typebox", "1.3.27", "build/index.d.mts");
	pkg(join(piRoot, "node_modules", "@types", "node"), "@types/node", "22.19.19", "index.d.ts");
	const compiler = join(root, "fake-tsc.cjs");
	const log = join(root, "compiler-log.json");
	writeFileSync(compiler, `#!${process.execPath}\nconst fs = require("node:fs");\nconst args = process.argv.slice(2);\nif (args[0] === "--version") { console.log("Version 6.0.3-test"); process.exit(0); }\nconst configPath = args[args.indexOf("--project") + 1];\nfs.writeFileSync(process.env.FAKE_TSC_LOG, JSON.stringify({ args, configPath, config: JSON.parse(fs.readFileSync(configPath, "utf8")) }));\nif (process.env.FAKE_TSC_DIAGNOSTIC) console.error("bootstrap.ts(1,1): error TS9999: fake compiler diagnostic");\nprocess.exit(Number(process.env.FAKE_TSC_EXIT || 0));\n`);
	chmodSync(compiler, 0o755);
	return { root, projectRoot, piRoot, compiler, log };
}

function typecheckEnv(fx: ReturnType<typeof typecheckFixture>): NodeJS.ProcessEnv {
	return {
		...process.env,
		[TYPECHECK_PI_ROOT_ENV]: fx.piRoot,
		[TYPECHECK_TSC_ENV]: fx.compiler,
		FAKE_TSC_LOG: fx.log,
	};
}

test("test files are split by name into deterministic, runtime and live suites", () => {
	assert.deepEqual(SUITES, ["deterministic", "runtime", "live", "typecheck"]);
	assert.deepEqual(ALL_SUITES, ["deterministic", "runtime"], "the dirty-baseline typecheck must stay out of all");
	assert.equal(classifyTestFile("lifecycle.test.ts"), "deterministic");
	assert.equal(classifyTestFile("run-tests.test.ts"), "deterministic");
	assert.equal(classifyTestFile("runtime-smoke.test.ts"), "runtime");
	assert.equal(classifyTestFile("runtime-isolation.test.ts"), "runtime");
	assert.equal(classifyTestFile("live-herdr.test.ts"), "live");
	assert.equal(classifyTestFile("session-store.ts"), undefined);
	assert.deepEqual(ALL_SUITES, ["deterministic", "runtime"], "all deliberately excludes live and typecheck");
	const real = new URL(".", import.meta.url).pathname;
	const all = SUITES.flatMap(suite => suiteFiles(real, suite));
	assert.equal(new Set(all).size, all.length, "no file belongs to two suites");
	assert.ok(suiteFiles(real, "deterministic").includes("lifecycle.test.ts"));
	assert.ok(suiteFiles(real, "runtime").includes("runtime-smoke.test.ts"));
	assert.deepEqual(suiteFiles(real, "live"), ["live-hc.test.ts", "live-herdr.test.ts"]);
	assert.deepEqual(suiteFiles(real, "typecheck"), [], "typecheck is a named gate, not a node:test file group");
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
		assert.match(result.summary, /Pi declarations: Pi 1\.8\.0, Pi AI 1\.8\.0, Pi TUI 1\.8\.0, TypeBox 1\.3\.27, Node declarations @types\/node 22\.19\.19/);
		assert.match(result.summary, /Node 22 declarations.*do not establish Node 26 type coverage/);
		const invocation = JSON.parse(readFileSync(fx.log, "utf8")) as { args: string[]; configPath: string; config: any };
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
		const aiTypes = [join(fx.piRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "index.d.ts")];
		const tuiTypes = [join(fx.piRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.d.ts")];
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-coding-agent"], piTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-coding-agent"], piTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-ai"], aiTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-ai"], aiTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@mariozechner/pi-tui"], tuiTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@earendil-works/pi-tui"], tuiTypes);
		assert.deepEqual(invocation.config.compilerOptions.paths["@sinclair/typebox"], [join(fx.piRoot, "node_modules", "typebox", "build", "index.d.mts")]);
		const rooted = invocation.config.files.map((file: string) => file.slice(fx.projectRoot.length + 1).replaceAll("\\", "/"));
		assert.deepEqual(rooted, ["bootstrap.ts", "bootstrap/services.ts", "coms.ts", "factory/viewer/cli.ts", "subagent-widget.ts", "subagent-widget/scheduling.ts"].sort());
		assert.equal(existsSync(invocation.configPath), false, "temporary TypeScript config must be removed");
	}
});
