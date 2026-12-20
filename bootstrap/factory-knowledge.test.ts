import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	KNOWLEDGE_MAX_SHARD_BYTES,
	KNOWLEDGE_MAX_TOPICS,
	KNOWLEDGE_MAX_TOTAL_BYTES,
	parseFactoryKnowledgeSnapshot,
	pinFactoryKnowledgeToSession,
	readProjectKnowledge,
	verifyPinnedFactoryKnowledge,
} from "./knowledge.ts";
import { formatAuthoritativeBriefWithMeta, readBoundedInput } from "./contracts.ts";

function makeTempProject(t: test.TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-knowledge-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".pi"), { recursive: true });
	return root;
}

test("readProjectKnowledge returns undefined when .pi or .pi/factory-knowledge is absent (including symlinked .pi without knowledge)", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-knowledge-missing-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	assert.equal(readProjectKnowledge(root), undefined);
	mkdirSync(join(root, ".pi"), { recursive: true });
	assert.equal(readProjectKnowledge(root), undefined);

	// Symlinked .pi without factory-knowledge leaves launch/readProjectKnowledge unchanged.
	const realPiDir = join(root, "real-pi-dir");
	mkdirSync(realPiDir, { recursive: true });
	const symProj = join(root, "sym-proj");
	mkdirSync(symProj, { recursive: true });
	symlinkSync(realPiDir, join(symProj, ".pi"));
	assert.equal(readProjectKnowledge(symProj), undefined);

	// Symlinked .pi WITH factory-knowledge still fails closed.
	mkdirSync(join(realPiDir, "factory-knowledge"), { recursive: true });
	writeFileSync(join(realPiDir, "factory-knowledge", "index.json"), JSON.stringify({ version: 1, topics: [] }));
	assert.throws(() => readProjectKnowledge(symProj), /Refusing symlinked \.pi directory for factory knowledge/i);
});

test("readProjectKnowledge validates index and shards and computes deterministic canonical digest", t => {
	const cwd = makeTempProject(t);
	const knowledgeDir = join(cwd, ".pi", "factory-knowledge");
	mkdirSync(join(knowledgeDir, "subsystems"), { recursive: true });
	writeFileSync(join(knowledgeDir, "architecture.md"), "# Architecture\n\nCore invariants.\n", "utf8");
	writeFileSync(join(knowledgeDir, "subsystems", "auth.md"), "# Auth\n\nToken verification.\n", "utf8");
	const indexA = {
		version: 1,
		topics: [
			{ id: "architecture", path: "architecture.md", summary: "System architecture overview" },
			{ id: "auth", path: "subsystems/auth.md" },
		],
	};
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify(indexA, null, 2));

	const loadedA = readProjectKnowledge(cwd);
	assert.ok(loadedA);
	assert.equal(loadedA.snapshot.version, 1);
	assert.match(loadedA.snapshot.digest, /^[0-9a-f]{64}$/);
	assert.deepEqual(loadedA.snapshot.topic_ids, ["architecture", "auth"]);
	assert.equal(loadedA.snapshot.topics.length, 2);
	assert.equal(loadedA.shards.get("architecture.md")?.toString("utf8"), "# Architecture\n\nCore invariants.\n");
	assert.equal(loadedA.shards.get("subsystems/auth.md")?.toString("utf8"), "# Auth\n\nToken verification.\n");

	// Reordered JSON keys and whitespace must yield the exact same canonical digest.
	const indexB = {
		topics: [
			{ summary: "System architecture overview", path: "architecture.md", id: "architecture" },
			{ path: "subsystems/auth.md", id: "auth" },
		],
		version: 1,
	};
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify(indexB));
	const loadedB = readProjectKnowledge(cwd);
	assert.ok(loadedB);
	assert.equal(loadedB.snapshot.digest, loadedA.snapshot.digest);
});

