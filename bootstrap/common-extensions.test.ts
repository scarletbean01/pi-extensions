/** Common extensions: the `commonExtensions` lists in global and project `bootstrap.json`. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { publicInspect } from "../factory/viewer/inspect.ts";
import { prepareFallbackWorkerLaunch, readBoundFallbackSpec } from "./launch.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { planPreview, prepareFactoryDefinition, preparePlan } from "./planning.ts";
import { formatPlan } from "./reporting.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";

const model = { provider: "provider", id: "model" };
const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));

function fixture(t: test.TestContext) {
	const f = serviceFixture(t);
	const agentDir = join(f.home, ".pi", "agent");
	const write = (path: string, content = "export default function () {}\n") => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content);
		return realpathSync(path);
	};
	const config = (scope: "global" | "project", commonExtensions: unknown) =>
		write(scope === "global" ? join(agentDir, "bootstrap.json") : join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({ commonExtensions }));
	const persona = (name: string, extensions: string) =>
		write(join(f.cwd, ".pi", "agents", `${name}.md`), `---\nname: ${name}\ntools: read,bash\nextensions: ${extensions}\n---\nExact persona ${name}\n`);
	const request = {
		topology: "chain" as const, task: "Common extensions", project_cwd: f.cwd,
		agents: [{ name: "first", sub_task: "Do the work" }],
	};
	const planned = () => f.service.plan(request, model).agents[0].extensions;
	return { ...f, agentDir, write, config, persona, request, planned };
}

test("a global common extension resolves in the agent directory and loads before the persona's own", t => {
	const f = fixture(t);
	const shared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const own = f.write(join(f.cwd, "extensions", "own.ts"));
	f.config("global", ["shared"]);
	f.persona("first", "own");
	assert.deepEqual(f.planned(), [shared, own]);
});

test("project entries resolve in extensions/ then .pi/extensions/, without shadowing global ones, and duplicates load once", t => {
	const f = fixture(t);
	const globalShared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const projectShared = f.write(join(f.cwd, "extensions", "shared.ts"));
	f.write(join(f.cwd, ".pi", "extensions", "shared.ts"));
	const hidden = f.write(join(f.cwd, ".pi", "extensions", "hidden.ts"));
	const absolute = f.write(join(f.root, "elsewhere", "absolute.ts"));
	symlinkSync(absolute, join(f.cwd, "extensions", "alias.ts"));
	f.config("global", ["shared", absolute]);
	f.config("project", ["shared", "extensions/hidden.ts", "alias"]);
	assert.deepEqual(f.planned(), [globalShared, absolute, projectShared, hidden]);
});

test("a relative entry is not looked up in the other file's locations", t => {
	const f = fixture(t);
	f.write(join(f.cwd, "extensions", "project-only.ts"));
	f.config("global", ["project-only"]);
	assert.throws(() => f.planned(), /Node first: .*agent\/bootstrap\.json: "commonExtensions": .*extension not found: project-only/);
	f.write(join(f.agentDir, "extensions", "global-only.ts"));
	f.config("global", []);
	f.config("project", ["global-only"]);
	assert.throws(() => f.planned(), /\.pi\/bootstrap\.json: "commonExtensions": .*extension not found: global-only/);
});

test("a malformed commonExtensions value fails planning closed in either file", t => {
	for (const scope of ["global", "project"] as const) {
		const f = fixture(t);
		for (const value of ["shared", [1], [""], {}]) {
			f.config(scope, value);
			assert.throws(() => f.planned(), /bootstrap\.json: "commonExtensions" must be an array of non-empty strings/, JSON.stringify(value));
		}
	}
});

/** Install a fake Pi package and return the real paths of its files. */
function install(f: ReturnType<typeof fixture>, scope: "global" | "project", name: string, pi: unknown, files: string[]) {
	const root = join(scope === "global" ? f.agentDir : join(f.cwd, ".pi"), "npm", "node_modules", name);
	f.write(join(root, "package.json"), JSON.stringify({ name, ...(pi === undefined ? {} : { pi }) }));
	return files.map(file => f.write(join(root, file)));
}

