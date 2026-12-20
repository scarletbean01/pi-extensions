import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { readProjectConstraints } from "./constraints.ts";
import { KNOWLEDGE_MAX_TOPICS } from "./knowledge.ts";
import { KNOWLEDGE_VERSION, readJson, type WorkerConfig } from "./session-store.ts";
import { notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, _context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, _context);
} });
const { default: registerBootstrap } = await import("../bootstrap.ts");

const factoryModel = { provider: "test-provider", id: "factory-model", thinkingLevel: "medium" as const };

test("P3 end-to-end acceptance: knowledge pinning, root retrieval, mid-run immutability, over-cap fail-closed, and held-out check detection", async t => {
	const fx = serviceFixture(t, ["scout", "builder", "reviewer"]);
	const savedEnv = {
		factoryState: process.env.PI_FACTORY_STATE_DIR,
		factoryCoord: process.env.PI_FACTORY_COORDINATION_DIR,
		bootState: process.env.PI_BOOTSTRAP_STATE_DIR,
		obsDir: process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR,
	};
	process.env.PI_FACTORY_STATE_DIR = fx.root;
	process.env.PI_FACTORY_COORDINATION_DIR = fx.root;
	process.env.PI_BOOTSTRAP_STATE_DIR = fx.stateDir;
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = join(fx.root, "checkout-observation");
	t.after(() => {
		for (const [key, value] of [
			["PI_FACTORY_STATE_DIR", savedEnv.factoryState],
			["PI_FACTORY_COORDINATION_DIR", savedEnv.factoryCoord],
			["PI_BOOTSTRAP_STATE_DIR", savedEnv.bootState],
			["PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR", savedEnv.obsDir],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	// 1. Author human-curated Factory knowledge and a declared held-out check in project config.
	const knowledgeDir = join(fx.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	const pinnedArchText = "# Architecture\n\nPinned invariant: all writes go through StorageAdapter.\n";
	const pinnedPlaybookText = "# Playbooks\n\nMigration checklist: run schema check first.\n";
	writeFileSync(join(knowledgeDir, "arch.md"), pinnedArchText, "utf8");
	writeFileSync(join(knowledgeDir, "playbooks.md"), pinnedPlaybookText, "utf8");
	const originalIndex = JSON.stringify({
		version: 1,
		topics: [
			{ id: "arch", path: "arch.md", summary: "Core invariants" },
			{ id: "playbooks", path: "playbooks.md", summary: "Migration steps" },
		],
	}, null, 2);
	writeFileSync(join(knowledgeDir, "index.json"), originalIndex, "utf8");

	const checkMarker = join(fx.root, "check-ran.txt");
	const dirtyFile = join(fx.cwd, "held-out-dirty.txt");
	writeFileSync(join(fx.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		heldOutChecks: {
			mutating_check: {
				argv: [
					process.execPath,
					"-e",
					`const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(checkMarker)},"ran\\n"); fs.writeFileSync(${JSON.stringify(dirtyFile)},"modified"); console.log("CHECK_RAN_OK");`,
				],
			},
		},
	}));

	const dbPath = join(fx.root, "factories.sqlite");
	const coordPath = join(fx.root, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, fx.service, { coordinationPath: coordPath });
	const authority = createManagerAuthority({ pi_session_id: "p3-acceptance-mgr" });
	t.after(() => revokeManagerAuthority(authority));

	const fac = ops({
		action: "publish",
		name: "p3-acceptance-factory",
		draft: {
			topology: "graph",
			task: "Scout, implement, and review",
			project_cwd: fx.cwd,
			agents: [
				{ node_id: "scout", persona: "scout", sub_task: "Inspect architecture knowledge" },
				{ node_id: "build", persona: "builder", depends_on: ["scout"], sub_task: "Implement change" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review change",
					output_contract: {
						required_fields: ["verdict"],
						properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
					},
					decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", max_revisions: 2 },
				},
			],
		},
		sessionModel: factoryModel,
	});
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, reference: "p3-sub-1", brief: "Verify P3 end-to-end", authority });

	// 2. Launch pins knowledge into session_dir on v11 and never mutates .pi/factory-knowledge/.
	const launch = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	assert.equal(launch.manifest.version, KNOWLEDGE_VERSION);
	assert.deepEqual(launch.manifest.factory_knowledge?.topic_ids, ["arch", "playbooks"]);
	assert.match(launch.manifest.factory_knowledge?.digest ?? "", /^[0-9a-f]{64}$/);
	assert.equal(readFileSync(join(launch.manifest.session_dir, "factory-knowledge", "arch.md"), "utf8"), pinnedArchText);
	assert.equal(readFileSync(join(knowledgeDir, "index.json"), "utf8"), originalIndex);

	// 3. Root node (no inbound edges, not in any loop) receives bootstrap_read_input and reads pinned copy even after mid-run edit.
	const scoutCfg = launch.manifest.pane_manifest.find(m => m.node_id === "scout")!;
	const buildCfg = launch.manifest.pane_manifest.find(m => m.node_id === "build")!;
	const reviewCfg = launch.manifest.pane_manifest.find(m => m.node_id === "review")!;
	const scout = workerFromConfig(t, join(launch.manifest.session_dir, `${scoutCfg.instance_id}.config.json`), { model: factoryModel });
	const build = workerFromConfig(t, join(launch.manifest.session_dir, `${buildCfg.instance_id}.config.json`), { model: factoryModel });
	const review = workerFromConfig(t, join(launch.manifest.session_dir, `${reviewCfg.instance_id}.config.json`), { model: factoryModel });
	await scout.start();
	await build.start();
	await review.start();
	const scoutStart = await scout.beforeStart();
	await build.beforeStart();
	await review.beforeStart();

	assert.ok(scout.active.includes("bootstrap_read_input"), "root node must activate bootstrap_read_input when knowledge is pinned");
	assert.match(String(scoutStart?.systemPrompt ?? ""), /Factory knowledge topics/i);
	assert.ok(!String(scoutStart?.systemPrompt ?? "").includes("StorageAdapter"), "knowledge text must never enter systemPrompt");

	// Edit live shard mid-run; root node must still see only the pinned copy.
	writeFileSync(join(knowledgeDir, "arch.md"), "# Architecture\n\nLIVE_EDIT_SHOULD_BE_INVISIBLE\n", "utf8");
	const readRes = await scout.readInput({ kind: "knowledge", topic: "arch", offset: 0, max_bytes: 256 });
	assert.equal(readRes.isError, undefined, readRes.content[0].text);
	assert.ok(readRes.content[0].text.includes("StorageAdapter"));
	assert.ok(!readRes.content[0].text.includes("LIVE_EDIT_SHOULD_BE_INVISIBLE"));

	const unknownRes = await scout.readInput({ kind: "knowledge", topic: "missing-topic" });
	assert.equal(unknownRes.isError, true);
	assert.match(unknownRes.content[0].text, /unknown/i);

	// 4. Complete the graph run with one revision so a constraint proposal is eligible.
	const scoutDone = await scout.complete({ status: "success", summary: "Scouted", detail: "Scouted architecture" });
	assert.equal(scoutDone.isError, undefined);
	await build.beforeStart(notification(scout, build));
	await build.deliverFollowUps();

	const build1 = await build.complete({ status: "success", summary: "Draft 1", detail: "First draft" });
	assert.equal(build1.isError, undefined);
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();

	const rev1 = await review.complete({
		status: "success",
		summary: "Needs revision",
		detail: "Missing schema check",
		outputs: { verdict: "changes_requested" },
	});
	assert.equal(rev1.isError, undefined);
	await build.beforeStart(notification(review, build));
	await build.deliverFollowUps();

	const build2 = await build.complete({ status: "success", summary: "Draft 2", detail: "Added schema check" });
	assert.equal(build2.isError, undefined);
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();

	const rev2 = await review.complete({
		status: "success",
		summary: "Approved",
		detail: "Looks good",
		outputs: { verdict: "approve" },
	});
	assert.equal(rev2.isError, undefined);

	const settled = await ops({ action: "settle_run", factory_id: fac.factory_id, authority });
	assert.equal(settled.settled, true, settled.reason);

	// 5. Over-cap knowledge index fails launch closed before any Host starts.
	const overCapTopics = [];
	for (let i = 0; i < KNOWLEDGE_MAX_TOPICS + 1; i++) {
		const file = `cap-${i}.md`;
		writeFileSync(join(knowledgeDir, file), `topic ${i}\n`, "utf8");
		overCapTopics.push({ id: `cap-${i}`, path: file });
	}
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({ version: 1, topics: overCapTopics }));
	ops({ action: "submit", factory_id: fac.factory_id, reference: "p3-sub-overcap", brief: "Should fail closed", authority });
	const sessionsBeforeOvercap = readdirSync(join(fx.cwd, ".pi", "agent-sessions"));
	await assert.rejects(
		() => ops({ action: "launch", factory_id: fac.factory_id, authority }),
		/exceeds maximum 32/,
	);
	assert.deepEqual(readdirSync(join(fx.cwd, ".pi", "agent-sessions")), sessionsBeforeOvercap, "over-cap launch must not create a session directory or manifest");
	const overcapInspect = ops({ action: "inspect", factory_id: fac.factory_id, authority });
	assert.ok(
		overcapInspect.queue?.some((item: any) => item.reference === "p3-sub-overcap" && item.disposition === "queued"),
		"over-cap launch must leave the submitted input queued",
	);

	// 6. Propose a constraint and verify held-out checks run only from interactive /factory review-proposal.
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const titles: string[] = [];
	const script: Array<string | ((options: string[]) => string | undefined)> = [];
	registerBootstrap({
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (name: string, cmd: any) => commands.set(name, cmd),
		on: () => {},
		sendMessage: () => {},
		registerFlag: () => {},
		getFlag: () => undefined,
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
	} as any);
	const piCtx: any = {
		hasUI: true,
		cwd: fx.cwd,
		isProjectTrusted: () => true,
		model: factoryModel,
		sessionManager: {
			getSessionId: () => "p3-acceptance-mgr",
			getSessionFile: () => join(fx.root, "p3-acceptance-mgr.jsonl"),
		},
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setTheme: () => ({ success: true }),
			select: async (title: string, options: string[]) => {
				titles.push(title);
				const next = script.shift();
				return typeof next === "function" ? next(options) : next;
			},
			confirm: async () => true,
			input: async () => "",
		},
	};

	const factoryCmd = commands.get("factory");
	revokeManagerAuthority(authority);
	await factoryCmd.handler(`takeover ${fac.factory_id}`, piCtx);

	const proposed = await tools.get("factory_propose_constraint").execute("call-p3-prop", {
		factory_id: fac.factory_id,
		run_id: launch.task_id,
		attempt_id: `${buildCfg.instance_id}.2`,
		evidence_ref: `result:${buildCfg.instance_id}.1`,
		proposal_action: "add",
		text: "Run schema check before completing migration edits",
	}, undefined, undefined, piCtx);
	assert.equal(proposed.isError, undefined, proposed.content[0].text);
	const proposalId: string = proposed.details.proposal.proposal_id;

	await factoryCmd.handler(`proposals ${fac.factory_id}`, piCtx);
	await factoryCmd.handler(`inspect ${fac.factory_id}`, piCtx);
	assert.equal(existsSync(checkMarker), false, "read-only proposal listing and inspect must never run held-out checks");

	script.push(
		"Run check",
		options => options.find(option => option.startsWith("mutating_check:")),
		"Confirm and write to .pi/constraints.json",
	);
	await factoryCmd.handler(`review-proposal ${fac.factory_id} ${proposalId}`, piCtx);
	assert.equal(existsSync(checkMarker), true, "explicit Run check in review-proposal must execute declared check");
	const dialogAfterCheck = titles.at(-1)!;
	assert.match(dialogAfterCheck, /mutating_check/);
	assert.match(dialogAfterCheck, /INVALID RESULT/);
	assert.match(dialogAfterCheck, /changed the checkout.*held-out-dirty\.txt/);
	assert.equal(readProjectConstraints(fx.cwd)?.entries.length, 1, "invalid held-out check must remain advisory and not block Confirm");

	// Clean up the file created by mutating_check.
	rmSync(dirtyFile, { force: true });
});
