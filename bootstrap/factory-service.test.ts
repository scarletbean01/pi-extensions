import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";

const executable = fileURLToPath(new URL("../pi-factory", import.meta.url));

function fixture(t: test.TestContext, tools = ["pi", "hc"], customConfig = false) {
	const home = mkdtempSync(join(tmpdir(), "factory service % "));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const bin = join(home, "tools");
	const config = join(home, customConfig ? "custom config %" : ".config");
	const serviceDir = join(config, "systemd", "user");
	const configuredEnv = join(config, "pi-factory", "daemon.env");
	const unit = join(serviceDir, "pi-factory.service");
	const link = join(home, ".local", "bin", "pi-factory");
	const state = join(home, "state", "factory.sqlite");
	const piLog = join(home, "pi.log");
	mkdirSync(bin);
	for (const [name, target] of [["node", process.execPath], ["readlink", "/usr/bin/readlink"]]) {
		symlinkSync(target, join(bin, name));
	}
	for (const tool of ["pi", "hc", "systemctl", "loginctl"]) {
		if (!tools.includes(tool) && tool !== "systemctl" && tool !== "loginctl") continue;
		const body = tool === "pi"
			? 'printf "%s|%s\\n" "${PI_BOOTSTRAP_HOST-unset}" "${HERDR_PANE_ID-unset}" > "$PI_TEST_LOG"\nread -r line\n'
			: 'printf "%s\\n" "$0" >> "$HOME/unexpected-command"\nexit 99\n';
		writeFileSync(join(bin, tool), `#!/bin/sh\n${body}`, { mode: 0o755 });
	}
	const env: NodeJS.ProcessEnv = {
		HOME: home, PATH: bin, FACTORY_STATE_PATH: state, PI_TEST_LOG: piLog,
		OPENAI_API_KEY: "not-for-the-unit", HERDR_ENV: "1", HERDR_PANE_ID: "test-pane",
		...(customConfig ? { XDG_CONFIG_HOME: config } : {}),
	};
	t.after(() => assert.equal(existsSync(join(home, "unexpected-command")), false, "no system manager or hc commands should run"));
	return {
		home, config, env, bin, unit, link, state, configuredEnv, piLog,
		run: (...args: string[]) => spawnSync(executable, args, { env, cwd: home, encoding: "utf8", timeout: 5000 }),
	};
}

test("install stages an absolute hc service and is repeatable; uninstall leaves configuration and factory records", t => {
	const f = fixture(t, undefined, true);
	const first = f.run("install", "--yes");
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /systemctl --user enable --now pi-factory\.service/);
	assert.match(first.stdout, /loginctl enable-linger/);
	assert.match(first.stdout, /shell-only/i);
	assert.equal(readlinkSync(f.link), executable);
	assert.equal(statSync(f.configuredEnv).mode & 0o777, 0o600);
	const unit = readFileSync(f.unit, "utf8");
	assert.ok(unit.includes(`ExecStart=":${executable}" serve --service\n`), unit);
	assert.ok(unit.includes(`EnvironmentFile=-${f.configuredEnv.replaceAll("%", "%%")}\n`), unit);
	assert.ok(unit.includes(`Environment="PATH=${f.bin.replaceAll("%", "%%")}`), unit);
	assert.doesNotMatch(unit, /not-for-the-unit|HERDR_PANE_ID|FACTORY_STATE_PATH/);
	assert.doesNotMatch(readFileSync(f.configuredEnv, "utf8"), /not-for-the-unit/);
	const linked = spawnSync(f.link, ["--help"], { env: f.env, cwd: f.home, encoding: "utf8" });
	assert.equal(linked.status, 0, linked.stderr);
	assert.match(linked.stdout, /pi-factory install/);

	writeFileSync(f.configuredEnv, "OPENAI_API_KEY=operator-owned\n");
	const second = f.run("install", "--yes");
	assert.equal(second.status, 0, second.stderr);
	assert.equal(readFileSync(f.unit, "utf8"), unit);
	assert.equal(readFileSync(f.configuredEnv, "utf8"), "OPENAI_API_KEY=operator-owned\n");
	mkdirSync(dirname(f.state));
	writeFileSync(f.state, "retained factory state");
	for (let i = 0; i < 2; i++) {
		const removed = f.run("uninstall", "--yes");
		assert.equal(removed.status, 0, removed.stderr);
		assert.equal(existsSync(f.link), false);
		assert.equal(existsSync(f.unit), false);
		assert.equal(readFileSync(f.configuredEnv, "utf8"), "OPENAI_API_KEY=operator-owned\n");
		assert.equal(readFileSync(f.state, "utf8"), "retained factory state");
	}
	assert.equal(f.run("install", "--yes").status, 0);
});