test("npm: entries load every declared extension of the installed package; project entries prefer the project copy", t => {
	const f = fixture(t);
	const pi = { extensions: ["./extensions/a.ts", "./extensions/b.ts"], skills: ["./skills"] };
	install(f, "global", "both", pi, ["extensions/a.ts", "extensions/b.ts"]);
	const project = install(f, "project", "both", pi, ["extensions/a.ts", "extensions/b.ts"]);
	const scoped = install(f, "global", "@scope/scoped", { extensions: ["index.ts"] }, ["index.ts"]);
	const own = install(f, "global", "persona-only", { extensions: ["./src/extension.ts"] }, ["src/extension.ts"]);
	f.config("project", ["npm:@scope/scoped", "npm:both"]);
	f.persona("first", "npm:persona-only");
	assert.deepEqual(f.planned(), [...scoped, ...project, ...own]);
});

test("a global npm: entry never takes the project's copy", t => {
	const f = fixture(t);
	const pi = { extensions: ["index.ts"] };
	install(f, "project", "x", pi, ["index.ts"]);
	f.config("global", ["npm:x"]);
	assert.throws(() => f.planned(), /agent\/bootstrap\.json: "commonExtensions": .*extension package not installed: npm:x \(looked in [^,]*agent\/npm\/node_modules\)/);
	const global = install(f, "global", "x", pi, ["index.ts"]);
	assert.deepEqual(f.planned(), global);
});

test("a package listed globally loads once, from the global copy, however else it is named", t => {
	const f = fixture(t);
	const global = install(f, "global", "x", { extensions: ["index.ts"] }, ["index.ts"]);
	// The project's copy declares other files, so de-duplication by path alone would load both.
	install(f, "project", "x", { extensions: ["index.ts", "extra.ts"] }, ["index.ts", "extra.ts"]);
	const own = f.write(join(f.cwd, "extensions", "own.ts"));
	f.config("global", ["npm:x"]);
	f.config("project", ["npm:x"]);
	assert.deepEqual(f.planned(), global);
	// A persona that declares it keeps the persona's order, still with the global copy.
	f.persona("first", "own, npm:x");
	assert.deepEqual(f.planned(), [own, ...global]);
	f.config("project", []);
	assert.deepEqual(f.planned(), [own, ...global]);
});

