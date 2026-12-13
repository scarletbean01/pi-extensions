import assert from "node:assert/strict";
import test from "node:test";
import { planDecisions, validateGraphLimits } from "./decisions.ts";
import type { NodeRunnerCapabilities } from "./node-runner-contract.ts";
import type { GenerateRequest, PlannedNode } from "./planning.ts";
import { launched } from "./test-support/chain-fixture.ts";
import { resolveNodeSteerability } from "./steering.ts";
import { limitedDelegateAdapter, alternateRunnerAdapter } from "./test-support/delegate-adapter.ts";

const alternate = () => alternateRunnerAdapter.capabilities;
const limited = () => limitedDelegateAdapter.capabilities;

test("steering eligibility follows the adapter even when the node kind is command", () => {
	const run = { status: "applied", phase: "running", run_cancelled: false, outcome_terminal: false } as const;
	const node = { node_id: "node", instance_id: "instance", kind: "command", execution: "waiting" } as const;
	assert.equal(resolveNodeSteerability(run, node, { resolveCapabilities: limited }).steerable, false);
	assert.deepEqual(resolveNodeSteerability(run, node, { resolveCapabilities: alternate }), { steerable: true, mode: "waiting" });
});

const limits = validateGraphLimits("test", undefined);
function decisionPlan(decision: GenerateRequest["agents"][number]["decision"], resolveCapabilities: (node: PlannedNode) => NodeRunnerCapabilities) {
	const nodes: PlannedNode[] = [
		{ kind: "command", node_id: "build", persona: "build", sub_task: "Build", inbound_edges: [] },
		{ kind: "command", node_id: "review", persona: "review", sub_task: "Review", inbound_edges: ["build"] },
	];
	return planDecisions({ topology: "graph", task: "Test", project_cwd: "/", agents: [{ node_id: "review", decision }] }, nodes, limits, limits, resolveCapabilities);
}

test("decision exit-code mapping follows the adapter completion channel", () => {
	const decision = { on_reject: "build", reject_exit_codes: [2] };
	assert.throws(() => decisionPlan(decision, () => ({ ...alternate(), completion_channel: "stdout_stream" })), /reject_exit_codes is only supported/);
	assert.deepEqual(decisionPlan(decision, alternate)?.decisions.get("review")?.reject_exit_codes, [2]);
});

test("structured review follows the adapter capability", () => {
	const decision = { on_reject: "build", structured_review: true };
	assert.throws(() => decisionPlan(decision, () => ({ ...alternate(), structured_review: false })), /structured_review is only supported/);
	assert.equal(decisionPlan(decision, alternate)?.decisions.get("review")?.structured_review, true);
});

test("fallback requires persona fallback support on both reviewer and revision target", () => {
	const decision = { on_reject: "build", structured_review: true, fallback: { persona: "backup" } };
	for (const [nodeId, reason] of [["review", /fallback is only supported/], ["build", /fallback target build cannot/]] as const) {
		const resolve = (node: { node_id: string }) => ({ ...alternate(), persona_fallback: node.node_id !== nodeId });
		assert.throws(() => decisionPlan(decision, resolve), reason);
	}
	assert.deepEqual(decisionPlan(decision, alternate)?.decisions.get("review")?.fallback, { persona: "backup" });
});

test("recovery can use direct Coms without a dispatcher wake tool only when the adapter supports it", async t => {
	const f = await launched(t);
	await f.first.complete({ status: "success", summary: "Built", detail: "" });
	const request = { action: "retry_delivery", agent: "n2" } as const;
	const refused = await f.service.recover(f.run.task_id, request, { resolveCapabilities: limited });
	assert.match(refused.refused ?? "", /no way to attempt a Coms wake-up/);
	const attempted = await f.service.recover(f.run.task_id, request, { resolveCapabilities: alternate });
	assert.equal(attempted.refused, undefined);
	assert.equal(attempted.delivery?.attempt, 1);
});

test("recovery only attempts pane wake for a host-terminal adapter that supports it", async t => {
	const f = await launched(t);
	await f.first.complete({ status: "success", summary: "Built", detail: "" });
	let paneCalls = 0;
	const deps = {
		senderSession: "dispatcher",
		wake: async () => { throw new Error("coms: unreachable: socket missing"); },
		paneWake: async () => { paneCalls++; return { outcome: "sent" as const, pane_id: "pane", handoff_id: "handoff", line: "wake" }; },
	};
	const request = { action: "retry_delivery", agent: "n2" } as const;
	for (const caps of [alternate(), { ...alternate(), pane_wake: true }, { ...alternate(), launch_mode: "host_terminal" as const }]) {
		const skipped = await f.service.recover(f.run.task_id, request, { ...deps, resolveCapabilities: () => caps });
		assert.equal(skipped.delivery?.transport, "skipped");
	}
	assert.equal(paneCalls, 0);
	const sent = await f.service.recover(f.run.task_id, request, { ...deps, resolveCapabilities: () => ({ ...alternate(), launch_mode: "host_terminal", pane_wake: true }) });
	assert.equal(sent.delivery?.transport, "pane_fallback");
	assert.equal(paneCalls, 1);
});
