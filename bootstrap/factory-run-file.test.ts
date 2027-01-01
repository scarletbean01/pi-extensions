import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createManagerAuthority } from "../factory/operations.ts";
import { commandDraft, hasPi, runCli, setupRun, waitFor, type Setup } from "./test-support/factory-run-fixture.ts";

function fileRun(setup: Setup) {
	const { f, runCwd, env, brief } = setup;
	const file = join(runCwd, "factory.json");
	const write = (script: string) => writeFileSync(file, JSON.stringify({ name: "demo", draft: commandDraft(f.cwd, script) }));
	const args = (target: string, reference: string) => ["run", target, "--file", brief, "--reference", reference, "--json"];
	return {
		write, args,
		run: (reference: string, ...flags: string[]) => runCli([...args("factory.json", reference), ...flags], env, runCwd),
	};
}

function assertNoPrivateSocket(path: string) {
	assert.deepEqual(readdirSync(path).filter(entry => entry.startsWith("pi-run-")), []);
}

function assertNoMembers(path: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	try { assert.deepEqual(db.prepare("SELECT factory_id FROM factory_daemon_members").all(), []); }
	finally { db.close(); }
}

function terminal(t: TestContext, { env, runCwd }: Setup, args: string[]) {
	const cmd = [join(import.meta.dirname, "..", "pi-factory"), ...args].map(part => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
	const child = spawn("script", ["-qec", cmd, "/dev/null"], { env: { ...env, SHELL: "/bin/sh" }, cwd: runCwd, stdio: ["pipe", "pipe", "pipe"] });
	t.after(() => { child.kill("SIGKILL"); });
	let output = "";
	child.stdout.on("data", chunk => { output += chunk.toString(); });
	child.stderr.on("data", chunk => { output += chunk.toString(); });
	const done = new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
	return { done, output: () => output, reply: (answer: string) => child.stdin.write(`${answer}\r`) };
}

test("file run publishes into the persistent store only with approval and binds each input to the file version", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	const { env, ops, f, statePath, tmpDir } = setup;
	if (!await hasPi(t, env)) return;
	const { write, run } = fileRun(setup);
	write("console.log('from v1')");
	const unapproved = await run("first");
	assert.equal(unapproved.status, 2, unapproved.stderr);
	assert.equal(unapproved.stdout, "");
	assert.match(unapproved.stderr, /Create factory from file\?[\s\S]*Next version: v1[\s\S]*re-run with --yes/);
	assert.equal(existsSync(statePath), false);
	assertNoPrivateSocket(tmpDir);

	const created = await run("first", "-y");
	assert.equal(created.status, 0, created.stderr);
	const first = JSON.parse(created.stdout);
	const inspect = () => ops({ action: "inspect", factory_id: first.factory_id });
	assert.equal(first.outcome, "succeeded");
	assert.equal(inspect().queue[0]!.bound_version, "v1");
	assert.equal(inspect().factory.management, "unmanaged");
	assertNoMembers(statePath);

	write("process.exit(3)");
	const unapprovedUpdate = await run("second");
	assert.equal(unapprovedUpdate.status, 2, unapprovedUpdate.stderr);
	assert.equal(unapprovedUpdate.stdout, "");
	assert.match(unapprovedUpdate.stderr, /Update factory from file\?[\s\S]*Current version: v1[\s\S]*Next version: v2/);
	assert.equal(inspect().queue.length, 1);
	const changed = await run("second", "--yes");
	assert.equal(changed.status, 5, changed.stderr);
	assert.equal(JSON.parse(changed.stdout).outcome, "failed");
	assert.equal(inspect().queue[1]!.bound_version, "v2");
	const retry = await run("first");
	assert.notEqual(retry.status, 0, retry.stderr);
	assert.equal(retry.stdout, "");
	assert.match(retry.stderr, /already bound to v1, not v2.*fresh --reference/);
	assert.equal(inspect().queue.length, 2);

	const unchanged = await run("third");
	assert.equal(unchanged.status, 5, unchanged.stderr);
	assert.equal(JSON.parse(unchanged.stdout).outcome, "failed");
	assert.doesNotMatch(unchanged.stderr, /factory from file\?|Confirmation required|Published factory/);
	assert.equal(inspect().queue[2]!.bound_version, "v2");

	ops({ action: "update", factory_id: first.factory_id, draft: commandDraft(f.cwd, "console.log('manual tune')") });
	const refused = await run("forced", "--yes");
	assert.notEqual(refused.status, 0, refused.stderr);
	assert.equal(refused.stdout, "");
	assert.match(refused.stderr, /v3 was not published by apply.*--force/);
	assert.equal(inspect().queue.length, 3);
	const forced = await run("forced", "--force", "--yes");
	assert.equal(forced.status, 5, forced.stderr);
	assert.equal(JSON.parse(forced.stdout).outcome, "failed");
	assert.equal(inspect().queue[3]!.bound_version, "v4");
	assert.equal(inspect().factory.management, "unmanaged");

	// Simulate a publication/admission gap: the pointer moved before the private manager could claim.
	const authority = createManagerAuthority({ pi_session_id: "file-run-admission-test" });
	ops({ action: "resume", factory_id: first.factory_id, authority });
	assert.throws(() => ops({ action: "submit", factory_id: first.factory_id, authority,
		reference: "stale-version", brief: "Run the check", expected_version: "v3" }), /changed from v3 to v4 before admission/);
	assert.equal(inspect().queue.length, 4);
	ops({ action: "release", factory_id: first.factory_id, authority });
	assertNoMembers(statePath);
	assertNoPrivateSocket(tmpDir);
});