test("readProjectKnowledge fails closed on caps (>32 topics, >64 KiB shard, >1 MiB total), symlinks, and malformed entries", t => {
	// 1. > 32 topics
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		const topics = [];
		for (let i = 0; i < KNOWLEDGE_MAX_TOPICS + 1; i++) {
			const file = `t${i}.md`;
			writeFileSync(join(dir, file), `topic ${i}\n`, "utf8");
			topics.push({ id: `topic-${i}`, path: file });
		}
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, topics }));
		assert.throws(() => readProjectKnowledge(cwd), /exceeds maximum 32/);
	}

	// 2. Shard > 64 KiB
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "big.md"), Buffer.alloc(KNOWLEDGE_MAX_SHARD_BYTES + 1, "a"));
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, topics: [{ id: "big", path: "big.md" }] }));
		assert.throws(() => readProjectKnowledge(cwd), /exceeds maximum 65536 bytes/);
	}

	// 3. Total > 1 MiB (16 * 64 KiB + 1 byte)
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		const topics = [];
		for (let i = 0; i < 16; i++) {
			const file = `s${i}.md`;
			writeFileSync(join(dir, file), Buffer.alloc(KNOWLEDGE_MAX_SHARD_BYTES, "b"));
			topics.push({ id: `s-${i}`, path: file });
		}
		writeFileSync(join(dir, "extra.md"), "x", "utf8");
		topics.push({ id: "extra", path: "extra.md" });
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, topics }));
		assert.throws(() => readProjectKnowledge(cwd), /exceed maximum 1048576 bytes/);
	}

	// 4. Symlinks (directory, index.json, shard)
	{
		const cwd = makeTempProject(t);
		const outside = join(cwd, "outside.md");
		writeFileSync(outside, "secret", "utf8");
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		symlinkSync(outside, join(dir, "linked.md"));
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, topics: [{ id: "linked", path: "linked.md" }] }));
		assert.throws(() => readProjectKnowledge(cwd), /symlink/i);
	}
	{
		const cwd = makeTempProject(t);
		const targetDir = join(cwd, "real-knowledge");
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "index.json"), JSON.stringify({ version: 1, topics: [] }));
		symlinkSync(targetDir, join(cwd, ".pi", "factory-knowledge"));
		assert.throws(() => readProjectKnowledge(cwd), /symlink/i);
	}
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		const realIndex = join(cwd, "real-index.json");
		writeFileSync(realIndex, JSON.stringify({ version: 1, topics: [] }));
		symlinkSync(realIndex, join(dir, "index.json"));
		assert.throws(() => readProjectKnowledge(cwd), /symlink/i);
	}

	// 5. Malformed index / missing index / path traversal / duplicate IDs / bad UTF-8
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		assert.throws(() => readProjectKnowledge(cwd), /missing file/i);
	}
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "index.json"), "{bad json");
		assert.throws(() => readProjectKnowledge(cwd), /invalid JSON/);
	}
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 2, topics: [] }));
		assert.throws(() => readProjectKnowledge(cwd), /unsupported knowledge index version/);
	}
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, topics: [{ id: "a", path: "../escape.md" }] }));
		assert.throws(() => readProjectKnowledge(cwd), /\.\./);
	}
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "a.md"), "a", "utf8");
		writeFileSync(join(dir, "b.md"), "b", "utf8");
		writeFileSync(join(dir, "index.json"), JSON.stringify({
			version: 1,
			topics: [{ id: "Dup", path: "a.md" }, { id: "dup", path: "b.md" }],
		}));
		assert.throws(() => readProjectKnowledge(cwd), /duplicate topic id/i);
	}
	{
		const cwd = makeTempProject(t);
		const dir = join(cwd, ".pi", "factory-knowledge");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "bad.md"), Buffer.from([0xff, 0xfe, 0xfd]));
		writeFileSync(join(dir, "index.json"), JSON.stringify({ version: 1, topics: [{ id: "bad", path: "bad.md" }] }));
		assert.throws(() => readProjectKnowledge(cwd), /malformed UTF-8/i);
	}
});