test("npm: entries reject version suffixes and packages that are missing or declare no extensions", t => {
	const f = fixture(t);
	install(f, "global", "plain", undefined, ["extensions/a.ts"]);
	install(f, "global", "broken", { extensions: ["./gone.ts"] }, []);
	install(f, "global", "empty", { extensions: [] }, []);
	for (const [entry, message] of [
		["npm:plain@0.11", /version suffixes are not supported/],
		["npm:@scope/name@1.0.0", /version suffixes are not supported/],
		["npm:../escape", /invalid npm package name/],
		["npm:absent", /extension package not installed: npm:absent/],
		["npm:plain", /declares no pi\.extensions/],
		["npm:broken", /npm:broken: pi\.extensions entry "\.\/gone\.ts" does not exist/],
		["npm:empty", /declares no pi\.extensions/],
	] as const) {
		f.config("global", [entry]);
		assert.throws(() => f.planned(), message, entry);
		f.config("global", []);
		f.persona("first", entry);
		assert.throws(() => f.planned(), message, `persona ${entry}`);
		f.write(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\ntools: read,bash\n---\nExact persona first\n");
	}
});

test("pi.extensions directories, globs and overrides are read the way Pi reads them", t => {
	const f = fixture(t);
	const dir = install(f, "global", "dir", { extensions: ["./extensions"] },
		["extensions/a.ts", "extensions/b.js", "extensions/sub/index.ts", "extensions/pkg/main.ts"]);
	f.write(join(f.agentDir, "npm", "node_modules", "dir", "extensions", "pkg", "package.json"), JSON.stringify({ pi: { extensions: ["./main.ts"] } }));
	for (const skipped of ["extensions/.hidden.ts", "extensions/notes.md", "extensions/sub/helper.ts", "extensions/lib/util.ts"]) {
		f.write(join(f.agentDir, "npm", "node_modules", "dir", skipped));
	}
	const [one, legacy, , kept] = install(f, "global", "glob", { extensions: ["src/*.ts", "!src/legacy.ts", "!skip*.ts", "+src/skip-kept.ts", "-src/banned.ts"] },
		["src/one.ts", "src/legacy.ts", "src/skip-me.ts", "src/skip-kept.ts", "src/banned.ts", "src/.dot.ts"]);
	assert.ok(legacy);
	f.config("global", ["npm:dir", "npm:glob"]);
	assert.deepEqual(f.planned(), [dir[0], dir[1], dir[3], dir[2], one, kept]);
});

test("a pi.extensions layout that cannot be read the way Pi reads it fails planning", t => {
	const f = fixture(t);
	install(f, "global", "ignoring", { extensions: ["./extensions"] }, ["extensions/a.ts", "extensions/.gitignore"]);
	install(f, "global", "hollow", { extensions: ["./extensions"] }, ["extensions/README.md"]);
	for (const [entry, message] of [
		["npm:ignoring", /npm:ignoring: ignore files are not supported \(.*\.gitignore\)/],
		["npm:hollow", /npm:hollow: pi\.extensions resolves to no extension files/],
	] as const) {
		f.config("global", [entry]);
		assert.throws(() => f.planned(), message, entry);
	}
});

/** The `-e` extensions of one generated launcher script, in load order. */
const loaded = (run: { session_dir: string }, instance: string) =>
	[...readFileSync(join(run.session_dir, `${instance}.sh`), "utf8").matchAll(/'-e' '([^']*)'/g)].map(match => match[1]);

test("agents load common extensions after Coms and before the persona's own; command nodes load none", async t => {
	const f = fixture(t);
	const shared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const own = f.write(join(f.cwd, "extensions", "own.ts"));
	// Listing Coms itself must neither move it nor load it twice.
	const coms = realpathSync(join(f.cwd, "extensions", "coms.ts"));
	f.config("global", ["shared", coms]);
	f.persona("first", "own");
	const run = await f.service.generate(f.request, model);
	const extensions = loaded(run, run.pane_manifest[0].instance_id);
	assert.deepEqual(extensions.slice(0, 3), [coms, shared, own]);
	assert.equal(extensions.length, 4);
	assert.match(extensions[3], /bootstrap\/worker\.ts$/);
});

test("a plan of command nodes never resolves common extensions", t => {
	const f = fixture(t);
	f.config("global", ["missing", "npm:absent"]);
	const preview = f.service.plan({ ...f.request, topology: "graph", agents: [{ kind: "command", node_id: "check", command: "true" }] }, model);
	assert.equal(preview.common_extensions, undefined);
});

test("only a non-empty commonExtensions list changes the request fingerprint", t => {
	const f = fixture(t);
	const fingerprint = () => f.service.plan({ ...f.request, cleanup: "manual" as const }, model).fingerprint;
	const absent = fingerprint();
	f.config("global", []);
	f.config("project", []);
	assert.equal(fingerprint(), absent);
	f.write(join(f.agentDir, "extensions", "shared.ts"));
	f.config("global", ["shared"]);
	assert.notEqual(fingerprint(), absent);
});

test("a request_id replays under the same common extensions and is refused after they change", async t => {
	const f = fixture(t);
	f.write(join(f.agentDir, "extensions", "shared.ts"));
	f.write(join(f.agentDir, "extensions", "other.ts"));
	f.config("global", ["shared"]);
	const request = { ...f.request, request_id: "common-replay" };
	const run = await f.service.generate(request, model);
	assert.equal((await f.service.generate(request, model)).task_id, run.task_id);
	f.config("global", ["shared", "other"]);
	await assert.rejects(f.service.generate(request, model), /request_id was already used for a different bootstrap plan/);
});

test("the dry run shows the common extensions and names packaged files by their package", t => {
	const f = fixture(t);
	const shared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const [packaged] = install(f, "global", "@scope/todo", { extensions: ["./index.ts"] }, ["index.ts"]);
	const plain = f.service.plan(f.request, model);
	assert.equal(plain.common_extensions, undefined);
	assert.doesNotMatch(formatPlan(plain), /common_extensions/);
	f.config("global", ["shared", "npm:@scope/todo"]);
	const preview = f.service.plan(f.request, model);
	assert.deepEqual(preview.common_extensions, [shared, packaged]);
	assert.match(formatPlan(preview), /^  common_extensions: shared\.ts, @scope\/todo\/index\.ts$/m);
	assert.match(formatPlan(preview), /; extensions shared\.ts, @scope\/todo\/index\.ts;/);
});

test("a published factory version keeps the common extensions it was published with", async t => {
	const f = fixture(t);
	const shared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const other = f.write(join(f.agentDir, "extensions", "other.ts"));
	f.config("global", ["shared"]);
	const open = () => factoryOperations(join(f.root, "factory.sqlite"), f.service);
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Test changes",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build the change" }],
	};
	const factory = open()({ action: "publish", name: "common", draft, sessionModel: { ...model, thinkingLevel: "medium" } });
	const published = () => open()({ action: "inspect", factory_id: factory.factory_id }).node_policies!.build.extensions;
	assert.deepEqual(published(), { ...published(), declared: [], paths: [shared] });

	f.config("global", ["other", "missing"]);
	const authority = createManagerAuthority();
	open()({ action: "resume", factory_id: factory.factory_id, authority });
	open()({ action: "submit", factory_id: factory.factory_id, reference: "frozen", brief: "Launch the version", authority });
	const launched = await open()({ action: "launch", factory_id: factory.factory_id, authority });
	const extensions = loaded(launched.manifest, launched.manifest.pane_manifest[0].instance_id);
	assert.ok(extensions.includes(shared));
	assert.ok(!extensions.includes(other));
});