test("file run refuses to publish over a factory owned by a live Pi session", { timeout: 90_000 }, async t => {
	const setup = setupRun(t);
	const { env, ops, publish, statePath, tmpDir } = setup;
	if (!await hasPi(t, env)) return;
	const { write, run } = fileRun(setup);
	const { factory_id } = publish("demo", "console.log('original')");
	const authority = createManagerAuthority({ pi_session_id: "live-manager" });
	ops({ action: "resume", factory_id, authority });
	const before = ops({ action: "publication_target", factory_id });
	write("process.exit(3)");

	const refused = await run("owned", "--yes", "--force", "--takeover");
	assert.equal(refused.status, 1, refused.stderr);
	assert.equal(refused.stdout, "");
	assert.match(refused.stderr, /managed by a live Pi session/);
	assert.deepEqual(ops({ action: "publication_target", factory_id }), before);
	assert.deepEqual(ops({ action: "inspect", factory_id }).queue, []);
	assertNoMembers(statePath);
	assertNoPrivateSocket(tmpDir);
});

test("file run re-prompts after a stale terminal confirmation and never commits a declined definition", { timeout: 120_000 }, async t => {
	const setup = setupRun(t);
	const { env, statePath, tmpDir, ops } = setup;
	if (!await hasPi(t, env)) return;
	const { write, args } = fileRun(setup);
	write("process.exit(3)");
	const declined = terminal(t, setup, args("./factory.json", "declined"));
	const prompt = /Create factory from file\?[\s\S]*Next version: v1[\s\S]*Proceed\? \[y\/N\]/;
	await waitFor(async () => declined.output(), value => prompt.test(value));
	write("console.log('new definition')");
	declined.reply("y");
	await waitFor(async () => declined.output(), value => /target changed since the previous prompt[\s\S]*Proceed\? \[y\/N\]/.test(value));
	declined.reply("n");
	assert.equal(await declined.done, 1, declined.output());
	assert.match(declined.output(), /Cancelled; nothing changed/);
	assert.equal(existsSync(statePath), false);
	assertNoPrivateSocket(tmpDir);

	const approved = terminal(t, setup, args("./factory.json", "approved"));
	await waitFor(async () => approved.output(), value => prompt.test(value));
	approved.reply("y");
	assert.equal(await approved.done, 0, approved.output());
	assert.match(approved.output(), /"outcome": "succeeded"/);
	const [saved] = ops({ action: "identities" });
	const view = ops({ action: "inspect", factory_id: saved!.factory_id });
	assert.deepEqual(view.queue.map(input => [input.reference, input.bound_version]), [["approved", "v1"]]);
	assertNoMembers(statePath);
	assertNoPrivateSocket(tmpDir);
});