test("pinFactoryKnowledgeToSession and verifyPinnedFactoryKnowledge detect tampering and parseFactoryKnowledgeSnapshot rejects bad digests", t => {
	const cwd = makeTempProject(t);
	const knowledgeDir = join(cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "v1 content", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md", summary: "Architecture" }],
	}));

	const loaded = readProjectKnowledge(cwd)!;
	assert.doesNotThrow(() => parseFactoryKnowledgeSnapshot(loaded.snapshot));

	const sessionDir = join(cwd, "session");
	mkdirSync(sessionDir, { recursive: true });
	pinFactoryKnowledgeToSession(sessionDir, loaded, false);
	assert.doesNotThrow(() => verifyPinnedFactoryKnowledge(sessionDir, loaded.snapshot));

	// Mutating the checkout after pinning does not affect the session copy
	writeFileSync(join(knowledgeDir, "arch.md"), "v2 content", "utf8");
	assert.doesNotThrow(() => verifyPinnedFactoryKnowledge(sessionDir, loaded.snapshot));

	// Tampering with the session copy fails verification
	writeFileSync(join(sessionDir, "factory-knowledge", "arch.md"), "tampered!", "utf8");
	assert.throws(() => verifyPinnedFactoryKnowledge(sessionDir, loaded.snapshot), /digest mismatch/i);

	// Tampering with snapshot digest fails parseFactoryKnowledgeSnapshot
	assert.throws(
		() => parseFactoryKnowledgeSnapshot({ ...loaded.snapshot, digest: "0".repeat(64) }),
		/digest mismatch/i,
	);
});

test("v11 manifest, worker config, completion, task input, and launch-evidence seam support factory_knowledge and composition", async t => {
	const {
		CONSTRAINTS_VERSION,
		KNOWLEDGE_VERSION,
		LANE_VERSION,
		completionRecord,
		expectedResultVersion,
		parseCompletion,
		parseManifest,
		parseWorkerConfig,
	} = await import("./session-store.ts");
	const { buildTaskInputRecord, parseTaskInput } = await import("./contracts.ts");
	const {
		assertLaunchTimeEvidencePinned,
		resolveLaunchTimeEvidence,
		summarizeLaunchTimeEvidence,
		verifyLaunchTimeEvidenceAtAdmission,
	} = await import("./launch-evidence.ts");

	assert.equal(KNOWLEDGE_VERSION, 11);

	const cwd = makeTempProject(t);
	const knowledgeDir = join(cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "Architecture facts\n", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md" }],
	}));

	const evidence = resolveLaunchTimeEvidence({ cwd, includeLearnedConstraints: false, includeFactoryKnowledge: true });
	assert.ok(evidence.factory_knowledge);
	assert.ok(evidence.factory_knowledge_loaded);
	const summary = summarizeLaunchTimeEvidence(evidence);
	assert.deepEqual(summary.factory_knowledge, {
		digest: evidence.factory_knowledge.digest,
		topic_ids: ["arch"],
	});

	const sessionDir = join(cwd, ".pi", "agent-sessions", "t-v11");
	mkdirSync(sessionDir, { recursive: true });
	pinFactoryKnowledgeToSession(sessionDir, evidence.factory_knowledge_loaded, false);

	const manifestRaw = {
		version: KNOWLEDGE_VERSION,
		factory_knowledge: evidence.factory_knowledge,
		request_form: "graph",
		collaboration_mode: "independent",
		failure_policy: "fail_fast",
		workspace_strategy: "shared_cwd",
		task_id: "t-v11",
		task: "Test v11",
		topology: "graph",
		project_cwd: cwd,
		session_dir: sessionDir,
		workspace_id: "headless",
		coms_project: "boot-t-v11",
		status: "launching",
		phase: "planned",
		token: "tok-1",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		pane_manifest: [
			{
				kind: "command",
				command: "echo",
				args: ["ok"],
				working_directory: cwd,
				node_id: "cmd1",
				persona_name: "command",
				attempt_id: "cmd1.1",
				instance_id: "cmd1",
				expected_model: "command",
				label: "t-v11:cmd1",
				step: 1,
				inbound_edges: [],
				status: "planned",
			},
		],
	};
	const manifest = parseManifest(manifestRaw, "t-v11");
	assert.equal(manifest.version, 11);
	assert.equal(expectedResultVersion(manifest), 11);
	assert.doesNotThrow(() => assertLaunchTimeEvidencePinned({ evidence, manifest, sessionDir }));

	const cfgRaw = {
		version: KNOWLEDGE_VERSION,
		factory_knowledge: evidence.factory_knowledge,
		kind: "command",
		command: "echo",
		args: ["ok"],
		working_directory: cwd,
		task_id: "t-v11",
		token: "tok-1",
		session_dir: sessionDir,
		project_cwd: cwd,
		coms_dir: join(cwd, "coms"),
		coms_project: "boot-t-v11",
		instance_id: "cmd1",
		node_id: "cmd1",
		persona_name: "command",
		attempt_id: "cmd1.1",
		persona: "",
		expected_model: "command",
		tools: [],
		sub_task: "Run echo",
		topology: "graph",
		step: 1,
		inbound_edges: [],
		outbound_edges: [],
		startup_message: "bootstrap-start:tok-1:cmd1",
		ready_timeout_ms: 1000,
		task: "Test v11",
	};
	const cfg = parseWorkerConfig(cfgRaw);
	assert.equal(cfg.version, 11);
	assert.equal(expectedResultVersion(cfg), 11);

	const taskInput = buildTaskInputRecord({
		identity: { run_id: "t-v11", node_id: "cmd1", persona_name: "command", attempt_id: "cmd1.1", instance_id: "cmd1" },
		brief: {
			task: "Test v11",
			goal: "Test v11",
			factory_knowledge: summary.factory_knowledge,
		},
		assignment: { kind: "command", command: "echo", args: ["ok"], working_directory: cwd, sub_task: "Run echo" },
		roster: [{ instance_id: "cmd1", node_id: "cmd1", persona_name: "command", kind: "command", sub_task: "Run echo" }],
	});
	const parsedInput = parseTaskInput(taskInput, { run_id: "t-v11", instance_id: "cmd1", node_id: "cmd1", persona_name: "command", attempt_id: "cmd1.1", kind: "command" });
	assert.doesNotThrow(() => verifyLaunchTimeEvidenceAtAdmission(cfg, parsedInput));

	const comp = completionRecord(cfg, {
		agent_name: "command",
		node_id: "cmd1",
		status: "success",
		summary: "ok",
		command_evidence: {
			version: 1,
			command: "echo",
			args: ["ok"],
			working_directory: cwd,
			exit_code: 0,
			signal: null,
			started_at: new Date().toISOString(),
			finished_at: new Date().toISOString(),
			duration_ms: 1,
			stdout_bytes: 3,
			stderr_bytes: 0,
		},
	}, "not_required", new Date().toISOString());
	assert.equal(comp.version, 11);
	assert.doesNotThrow(() => parseCompletion(comp, { run_id: "t-v11", instance_id: "cmd1", node_id: "cmd1", persona_name: "command", attempt_id: "cmd1.1", kind: "command", command: "echo", args: ["ok"], working_directory: cwd, version: 11 }));

	// Tampered session copy refuses admission
	writeFileSync(join(sessionDir, "factory-knowledge", "arch.md"), "tampered", "utf8");
	assert.throws(() => verifyLaunchTimeEvidenceAtAdmission(cfg, parsedInput), /digest mismatch/i);

	// Older v9 and v8 manifests still read
	assert.ok(CONSTRAINTS_VERSION === 9 && LANE_VERSION === 8);
});

