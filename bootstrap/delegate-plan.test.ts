import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAgents, preparePlan, type RequestedAgent } from "./planning.ts";
import { limitedDelegateAdapter } from "./test-support/delegate-adapter.ts";

const config = { harness: "claude", model: "example", effort: "high" };
const deps = { env: {}, home: "/", execPath: process.execPath, extensionDir: process.cwd(), checkHostAvailable: () => {} };
const assignment = { node_id: "external", kind: "delegate", sub_task: "Review documentation", delegate: config };

test("a delegate plan loads without a persona and normalizes scoped, fresh, and 600 defaults", () => {
	const [node] = normalizeAgents("graph", [assignment]);
	assert.equal(node.kind, "delegate");
	assert.deepEqual(node.delegate, { ...config, permission_posture: "scoped", revision: "fresh", inactivity_s: 600 });
});

test("delegate inactivity stays within the Node timer range", () => {
	const plan = (inactivity_s: number) => [{ ...assignment, delegate: { ...config, inactivity_s } }];
	assert.equal(normalizeAgents("graph", plan(2_147_483))[0].delegate?.inactivity_s, 2_147_483);
	assert.throws(() => normalizeAgents("graph", plan(2_147_484)), /inactivity_s.*2147483/);
});

for (const [label, patch, reason] of [
	["intervention", { intervention: { choices: [] } }, /direction_requests/],
	["hierarchical parent", { delegation: {} }, /leaf-only/],
	["bypass with pass-through credentials", { delegate: { ...config, permission_posture: "bypass", passthrough_env: ["EXAMPLE_TOKEN"] } }, /bypass_with_passthrough_env/],
] satisfies [string, Partial<RequestedAgent>, RegExp][]) {
	test(`delegate plan rejects ${label} with a named reason`, () => {
		assert.throws(() => normalizeAgents("graph", [{ ...assignment, ...patch }], undefined, { source: "plan_file" }), reason);
	});
}

const capabilities = { claude: limitedDelegateAdapter.capabilities, codex: limitedDelegateAdapter.capabilities };

for (const [label, patch, steeringTargets, reason] of [
	["decision without schema output", { decision: { on_reject: "draft" } }, [], /native_schema_output/],
	["unsupported resume", { delegate: { ...config, revision: "resume" } }, [], /resumable_session/],
	["unsupported steering", {}, ["EXTERNAL"], /steering_notes/],
] as const) {
	test(`delegate plan rejects ${label} according to the selected adapter's capabilities`, () => {
		const plan = [{ ...assignment, ...patch }];
		assert.doesNotThrow(() => normalizeAgents("graph", plan, undefined, { steeringTargets }));
		assert.throws(() => normalizeAgents("graph", plan, undefined, { capabilities, steeringTargets }), reason);
	});
}

test("launch preparation fails closed rather than treating a delegate as an agent", () => {
	assert.throws(() => preparePlan(deps, {
		topology: "graph", project_cwd: process.cwd(), task: "Review docs", agents: [assignment],
	}, undefined, false), /delegate runtime is not registered/);
});

for (const [field, value] of [["args", ["untrusted"]], ["extra_flags", ["untrusted"]], ["passthrough_env", ["EXAMPLE_TOKEN"]]] as const) {
	test(`standalone dispatcher planning rejects delegate.${field}`, () => {
		const plan = [{ ...assignment, delegate: { ...config, [field]: value } }];
		assert.throws(() => normalizeAgents("graph", plan), /delegate_dispatcher_setting/);
		const [node] = normalizeAgents("graph", plan, undefined, { source: "plan_file" });
		assert.deepEqual(node.delegate?.[field], value);
		assert.throws(() => preparePlan(deps, {
			topology: "graph", project_cwd: process.cwd(), task: "Review docs", agents: [{ ...assignment, delegate: { ...config, [field]: value } }],
		}, undefined, false), /delegate_dispatcher_setting/);
	});
}