test("launching a retained factory definition still rejects a malformed live commonExtensions value", t => {
	const f = fixture(t);
	const definition = f.service.prepareDefinition(f.request, { ...model, thinkingLevel: "medium" });
	for (const scope of ["global", "project"] as const) {
		f.config(scope, "shared");
		assert.throws(() => f.service.prepareFromDefinition(definition), /"commonExtensions" must be an array of non-empty strings/);
		f.config(scope, ["missing"]);
		assert.doesNotThrow(() => f.service.prepareFromDefinition(definition));
	}
});

test("a review-loop fallback persona loads the common extensions bound at launch", async t => {
	const f = fixture(t);
	const shared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const own = f.write(join(f.cwd, "extensions", "own.ts"));
	f.write(join(f.agentDir, "extensions", "later.ts"));
	f.config("global", ["shared"]);
	f.persona("stronger", "own");
	const run = await f.service.generate({
		topology: "chain", task: "Fallback", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ node_id: "review", persona: "second", sub_task: "Review", decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } } },
		],
	}, model);
	const loop = run.review_plan!.loops[0];
	assert.deepEqual(loop.fallback!.extensions, [shared, own]);
	f.config("global", ["later"]);
	assert.deepEqual(readBoundFallbackSpec(run.session_dir, loop, run.task_id, run.token).extensions, [shared, own]);
	const { launcher } = prepareFallbackWorkerLaunch({
		manifest: run, loop, extensionDir, env: { PATH: join(f.root, "bin") }, home: f.home, hostBackend: "herdr",
	});
	const script = readFileSync(launcher, "utf8");
	assert.match(script, new RegExp(`'-e' '${shared}' '-e' '${own}'`));
	assert.doesNotMatch(script, /later\.ts/);
});

test("a common extension the persona declares itself keeps the persona's order", t => {
	const f = fixture(t);
	const [a, b, c] = ["a", "b", "c"].map(name => f.write(join(f.cwd, "extensions", `${name}.ts`)));
	f.config("project", ["a", "b"]);
	f.persona("first", "c, a");
	assert.deepEqual(f.planned(), [b, c, a]);
});