import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyStandaloneTaskInput } from "./node-admission.ts";
import { finishReviewFinalizations } from "./review-loop.ts";
import { KNOWLEDGE_VERSION, readJson } from "./session-store.ts";

const testModel = { provider: "provider", id: "model" };

test("launch pins factory knowledge into session_dir, keeps mid-run edits invisible, and records different digest after edit", async t => {
	const fNoKnowledge = serviceFixture(t, ["first", "second"]);
	const runNoKnowledge = await fNoKnowledge.service.generate({
		topology: "chain",
		task: "No knowledge baseline",
		project_cwd: fNoKnowledge.cwd,
		request_id: "no-knowledge-1",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ node_id: "review", persona: "second", sub_task: "Review" },
		],
	}, testModel);
	assert.equal(runNoKnowledge.version, 2);
	assert.equal(runNoKnowledge.factory_knowledge, undefined);

	const f = serviceFixture(t, ["first", "second"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "Architecture v1\n", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md", summary: "Core architecture" }],
	}));

	const run1 = await f.service.generate({
		topology: "chain",
		task: "With knowledge",
		project_cwd: f.cwd,
		request_id: "with-knowledge-1",
		use_factory_knowledge: true,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ node_id: "review", persona: "second", sub_task: "Review" },
		],
	}, testModel);
	assert.equal(run1.version, KNOWLEDGE_VERSION);
	assert.ok(run1.factory_knowledge);
	assert.deepEqual(run1.factory_knowledge.topic_ids, ["arch"]);

	// Mid-run edit in checkout must not change pinned session copy or break admission
	writeFileSync(join(knowledgeDir, "arch.md"), "Architecture v2\n", "utf8");
	const w1Config = readJson<any>(join(run1.session_dir, "a1-build.config.json"));
	assert.doesNotThrow(() => verifyStandaloneTaskInput(w1Config));

	// A later run after the edit records a different digest
	const run2 = await f.service.generate({
		topology: "chain",
		task: "With knowledge after edit",
		project_cwd: f.cwd,
		request_id: "with-knowledge-2",
		use_factory_knowledge: true,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ node_id: "review", persona: "second", sub_task: "Review" },
		],
	}, testModel);
	assert.equal(run2.version, KNOWLEDGE_VERSION);
	assert.ok(run2.factory_knowledge);
	assert.notEqual(run2.factory_knowledge.digest, run1.factory_knowledge.digest);

	// Tampering with the session copy refuses worker admission
	writeFileSync(join(run1.session_dir, "factory-knowledge", "arch.md"), "Corrupted session copy", "utf8");
	assert.throws(() => verifyStandaloneTaskInput(w1Config), /digest mismatch/i);
});