test("install reports every missing prerequisite before writing anything", t => {
	for (const [present, absent] of [[[], ["pi", "hc"]], [["pi"], ["hc"]], [["hc"], ["pi"]]]) {
		const f = fixture(t, present);
		const result = f.run("install", "--yes");
		assert.equal(result.status, 1, result.stderr);
		for (const tool of absent) assert.match(result.stderr, new RegExp(`\\b${tool}\\b`));
		assert.equal(existsSync(f.config), false);
		assert.equal(existsSync(dirname(f.link)), false);
	}
});

test("install and uninstall require confirmation and refuse Bootstrap workers", t => {
	const f = fixture(t);
	for (const command of ["install", "uninstall"]) {
		assert.match(f.run(command, "--help").stdout, /--yes/);
		assert.equal(f.run(command, "--unexpected").status, 2);
		const needsYes = f.run(command);
		assert.equal(needsYes.status, 2);
		assert.match(needsYes.stderr, /--yes/);
		f.env.PI_BOOTSTRAP_WORKER = "1";
		const worker = f.run(command, "--yes");
		assert.equal(worker.status, 1);
		assert.match(worker.stderr, /Bootstrap worker/);
		delete f.env.PI_BOOTSTRAP_WORKER;
	}
	assert.equal(existsSync(f.config), false);
});

test("install and uninstall do not claim foreign units, files or symlinks, even matching links", t => {
	for (const kind of ["file", "dangling link", "matching link", "unit"]) {
		const f = fixture(t);
		const occupied = kind === "unit" ? f.unit : f.link;
		mkdirSync(dirname(occupied), { recursive: true });
		if (kind.endsWith("link")) symlinkSync(kind === "matching link" ? executable : "missing", occupied);
		else writeFileSync(occupied, "operator-owned\n");
		for (const command of ["install", "uninstall"]) {
			const result = f.run(command, "--yes");
			assert.equal(result.status, 1, result.stderr);
			assert.ok(result.stderr.includes(occupied), result.stderr);
		}
		assert.equal(existsSync(occupied === f.unit ? f.link : f.unit), false);
		if (kind.endsWith("link")) assert.equal(readlinkSync(occupied), kind === "matching link" ? executable : "missing");
		else assert.equal(readFileSync(occupied, "utf8"), "operator-owned\n");
	}
});

test("install and uninstall preserve a pre-existing environment file and need no environment file to start", t => {
	const f = fixture(t);
	mkdirSync(dirname(f.configuredEnv), { recursive: true });
	writeFileSync(f.configuredEnv, "CUSTOM_KEY=keep-me\n", { mode: 0o600 });
	const install = f.run("install", "--yes");
	assert.equal(install.status, 0, install.stderr);
	assert.equal(readFileSync(f.configuredEnv, "utf8"), "CUSTOM_KEY=keep-me\n");
	assert.match(readFileSync(f.unit, "utf8"), /^EnvironmentFile=-/m);
	// Uninstall is local and does not rely on the service prerequisites still being installed.
	for (const file of [f.configuredEnv, join(f.bin, "pi"), join(f.bin, "hc")]) rmSync(file);
	assert.equal(f.run("uninstall", "--yes").status, 0);
});

test("uninstall refuses to remove an identical-looking replacement", t => {
	const f = fixture(t);
	assert.equal(f.run("install", "--yes").status, 0);
	const text = readFileSync(f.unit, "utf8");
	// Keep the original inode allocated while replacing the path.
	renameSync(f.unit, `${f.unit}.original`);
	writeFileSync(f.unit, text);
	const result = f.run("uninstall", "--yes");
	assert.equal(result.status, 1, result.stderr);
	assert.ok(result.stderr.includes(f.unit), result.stderr);
	assert.equal(readFileSync(f.unit, "utf8"), text);
	assert.equal(readlinkSync(f.link), executable);
});

test("service-mode serve forces hc for wrapped Pi, while foreground serve keeps Herdr context", async t => {
	for (const args of [["--service"], []]) {
		const f = fixture(t);
		f.env.PI_BOOTSTRAP_HOST = args.length ? "herdr" : undefined;
		const child = spawn(executable, ["serve", ...args], { cwd: f.home, env: f.env, stdio: ["ignore", "ignore", "pipe"] });
		const exit = once(child, "exit");
		t.after(async () => { child.kill("SIGTERM"); await exit; });
		let stderr = "";
		child.stderr.on("data", chunk => { stderr += String(chunk); });
		let observed = "";
		for (let attempt = 0; child.exitCode === null && attempt < 350; attempt++) {
			if (existsSync(f.piLog)) observed = readFileSync(f.piLog, "utf8");
			if (observed.endsWith("\n")) break;
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		assert.equal(observed, args.length ? "hc|unset\n" : "unset|test-pane\n", stderr);
		child.kill("SIGTERM");
		assert.deepEqual(await exit, [0, null]);
	}
});
