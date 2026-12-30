/** Background status polls leave the checkout alone; status text and reports still compare records with it. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { savedRecordError, type RecordCache } from "./record-cache.ts";
import { assertNoSymlinkPath } from "./session-store.ts";
import { notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { opened } from "./test-support/opened.ts";

registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "typebox") return { url: "data:text/javascript,export const Type={Object:(v)=>({type:'object',properties:v}),Optional:(v)=>v,String:()=>({type:'string'}),Boolean:()=>({type:'boolean'}),Array:(v)=>({type:'array',items:v}),Integer:()=>({type:'integer'}),Number:()=>({type:'number'}),Union:(v)=>({anyOf:v}),Literal:(v)=>({const:v}),Unknown:()=>({}),Record:()=>({type:'object'}),Any:()=>({})};", shortCircuit: true };
		if (specifier === "@earendil-works/pi-ai") return { url: "data:text/javascript,export const StringEnum=(v)=>({type:'string',enum:v});", shortCircuit: true };
		if (specifier === "@earendil-works/pi-coding-agent") return { url: "data:text/javascript,export const DynamicBorder=class {};", shortCircuit: true };
		if (specifier === "@earendil-works/pi-tui") return { url: "data:text/javascript,export const Text=class {}; export const truncateToWidth=(v)=>v; export const visibleWidth=(v)=>v.length;", shortCircuit: true };
		return next(specifier, context);
	},
});

const { default: registerBootstrap } = await import("../bootstrap.ts");

const model = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" };

const inCheckoutSource = (cwd: string) => (path: string) => path === join(cwd, "src") || path.startsWith(join(cwd, "src") + sep);

async function checkedRun(t: test.TestContext) {
	const f = serviceFixture(t);
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	writeFileSync(join(f.cwd, "src", "api.ts"), "export const api = 1;\n");
	const run = await f.service.generate({
		topology: "chain", task: "Checked", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "first", required_checks: ["unit"], sub_task: "Build" },
			{ node_id: "ship", persona: "second", sub_task: "Ship" },
		],
	}, model);
	const build = workerFromConfig(t, join(run.session_dir, "a1-build.config.json"), { model });
	await build.start();
	await build.beforeStart();
	assert.ok(!(await build.verify({ action: "run", check_id: "unit", command: "true" })).isError);
	const edit = () => writeFileSync(join(f.cwd, "src", "api.ts"), "export const api = 2;\n");
	return { f, run, edit, record: join(run.session_dir, "a1-build.verification.json") };
}

test("a background status poll leaves Check evidence out without opening the checkout; asking for it still reports it", async t => {
	const { f, run, edit } = await checkedRun(t);
	for (const poll of [() => f.service.status(run.task_id), () => f.service.readPassiveStatus(run.task_id)]) {
		let agent: ReturnType<typeof poll>["agents"][number] | undefined;
		const paths = opened(t, () => { agent = poll().agents[0]; });
		assert.deepEqual(paths.filter(inCheckoutSource(f.cwd)), []);
		assert.equal(agent!.evidence, undefined, "skipped evidence is left out, not reported as missing");
		assert.equal(agent!.verification, undefined);
	}
	const assessed = () => f.service.status(run.task_id, undefined, { assessCheckout: true }).agents[0];
	assert.deepEqual(assessed().evidence, [{ check: "unit", status: "passing" }]);
	edit();
	assert.deepEqual(assessed().evidence, [{ check: "unit", status: "stale" }]);
	assert.equal(assessed().verification?.[0].applicability, "stale");
});

test("background polls read an unchanged check record once and keep reporting a damaged one", async t => {
	const { f, run, record } = await checkedRun(t);
	const poll = () => f.service.status(run.task_id).worker_errors;
	assert.deepEqual(poll(), []);
	assert.deepEqual(opened(t, () => { poll(); poll(); }).filter(path => path === record), []);

	const saved = readFileSync(record, "utf8");
	writeFileSync(record, "{torn");
	for (let round = 0; round < 2; round++) assert.match(poll().join("\n"), /unusable verification record/);
	writeFileSync(record, saved);
	assert.deepEqual(poll(), []);
});

test("a wait adds Check evidence to its final result only when asked", async t => {
	const { f, run } = await checkedRun(t);
	const plain = await f.service.waitForStatus(run.task_id, 20);
	assert.equal(plain.agents[0].evidence, undefined);
	const assessed = await f.service.waitForStatus(run.task_id, 20, undefined, undefined, false, { assessCheckout: true });
	assert.deepEqual(assessed.agents[0].evidence, [{ check: "unit", status: "passing" }]);
	assert.equal(assessed.timed_out, true, "adding the evidence does not change what settled the wait");
});

test("the bootstrap_status tool shows Check evidence, with and without wait_ms", async t => {
	const { f, run } = await checkedRun(t);
	const saved = { state: process.env.PI_BOOTSTRAP_STATE_DIR, herdr: process.env.HERDR_ENV, pane: process.env.HERDR_PANE_ID };
	Object.assign(process.env, { PI_BOOTSTRAP_STATE_DIR: f.stateDir, HERDR_ENV: "1", HERDR_PANE_ID: "caller" });
	t.after(() => {
		for (const [key, value] of [["PI_BOOTSTRAP_STATE_DIR", saved.state], ["HERDR_ENV", saved.herdr], ["HERDR_PANE_ID", saved.pane]] as const) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	});
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	registerBootstrap({
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		on: () => {}, sendMessage: () => {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
	} as any);
	const ctx = { cwd: f.cwd };
	for (const wait_ms of [undefined, 20]) {
		const result = await tools.get("bootstrap_status").execute("call", { task_id: run.task_id, ...(wait_ms ? { wait_ms } : {}) }, undefined, undefined, ctx);
		assert.match(result.content[0].text, /\[evidence: unit passing\]/, `wait_ms=${wait_ms}`);
	}
	let notice = "";
	await commands.get("boot").handler(run.task_id, { cwd: f.cwd, ui: { notify: (text: string) => { notice = text; } } });
	assert.match(notice, /\[evidence: unit passing\]/);
});

test("a background poll of a Risk-lane run leaves the lane out without opening the checkout, and still reports a damaged lane record", async t => {
	const f = serviceFixture(t);
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: { contained: ["src/**"] } }));
	writeFileSync(join(f.cwd, "src", "api.ts"), "export const api = 1;\n");
	const run = await f.service.generate({
		topology: "graph", task: "Lanes", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				node_id: "review", persona: "second", sub_task: "Review", depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "revise", on_reject: "build", max_revisions: 1 },
				output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
			},
		],
	}, model);
	const drivers = new Map(run.pane_manifest.map(entry => [entry.node_id, workerFromConfig(t, join(run.session_dir, `${entry.instance_id}.config.json`), { model })]));
	for (const driver of drivers.values()) await driver.start();
	const build = drivers.get("build")!;
	const review = drivers.get("review")!;
	await build.beforeStart();
	writeFileSync(join(f.cwd, "src", "api.ts"), "export const api = 2;\n");
	assert.ok(!(await build.complete({ status: "success", summary: "Done", detail: "" })).isError);
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();

	const reviewer = run.pane_manifest.find(entry => entry.node_id === "review")!.instance_id;
	const before = join(run.session_dir, `${reviewer}.1.lane-before.json`);
	const lane = (status: ReturnType<typeof f.service.status>) => status.agents.find(agent => agent.node_id === "review")!.risk_lane;
	const assessed = () => f.service.status(run.task_id, undefined, { assessCheckout: true });
	assert.equal(lane(assessed())?.lane, "contained");

	assert.equal(lane(f.service.status(run.task_id)), undefined);
	const paths = opened(t, () => { f.service.status(run.task_id); });
	assert.deepEqual(paths.filter(inCheckoutSource(f.cwd)), []);
	assert.deepEqual(paths.filter(path => path === before), [], "an unchanged lane record is not read again");

	writeFileSync(before, "{torn");
	const damaged = /Unreadable or invalid before lane snapshot/;
	assert.match(f.service.status(run.task_id).worker_errors.join("\n"), damaged);
	assert.match(assessed().worker_errors.join("\n"), damaged);
});

test("a remembered record is checked again once a directory above it becomes a symlink", t => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "record-cache-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const session = join(root, "session");
	mkdirSync(session);
	const record = join(session, "record.json");
	writeFileSync(record, "{}");
	const cache: RecordCache = new Map();
	let checks = 0;
	const check = () => {
		checks++;
		try { assertNoSymlinkPath(record); return undefined; } catch (error) { return (error as Error).message; }
	};
	const read = () => savedRecordError(cache, record, "record", check);
	assert.equal(read(), undefined);
	assert.equal(read(), undefined);
	assert.equal(checks, 1);

	renameSync(session, `${session}.moved`);
	symlinkSync(`${session}.moved`, session);
	assert.match(read() ?? "", /contains a symlink/);
});