test("malformed or over-cap knowledge fails launch closed before any Host starts", async t => {
	const f = serviceFixture(t, ["first"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "huge.md"), Buffer.alloc(KNOWLEDGE_MAX_SHARD_BYTES + 1, "z"));
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "huge", path: "huge.md" }],
	}));

	await assert.rejects(
		() => f.service.generate({
			topology: "team",
			task: "Should fail launch closed",
			project_cwd: f.cwd,
			request_id: "fail-closed-knowledge",
			use_factory_knowledge: true,
			agents: [{ node_id: "build", persona: "first", sub_task: "Build" }],
		}, testModel),
		/exceeds maximum 65536 bytes/,
	);
	assert.equal(f.configs.length, 0, "Host must never launch on invalid knowledge");
});

test("knowledge composes with learned constraints, Risk lanes, command nodes, and graph review on v11", async t => {
	const f = serviceFixture(t, ["worker", "reviewer"]);
	mkdirSync(join(f.cwd, ".pi", "factory-knowledge"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "factory-knowledge", "invariants.md"), "Never break invariants.\n", "utf8");
	writeFileSync(join(f.cwd, ".pi", "factory-knowledge", "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "invariants", path: "invariants.md" }],
	}));
	writeFileSync(join(f.cwd, ".pi", "constraints.json"), JSON.stringify({
		version: 1,
		constraints: [
			{ id: "c-1", text: "Keep tests green", provenance: { note: "human" }, status: "active" },
		],
	}));
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: { contained: ["src/**"], closed: ["bootstrap/**"] },
	}));

	const run = await f.service.generate({
		topology: "graph",
		task: "Composed v11 graph run",
		project_cwd: f.cwd,
		request_id: "composed-v11",
		use_learned_constraints: true,
		use_factory_knowledge: true,
		agents: [
			{ node_id: "impl", persona: "worker", sub_task: "Implement", write_paths: ["src/a.ts"] },
			{ node_id: "check", kind: "command", command: "echo", args: ["ok"], depends_on: ["impl"], sub_task: "Check" },
			{
				node_id: "rev",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["check"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "impl", max_revisions: 1 },
				output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "reject"] } } },
			},
		],
	}, testModel);

	assert.equal(run.version, KNOWLEDGE_VERSION);
	assert.ok(run.factory_knowledge);
	assert.ok(run.learned_constraints);
	assert.ok(run.lanes);
	assert.ok(run.review_plan);

	const implCfg = readJson<any>(join(run.session_dir, "a1-impl.config.json"));
	const cmdCfg = readJson<any>(join(run.session_dir, "a2-check.config.json"));
	assert.equal(implCfg.version, KNOWLEDGE_VERSION);
	assert.equal(cmdCfg.version, KNOWLEDGE_VERSION);
	assert.doesNotThrow(() => verifyStandaloneTaskInput(implCfg));
	assert.doesNotThrow(() => verifyStandaloneTaskInput(cmdCfg));
	assert.doesNotThrow(() => finishReviewFinalizations(run.session_dir, run.task_id, run.review_plan!, "graph", KNOWLEDGE_VERSION));
});

