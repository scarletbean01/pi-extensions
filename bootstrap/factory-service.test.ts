import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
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

test("install and uninstall recognize owned files after a device-number change", t => {
	const f = fixture(t);
	assert.equal(f.run("install", "--yes").status, 0);
	const preload = join(f.home, "remount.mjs");
	const probe = join(f.home, "remount-observed");
	// Emulate a remount without privileges. All stat fields except dev are unchanged.
	writeFileSync(preload, `
		import fs from "node:fs";
		import { syncBuiltinESMExports } from "node:module";
		const lstatSync = fs.lstatSync;
		fs.lstatSync = (path, options) => {
			const entry = lstatSync(path, options);
			if (entry && options?.bigint && ${JSON.stringify([f.link, f.unit])}.includes(path)) {
				fs.appendFileSync(${JSON.stringify(probe)}, path + "\\n");
				entry.dev += 1n;
			}
			return entry;
		};
		syncBuiltinESMExports();
	`);
	f.env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
	for (const action of ["install", "uninstall"]) {
		const result = f.run(action, "--yes");
		assert.equal(result.status, 0, result.stderr);
	}
	assert.ok(readFileSync(probe, "utf8").includes(`${f.unit}\n`));
	assert.equal(existsSync(f.link), false);
	assert.equal(existsSync(f.unit), false);
});

test("ownership survives ctime changes but a byte-identical link replacement is not ours", t => {
	const f = fixture(t);
	assert.equal(f.run("install", "--yes").status, 0);
	chmodSync(f.unit, 0o600);
	assert.equal(f.run("install", "--yes").status, 0);
	renameSync(f.link, `${f.link}.original`);
	symlinkSync(executable, f.link);
	for (const action of ["install", "uninstall"]) {
		const result = f.run(action, "--yes");
		assert.equal(result.status, 1, result.stderr);
		assert.ok(result.stderr.includes(f.link), result.stderr);
	}
	assert.equal(readlinkSync(f.link), executable);
	assert.equal(existsSync(f.unit), true);
	rmSync(f.link);
	symlinkSync("different-checkout", f.link);
	const retargeted = f.run("install", "--yes");
	assert.equal(retargeted.status, 1, retargeted.stderr);
	assert.match(retargeted.stderr, /out of date/);
	assert.equal(readlinkSync(f.link), "different-checkout");
	rmSync(f.link);
	const incomplete = f.run("install", "--yes");
	assert.equal(incomplete.status, 1, incomplete.stderr);
	assert.match(incomplete.stderr, /out of date.*missing/);
	assert.equal(existsSync(f.link), false);
});

test("repeat install refuses a stale PATH or edited unit without rewriting it", t => {
	const f = fixture(t);
	assert.equal(f.run("install", "--yes").status, 0);
	const original = readFileSync(f.unit, "utf8");
	f.env.PATH += `:${join(f.home, "other-bin")}`;
	const stale = f.run("install", "--yes");
	assert.equal(stale.status, 1, stale.stderr);
	assert.match(stale.stderr, /out of date.*PATH/);
	assert.equal(readFileSync(f.unit, "utf8"), original);
	f.env.PATH = f.bin;
	const edited = `${original}# operator note\n`;
	writeFileSync(f.unit, edited);
	const changed = f.run("install", "--yes");
	assert.equal(changed.status, 1, changed.stderr);
	assert.match(changed.stderr, /unit contents have changed/i);
	assert.equal(readFileSync(f.unit, "utf8"), edited);
	assert.equal(readlinkSync(f.link), executable);
});

test("repeat install refuses a broken link to a moved checkout and allows reinstall after uninstall", t => {
	const f = fixture(t);
	const checkout = join(f.home, "checkout");
	const moved = join(f.home, "moved checkout");
	const repo = dirname(executable);
	mkdirSync(checkout);
	copyFileSync(executable, join(checkout, "pi-factory"));
	cpSync(join(repo, "factory"), join(checkout, "factory"), { recursive: true });
	symlinkSync(join(repo, "bootstrap"), join(checkout, "bootstrap"));
	const run = (root: string, action: string) => spawnSync(join(root, "pi-factory"), [action, "--yes"], { cwd: f.home, env: f.env, encoding: "utf8", timeout: 5000 });
	assert.equal(run(checkout, "install").status, 0);
	renameSync(checkout, moved);
	assert.equal(existsSync(f.link), false);
	const stale = run(moved, "install");
	assert.equal(stale.status, 1, stale.stderr);
	assert.match(stale.stderr, /out of date.*checkout/);
	assert.equal(readlinkSync(f.link), join(checkout, "pi-factory"));
	assert.equal(run(moved, "uninstall").status, 0);
	assert.equal(run(moved, "install").status, 0);
	assert.equal(readlinkSync(f.link), join(moved, "pi-factory"));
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

test("serve help describes --service and shows the service commands", t => {
	const f = fixture(t);
	for (const flag of ["--help", "-h"]) {
		const res = f.run("serve", flag);
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /--service/);
		assert.match(res.stdout, /hc/);
		assert.match(res.stdout, /pi-factory install/);
		assert.match(res.stdout, /systemctl --user daemon-reload && systemctl --user enable --now pi-factory\.service/);
	}
	const topHelp = f.run("--help");
	assert.equal(topHelp.status, 0, topHelp.stderr);
	assert.match(topHelp.stdout, /pi-factory serve \[--service\]/);
	const bad = f.run("serve", "--unknown");
	assert.equal(bad.status, 2);
	assert.match(bad.stderr, /--service/);
	assert.match(bad.stderr, /pi-factory install/);
});

test("SIGHUP stops serve and removes stale lock and socket even if supervised Pi dies abruptly", async t => {
	const f = fixture(t);
	const socketPath = join(dirname(f.state), "daemon.sock");
	const lockPath = `${f.state}.daemon.lock`;
	mkdirSync(dirname(f.state), { recursive: true });
	// Fake pi binds the socket and SIGKILLs itself on SIGTERM so it cannot unlink the socket on exit.
	const fakePiScript = join(f.home, "fake-pi.mjs");
	writeFileSync(fakePiScript, `
		import { createServer } from "node:net";
		const server = createServer();
		server.listen(process.env.PI_FACTORY_DAEMON_SOCKET);
		process.on("SIGTERM", () => process.kill(process.pid, "SIGKILL"));
		setInterval(() => {}, 60_000);
	`);
	writeFileSync(join(f.bin, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${fakePiScript}"\n`, { mode: 0o755 });
	const child = spawn(executable, ["serve"], { cwd: f.home, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
	const exit = once(child, "exit");
	let stderr = "";
	child.stderr.on("data", chunk => { stderr += String(chunk); });
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGKILL");
			await exit;
		}
	});
	for (let attempt = 0; child.exitCode === null && attempt < 250; attempt++) {
		if (existsSync(socketPath) && existsSync(lockPath)) break;
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	assert.equal(existsSync(socketPath), true, `fake pi did not bind socket\nstderr: ${stderr}`);
	assert.equal(existsSync(lockPath), true, `serve did not create lock\nstderr: ${stderr}`);
	child.kill("SIGHUP");
	assert.deepEqual(await exit, [0, null]);
	assert.equal(existsSync(lockPath), false, "lock should be removed on SIGHUP");
	assert.equal(existsSync(socketPath), false, "stale socket should be removed on SIGHUP");
});