test("the viewer names common additions from the retained paths and keeps npm: entries whole", t => {
	const f = fixture(t);
	install(f, "global", "pi-btw", { extensions: ["./extensions/btw.ts"] }, ["extensions/btw.ts"]);
	install(f, "global", "@scope/todo", { extensions: ["./index.ts", "./extra.ts"] }, ["index.ts", "extra.ts"]);
	f.write(join(f.agentDir, "extensions", "shared.ts"));
	// The persona's own file is reached through a symlink, so its retained path does not carry the declared name.
	symlinkSync(f.write(join(f.root, "elsewhere", "target.ts")), join(f.cwd, "extensions", "alias.ts"));
	const open = () => factoryOperations(join(f.root, "factory.sqlite"), f.service);
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Test changes",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build the change" }],
	};
	const projected = (name: string) => {
		const factory = open()({ action: "publish", name, draft, sessionModel: { ...model, thinkingLevel: "medium" } });
		const snapshot = publicInspect(open()({ action: "inspect", factory_id: factory.factory_id }), factory.factory_id);
		const extensions = (snapshot as any).definition.nodes[0].policies.extensions;
		assert.ok(!JSON.stringify(extensions).includes(f.root), "no absolute path is shown");
		return extensions;
	};

	const none = projected("none");
	assert.equal(none.common, undefined);
	assert.doesNotMatch(none.explanation, /Common additions/);

	f.config("global", ["npm:pi-btw"]);
	const commonOnly = projected("common-only");
	assert.deepEqual(commonOnly.common, ["pi-btw/extensions/btw.ts"]);
	assert.match(commonOnly.explanation, /Common additions: pi-btw\/extensions\/btw\.ts\./);
	assert.equal(commonOnly.declared.explanation, "The persona declares no extensions of its own.");

	f.config("global", ["shared", "npm:pi-btw", "npm:@scope/todo"]);
	f.persona("first", "npm:@scope/todo, alias, extensions/alias.ts");
	const mixed = projected("mixed");
	assert.deepEqual(mixed.declared, ["npm:@scope/todo", "alias", "alias.ts"]);
	assert.deepEqual(mixed.common, ["shared.ts", "pi-btw/extensions/btw.ts"]);
});

test("a dangling symlink matched by a pi.extensions glob is skipped, as Pi skips it", t => {
	const f = fixture(t);
	const [one] = install(f, "global", "dangling", { extensions: ["src/*.ts"] }, ["src/one.ts"]);
	symlinkSync(join(f.root, "nowhere.ts"), join(f.agentDir, "npm", "node_modules", "dangling", "src", "gone.ts"));
	f.config("global", ["npm:dangling"]);
	assert.deepEqual(f.planned(), [one]);
});

test("delegate nodes get no common extensions", t => {
	const f = fixture(t);
	const shared = f.write(join(f.agentDir, "extensions", "shared.ts"));
	const delegate = { kind: "delegate" as const, node_id: "external", sub_task: "Review", delegate: { harness: "claude" as const, model: "configured" } };
	const deps = {
		env: { PATH: join(f.root, "bin") }, home: f.home, execPath: process.execPath, extensionDir,
		checkHostAvailable: () => {}, preflightDelegate: () => ({ ok: true as const }),
	};
	const request = { ...f.request, topology: "graph" as const, agents: [delegate] };

	f.config("global", ["missing"]);
	const alone = planPreview(deps, request, model);
	assert.equal(alone.common_extensions, undefined);
	assert.deepEqual(alone.agents[0].extensions, []);

	f.config("global", ["shared"]);
	const mixed = { ...request, agents: [{ node_id: "build", persona: "first", sub_task: "Build" }, delegate] };
	const preview = planPreview(deps, mixed, model);
	assert.deepEqual(preview.agents.map(agent => agent.extensions), [[shared], []]);
	const prepared = preparePlan(deps, mixed, model);
	assert.deepEqual(prepared.mapped.map(entry => entry.extensions), [[shared], []]);
	const published = prepareFactoryDefinition(deps, mixed, { ...model, thinkingLevel: "medium" });
	assert.equal("extensions" in published.agents[1], false);
});