test("readBoundedInput kind=knowledge serves only pinned session-copy slices, rejects unknown topics and live checkout edits", async t => {
	const f = serviceFixture(t, ["worker"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	const shardText = "Line 1: architecture invariants.\nLine 2: subsystem boundaries.\n";
	writeFileSync(join(knowledgeDir, "arch.md"), shardText, "utf8");
	writeFileSync(join(knowledgeDir, "empty.md"), "", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [
			{ id: "arch", path: "arch.md", summary: "Architecture" },
			{ id: "empty", path: "empty.md" },
		],
	}));

	const run = await f.service.generate({
		topology: "team",
		task: "Read pinned knowledge",
		project_cwd: f.cwd,
		request_id: "read-knowledge-1",
		use_factory_knowledge: true,
		agents: [{ node_id: "build", persona: "worker", sub_task: "Build" }],
	}, testModel);
	const cfg = readJson<any>(join(run.session_dir, "a1-build.config.json"));

	// Edit and delete live checkout shards after launch: must never affect pinned reads.
	writeFileSync(join(knowledgeDir, "arch.md"), "LIVE CHECKOUT EDIT SHOULD NEVER BE READ\n", "utf8");
	rmSync(join(knowledgeDir, "empty.md"));

	const firstSlice = readBoundedInput({ config: cfg, kind: "knowledge", topic: "arch", offset: 0, max_bytes: 16 });
	assert.equal(firstSlice.text, shardText.slice(0, 16));
	assert.equal(firstSlice.truncated, true);
	assert.equal(firstSlice.totalBytes, Buffer.byteLength(shardText, "utf8"));

	const secondSlice = readBoundedInput({ config: cfg, kind: "knowledge", topic: "arch", offset: firstSlice.next_offset, max_bytes: 1024 });
	assert.equal(firstSlice.text + secondSlice.text, shardText);
	assert.equal(secondSlice.truncated, false);

	// Empty shard succeeds with 0 bytes, distinct from unknown topic error.
	const emptySlice = readBoundedInput({ config: cfg, kind: "knowledge", topic: "empty" });
	assert.equal(emptySlice.text, "");
	assert.equal(emptySlice.totalBytes, 0);

	// Unknown topic or missing topic fails clearly.
	assert.throws(() => readBoundedInput({ config: cfg, kind: "knowledge", topic: "nonexistent" }), /Unknown knowledge topic/i);
	assert.throws(() => readBoundedInput({ config: cfg, kind: "knowledge" }), /topic is required/i);

	// Absent knowledge fails clearly.
	const noKnowledgeCfg = { ...cfg, factory_knowledge: undefined };
	assert.throws(() => readBoundedInput({ config: noKnowledgeCfg, kind: "knowledge", topic: "arch" }), /No factory knowledge/i);
});

