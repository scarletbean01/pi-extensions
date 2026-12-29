/** Shared helpers for Factory parallel model-ladder deterministic tests. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type test from "node:test";
import { createManagerAuthority, factoryOperations } from "../../factory/operations.ts";
import { handoffOfferPath } from "../handoff.ts";
import { atomicJson, readJson, readyPath, type WorkerConfig } from "../session-store.ts";
import { serviceFixture, type workerFromConfig } from "./chain-fixture.ts";

export const FACTORY_LADDER_SESSION_MODEL = {
	provider: "test-provider",
	id: "strong-model",
	thinkingLevel: "high" as const,
};
export const DEAD_PID = 2 ** 22 + 54445;

export function writeProjectConfig(cwd: string, config: unknown) {
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(config, null, 2));
}

export function writeProjectFile(cwd: string, rel: string, content: string) {
	const full = join(cwd, rel);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, content);
}

export function makeModelOverrides(modelSpec: string) {
	const [provider, id] = modelSpec.split("/", 2);
	return {
		model: { provider, id },
		tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
	};
}

export function markExitedReady(cfg: WorkerConfig, instanceId = cfg.instance_id, model = cfg.expected_model, pid = DEAD_PID) {
	const existing = existsSync(readyPath(cfg.session_dir, instanceId))
		? readJson<Record<string, unknown>>(readyPath(cfg.session_dir, instanceId))
		: undefined;
	const next: Record<string, unknown> = {
		...(existing ?? {
			task_id: cfg.task_id,
			token: cfg.token,
			instance_id: instanceId,
			name: instanceId,
			session_id: `session-${instanceId}`,
			endpoint: "/tmp/fake-coms",
			model,
			steering: 1,
		}),
		pid,
	};
	if (pid === DEAD_PID) delete next.start_time;
	atomicJson(readyPath(cfg.session_dir, instanceId), next);
}

export function markAliveReady(cfg: WorkerConfig, instanceId = cfg.instance_id, model = cfg.expected_model) {
	markExitedReady(cfg, instanceId, model, process.pid);
}

export function ageProgressHeartbeat(sessionDir: string, instanceId: string, ageMs = 60_000) {
	const file = join(sessionDir, `${instanceId}.progress.json`);
	if (!existsSync(file)) return;
	const prog = readJson<Record<string, unknown>>(file);
	const old = Date.now() - ageMs;
	atomicJson(file, { ...prog, updated_at: old, ...(typeof prog.started_at === "number" ? { started_at: Math.min(prog.started_at, old) } : {}) });
}

function checkoutRegistryPath(projectCwd: string): string {
	const obsDir = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	if (!obsDir) {
		throw new Error("PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR must be set before reading checkout observation leases");
	}
	const realCheckout = realpathSync(resolve(projectCwd));
	const info = statSync(realCheckout, { bigint: true });
	const key = createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex");
	return join(obsDir, `${key}.json`);
}

export function registryLeases(projectCwd: string): Array<Record<string, unknown>> {
	const regPath = checkoutRegistryPath(projectCwd);
	if (!existsSync(regPath)) return [];
	return readJson<Array<Record<string, unknown>>>(regPath);
}

export function markLeaseExited(projectCwd: string, sessionDir: string, instanceId: string) {
	const regPath = checkoutRegistryPath(projectCwd);
	if (!existsSync(regPath)) return;
	const leases = readJson<Array<Record<string, unknown>>>(regPath);
	const updated = leases.map(l => {
		if (l.session_dir !== sessionDir || l.instance_id !== instanceId) return l;
		const copy = { ...l, pid: DEAD_PID };
		delete copy.start_time;
		return copy;
	});
	atomicJson(regPath, updated);
}

export function wakeFrom(sender: ReturnType<typeof workerFromConfig>, targetInstanceId: string) {
	const msg = sender.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${targetInstanceId}`);
	assert.ok(msg, `expected coms_send from ${sender.config.instance_id} to ${targetInstanceId}`);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${sender.config.instance_id}` },
			content: msg.params.prompt,
		},
	};
}

export function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }) {
	const offerPath = handoffOfferPath(sessionDir, succAttemptId, prevInstanceId);
	assert.ok(existsSync(offerPath), `expected succession offer at ${offerPath}`);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${prevInstanceId}` },
			content: [
				`bootstrap-handoff:${taskToken}:${prevInstanceId}`,
				`handoff-id: ${record.handoff_id}`,
				`input-digest: ${record.input_digest}`,
				`destination: ${succAttemptId}`,
			].join("\n"),
		},
	};
}

export function makeFactoryParallelFixture(t: test.TestContext) {
	const base = serviceFixture(t, ["helper"]);
	const agentDir = join(base.home, ".pi", "agent");
	const agentsDir = join(base.cwd, ".pi", "agents");
	const coms = join(base.cwd, "extensions", "coms.ts");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			m1: { model: "test-provider/cheap", thinking: "low" },
			m2: { model: "test-provider/strong", thinking: "high" },
			rev: { model: "test-provider/helper", thinking: "medium" },
		},
	}, null, 2));
	writeFileSync(join(agentsDir, "builder.md"), [
		"---",
		"name: builder",
		"description: Parallel ladder builder",
		"tools: read, bash, edit, write",
		"models: m1 x1, m2 x1",
		"---",
		"Build only inside your declared write paths.",
		"",
	].join("\n"));
	writeFileSync(join(agentsDir, "reviewer.md"), [
		"---",
		"name: reviewer",
		"description: Review loop gate",
		"tools: read, bash",
		"model: rev",
		"---",
		"Review the builder attempt strictly.",
		"",
	].join("\n"));
	writeFileSync(join(agentsDir, "joiner.md"), [
		"---",
		"name: joiner",
		"description: Downstream join",
		"tools: read, bash",
		"model: rev",
		"---",
		"Synthesize settled loop outcomes.",
		"",
	].join("\n"));
	writeProjectFile(base.cwd, "src/a/mod.ts", "export const a = 0;\n");
	writeProjectFile(base.cwd, "src/b/mod.ts", "export const b = 0;\n");
	const dbPath = join(base.root, "factories.sqlite");
	const coordinationPath = join(base.root, "coord.sqlite");
	const factory = factoryOperations(dbPath, base.service, { coordinationPath });
	return { ...base, agentDir, agentsDir, coms, dbPath, coordinationPath, factory };
}

export function parallelLoopDraft(cwd: string, coms: string, writeScopeMode?: "warning_only" | "blocking") {
	return {
		topology: "graph" as const,
		task: "Factory parallel review loops",
		project_cwd: cwd,
		coms_extension: coms,
		...(writeScopeMode ? { write_scope_mode: writeScopeMode } : {}),
		agents: [
			{ node_id: "build_a", persona: "builder", write_paths: ["src/a/**"], required_checks: ["check_a"], sub_task: "Build A" },
			{ node_id: "review_a", persona: "reviewer", depends_on: ["build_a"], sub_task: "Review A", decision: { on_reject: "build_a", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "build_b", persona: "builder", write_paths: ["src/b/**"], required_checks: ["check_b"], sub_task: "Build B" },
			{ node_id: "review_b", persona: "reviewer", depends_on: ["build_b"], sub_task: "Review B", decision: { on_reject: "build_b", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "join", persona: "joiner", depends_on: ["review_a", "review_b"], join_policy: "all_success" as const, sub_task: "Join both loops" },
		],
	};
}

export async function publishAndLaunch(
	f: ReturnType<typeof makeFactoryParallelFixture>,
	params: {
		name: string;
		draft: Record<string, unknown>;
		reference: string;
		brief: string;
		authority?: ReturnType<typeof createManagerAuthority>;
	},
) {
	const pub = f.factory({
		action: "publish",
		name: params.name,
		sessionModel: FACTORY_LADDER_SESSION_MODEL,
		draft: params.draft,
	});
	const auth = params.authority ?? createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: params.reference, brief: params.brief });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	return { pub, auth, inp, launch };
}
