import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commandHelpText, manPage, overviewText, usageText } from "../factory/help.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMMANDS = [...readFileSync(resolve(ROOT, "factory/cli.ts"), "utf8").matchAll(/subcommand === "([a-z]+)"/g)]
	.map(match => match[1]!).filter(name => name !== "help");

function cli(...args: string[]) {
	return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(ROOT, "factory/cli.ts"), ...args], { encoding: "utf8" });
}

test("every dispatched pi-factory command is in the overview, the usage list, its own page and the manual", () => {
	assert.equal(new Set(COMMANDS).size, 19);
	for (const name of COMMANDS) {
		assert.match(overviewText(), new RegExp(`^  ${name} +\\S`, "m"));
		assert.match(usageText(), new RegExp(`^  pi-factory ${name}\\b`, "m"));
		assert.match(commandHelpText(name) ?? "", new RegExp(`^Usage: pi-factory ${name}\\b`));
		assert.ok(manPage().includes(`\\fBpi\\-factory ${name}`), name);
	}
});

test("every flag in a usage line is described, and See also names real commands", () => {
	for (const name of COMMANDS) {
		const [usage, ...body] = commandHelpText(name)!.split("\n");
		for (const [flag] of usage!.matchAll(/--[a-z-]+/g)) {
			assert.match(body.join("\n"), new RegExp(`^  (?:-., )?${flag}\\b`, "m"), `${name} ${flag}`);
		}
		for (const [, other] of body.join("\n").matchAll(/pi-factory help ([a-z]+)/g)) assert.ok(COMMANDS.includes(other!), `${name} -> ${other}`);
	}
});

test("help, --help and -h show the same command page without running the command", () => {
	for (const args of [["help", "stop"], ["stop", "--help"], ["stop", "some-factory", "-h"]]) {
		const res = cli(...args);
		assert.equal(res.status, 0, res.stderr);
		assert.equal(res.stdout, `${commandHelpText("stop")}\n`);
	}
	// After --, --help is an argument and not a request for help.
	assert.equal(cli("status", "--", "a", "--help").status, 2);
});

test("receipt help explains historical selectors and daemon-independent reads", () => {
	const result = cli("receipt", "--help");
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout, cli("help", "receipt").stdout);
	assert.match(result.stdout, /finished and discarded inputs/);
	assert.match(result.stdout, /works with the daemon down/);
	assert.match(result.stdout, /queue number[\s\S]*unique prefix/);
	assert.match(result.stdout, /newest first/);
	assert.match(result.stdout, /filter by brief or outcome/);
	assert.match(result.stdout, /--json and non-interactive use require both/);
});

test("help without a topic, --man and bad topics", () => {
	assert.equal(cli("help").stdout, cli("--help").stdout);
	assert.match(cli("help", "--man").stdout, /^\.TH PI\\-FACTORY 1/);
	assert.doesNotMatch(manPage(), /`/);
	for (const args of [["help", "bogus"], ["help", "stop", "add"]]) {
		const res = cli(...args);
		assert.equal(res.status, 2);
		assert.match(res.stderr, /Usage: pi-factory help/);
	}
});