test("formatAuthoritativeBriefWithMeta includes a <=512B topic-ID directory line and activates bootstrap_read_input only when pinned knowledge is non-empty", async t => {
	const f = serviceFixture(t, ["worker"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	const topics = Array.from({ length: 32 }, (_, idx) => ({
		id: `subsystem-${String(idx + 1).padStart(2, "0")}-${"x".repeat(60)}`,
		path: `topic-${idx + 1}.md`,
	}));
	for (const topic of topics) {
		writeFileSync(join(knowledgeDir, topic.path), `SECRET_SHARD_CONTENT_${topic.id}\n`, "utf8");
	}
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({ version: 1, topics }));

	const run = await f.service.generate({
		topology: "team",
		task: "Short task",
		project_cwd: f.cwd,
		request_id: "brief-dir-1",
		collaboration_mode: "independent",
		use_factory_knowledge: true,
		agents: [{ node_id: "scout", persona: "worker", sub_task: "Scout repo" }],
	}, testModel);
	const cfg = readJson<any>(join(run.session_dir, "a1-scout.config.json"));

	const withKnowledge = formatAuthoritativeBriefWithMeta(cfg);
	assert.equal(withKnowledge.readInputActive, true, "root node must activate bootstrap_read_input when pinned knowledge is non-empty");
	assert.doesNotMatch(withKnowledge.text, /SECRET_SHARD_CONTENT/, "brief must never include shard content");
	const dirLines = withKnowledge.text.split("\n").filter(line => line.startsWith("Factory knowledge topics"));
	assert.equal(dirLines.length, 1, "shared brief must carry exactly one topic-ID directory line");
	assert.ok(Buffer.byteLength(dirLines[0]!, "utf8") <= 512, `directory line (${Buffer.byteLength(dirLines[0]!, "utf8")}B) must stay <= 512B`);
	assert.match(dirLines[0]!, /bootstrap_read_input\(\{\s*kind:\s*"knowledge",\s*topic:/);
	assert.match(dirLines[0]!, /\(\+\d+ more\)/);

	const emptyKnowledgeCfg = {
		...cfg,
		factory_knowledge: {
			version: 1 as const,
			digest: "0".repeat(64),
			topic_ids: [],
			topics: [],
		},
	};
	const withEmpty = formatAuthoritativeBriefWithMeta(emptyKnowledgeCfg);
	assert.equal(withEmpty.readInputActive, false, "empty pinned knowledge must not activate bootstrap_read_input on isolated root");
	assert.doesNotMatch(withEmpty.text, /Factory knowledge topics/);

	const withoutKnowledge = formatAuthoritativeBriefWithMeta({ ...cfg, factory_knowledge: undefined });
	assert.equal(withoutKnowledge.readInputActive, false, "absent knowledge must not activate bootstrap_read_input on isolated root");
	assert.doesNotMatch(withoutKnowledge.text, /Factory knowledge topics/);
});

test("formatAuthoritativeBriefWithMeta retrievalChannel=file points delegates at pinned session index without bootstrap_read_input", async t => {
	const f = serviceFixture(t, ["worker"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "SECRET_DELEGATE_SHARD_TEXT\n", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({ version: 1, topics: [{ id: "arch", path: "arch.md" }] }));

	const run = await f.service.generate({
		topology: "team",
		task: "A".repeat(4000),
		project_cwd: f.cwd,
		request_id: "brief-delegate-1",
		collaboration_mode: "independent",
		use_factory_knowledge: true,
		agents: [{ node_id: "scout", persona: "worker", sub_task: "Scout repo" }],
	}, testModel);
	const cfg = readJson<any>(join(run.session_dir, "a1-scout.config.json"));

	const delegateBrief = formatAuthoritativeBriefWithMeta(cfg, undefined, undefined, { retrievalChannel: "file" });
	assert.doesNotMatch(delegateBrief.text, /bootstrap_read_input/, "delegate brief must not advertise unavailable bootstrap_read_input");
	assert.doesNotMatch(delegateBrief.text, /SECRET_DELEGATE_SHARD_TEXT/, "delegate brief must never include shard content");
	assert.doesNotMatch(delegateBrief.text, /\.pi\/factory-knowledge/, "delegate brief must never point at live .pi/factory-knowledge");
	const expectedPinnedIndex = join(run.session_dir, "factory-knowledge", "index.json");
	const dirLines = delegateBrief.text.split("\n").filter(line => line.startsWith("Factory knowledge topics"));
	assert.equal(dirLines.length, 1);
	assert.ok(Buffer.byteLength(dirLines[0]!, "utf8") <= 512);
	assert.ok(dirLines[0]!.includes(expectedPinnedIndex), `expected pinned index path ${expectedPinnedIndex} in ${dirLines[0]}`);
	assert.ok(dirLines[0]!.includes("arch"));
	assert.match(delegateBrief.text, /\[Truncated\. Retrieve full input from the read-only task input file\.\]/);

	// Even with an unusually long session_dir path, the directory line stays <= 512 UTF-8 bytes.
	const longSessionCfg = { ...cfg, session_dir: `/tmp/${"deep-dir/".repeat(55)}session` };
	const longBrief = formatAuthoritativeBriefWithMeta(longSessionCfg, undefined, undefined, { retrievalChannel: "file" });
	const longDirLines = longBrief.text.split("\n").filter(line => line.startsWith("Factory knowledge topics"));
	assert.equal(longDirLines.length, 1);
	assert.ok(Buffer.byteLength(longDirLines[0]!, "utf8") <= 512, `long-path directory line (${Buffer.byteLength(longDirLines[0]!, "utf8")}B) must stay <= 512B`);
	assert.doesNotMatch(longBrief.text, /bootstrap_read_input/);
});

test("direct runs without use_factory_knowledge ignore .pi/factory-knowledge (even if invalid) and preserve baseline version/fingerprint", async t => {
	const f = serviceFixture(t, ["first"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "huge.md"), Buffer.alloc(KNOWLEDGE_MAX_SHARD_BYTES + 1, "z"));
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "huge", path: "huge.md" }],
	}));

	const plan = f.service.plan({
		topology: "team",
		task: "Direct run without opt-in",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "first", sub_task: "Build" }],
	}, testModel);
	assert.equal(plan.factory_knowledge, undefined);

	const run = await f.service.generate({
		topology: "team",
		task: "Direct run without opt-in",
		project_cwd: f.cwd,
		request_id: "direct-no-knowledge",
		agents: [{ node_id: "build", persona: "first", sub_task: "Build" }],
	}, testModel);
	assert.equal(run.version, 2);
	assert.equal(run.factory_knowledge, undefined);
});

test("reporting surfaces factory_knowledge summary in plan preview, report digest, and markdown report", async t => {
	const { buildMarkdownReport, formatPlan, formatReportDigest } = await import("./reporting.ts");
	const f = serviceFixture(t, ["worker"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "Architecture\n", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md" }],
	}));

	const plan = f.service.plan({
		topology: "team",
		task: "Plan with knowledge",
		project_cwd: f.cwd,
		use_factory_knowledge: true,
		agents: [{ node_id: "build", persona: "worker", sub_task: "Build" }],
	}, testModel);
	assert.ok(plan.factory_knowledge);
	const renderedPlan = formatPlan(plan);
	assert.match(renderedPlan, new RegExp(`factory_knowledge: digest ${plan.factory_knowledge.digest}; topics \\(1\\): arch`));

	const digestText = formatReportDigest([], { factoryKnowledge: plan.factory_knowledge });
	assert.match(digestText, new RegExp(`Factory knowledge: digest ${plan.factory_knowledge.digest}; topics \\(1\\): arch`));

	const md = buildMarkdownReport([], undefined, undefined, undefined, undefined, plan.factory_knowledge);
	assert.match(md, new RegExp(`Factory knowledge: digest ${plan.factory_knowledge.digest}; topics \\(1\\): arch`));
});

test("pinFactoryKnowledgeToSession failure inside launch rollback records failed manifest and abort marker", async t => {
	const f = serviceFixture(t, ["worker"]);
	const knowledgeDir = join(f.cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "Architecture\n", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md" }],
	}));
	writeFileSync(join(f.cwd, ".pi", "agents", "worker.md"), "---\nname: worker\ntools: read\nthinking: low\n---\nWork.\n");
	const definition = f.service.prepareDefinition({
		topology: "chain",
		task: "Trigger pinning failure inside rollback",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "worker", sub_task: "Build" }],
	}, testModel);
	const taskId = "rollback-pin-fail-task";
	const blockedSessionDir = join(f.cwd, ".pi", "agent-sessions", taskId);
	const manifest = await f.service.launchFromDefinition({
		definition,
		submittedBrief: "Trigger pinning failure inside rollback",
		reserveAttempt: () => {
			mkdirSync(blockedSessionDir, { recursive: true });
			// Pre-create a regular file at factory-knowledge so pinning fails inside the rollback try block.
			writeFileSync(join(blockedSessionDir, "factory-knowledge"), "not a directory", "utf8");
			return {
				request_id: "fac-req-pin-fail",
				task_id: taskId,
				factory_managed: {
					version: 1 as const,
					factory_id: "fac-pin-fail",
					factory_name: "pin-fail",
					input_id: "in-1",
					attempt_id: "att-1",
					request_id: "fac-req-pin-fail",
					bound_version: "v1" as const,
					canonical_checkout: f.cwd,
					checkout_key: "dev:1:ino:1",
					state_db_path: join(f.cwd, ".pi", "factory.db"),
					coord_db_path: join(f.cwd, ".pi", "coord.db"),
				},
			};
		},
		beforeRelease: () => ({ release_nonce: "nonce-1" }),
	});
	assert.equal(manifest.status, "error");
	assert.equal(manifest.phase, "failed");
	assert.ok(readJson<any>(join(blockedSessionDir, "abort.json")));
});
