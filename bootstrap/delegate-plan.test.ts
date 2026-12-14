import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
import { FAILURE_POLICIES, WORKSPACE_STRATEGY } from "./ownership.ts";
import { normalizeAgents, prepareFromRetainedDefinition, preparePlan, type RequestedAgent, type RetainedFactoryDefinition } from "./planning.ts";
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

test("launch preparation runs Codex preflight and rejects missing executable or credentials before spending an attempt", () => {
	const codexAssignment = { ...assignment, delegate: { harness: "codex" as const, model: "example", effort: "high" } };
	assert.throws(() => preparePlan({
		...deps,
		preflightDelegate: harness => {
			assert.equal(harness, "codex");
			return { ok: false, errorClass: "configuration", reason: "Codex CLI executable \"codex\" not found on PATH" };
		},
	}, {
		topology: "graph", project_cwd: process.cwd(), task: "Review docs", agents: [codexAssignment],
	}, undefined, false), /\[configuration\].*not found/i);

	assert.throws(() => preparePlan({
		...deps,
		preflightDelegate: () => ({ ok: false, errorClass: "configuration", reason: "Codex CLI credentials unavailable (set CODEX_API_KEY or OPENAI_API_KEY)" }),
	}, {
		topology: "graph", project_cwd: process.cwd(), task: "Review docs", agents: [codexAssignment],
	}, undefined, false), /\[configuration\].*credentials/i);
});

test("launch preparation runs Claude preflight and rejects missing executable or credentials before spending an attempt", () => {
	assert.throws(() => preparePlan({
		...deps,
		preflightDelegate: () => ({ ok: false, errorClass: "configuration", reason: "Claude Code executable \"claude\" not found on PATH" }),
	}, {
		topology: "graph", project_cwd: process.cwd(), task: "Review docs", agents: [assignment],
	}, undefined, false), /\[configuration\].*not found/i);

	assert.throws(() => preparePlan({
		...deps,
		preflightDelegate: () => ({ ok: false, errorClass: "configuration", reason: "Claude Code credentials unavailable under --bare" }),
	}, {
		topology: "graph", project_cwd: process.cwd(), task: "Review docs", agents: [assignment],
	}, undefined, false), /\[configuration\].*credentials/i);
});

test("delegate plan rejects required_checks on node or output_contract with a named capability reason", () => {
	assert.throws(
		() => normalizeAgents("graph", [{ ...assignment, required_checks: ["tests"] }]),
		/verification_evidence.*required_checks/i,
	);
	assert.throws(
		() => normalizeAgents("graph", [{ ...assignment, output_contract: { required_checks: ["lint"] } }]),
		/verification_evidence.*required_checks/i,
	);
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

function makeRetainedDelegateDefinition(nodeOverrides: Partial<RetainedFactoryDefinition["agents"][number]["node"]> = {}): RetainedFactoryDefinition {
	const cwd = realpathSync(process.cwd());
	return {
		topology: "graph",
		request_form: "nodes",
		workspace_strategy: WORKSPACE_STRATEGY,
		project_cwd: cwd,
		task: "Review docs",
		goal: "Verify documentation quality",
		acceptance_criteria: undefined,
		constraints: undefined,
		collaboration_mode: "independent",
		failure_policy: FAILURE_POLICIES[0],
		coms_extension: "none",
		cleanup: "on_success",
		cleanup_settle_ms: 0,
		ready_timeout_ms: 5000,
		task_timeout_ms: null,
		dependency_wait_timeout_ms: 5000,
		liveness_timeout_ms: 5000,
		cancel_grace_ms: 1000,
		max_total_attempts: 4,
		max_total_attempts_source: "default",
		agents: [{
			node: {
				node_id: "external",
				persona: "delegate",
				kind: "delegate",
				sub_task: "Review documentation",
				inbound_edges: [],
				delegate: {
					harness: "claude",
					model: "example",
					effort: "high",
					permission_posture: "scoped",
					revision: "fresh",
					inactivity_s: 600,
				},
				...nodeOverrides,
			},
			resolved_model: "",
			resolved_thinking: "",
			resolved_skills: [],
			resolved_extensions: [],
			resolved_context_files: true,
			persona_source: "builtin",
		}],
	};
}

test("retained Factory definition rejects delegate required_checks with [verification_evidence]", () => {
	assert.throws(
		() => prepareFromRetainedDefinition(deps, makeRetainedDelegateDefinition({ required_checks: ["tests"] })),
		/verification_evidence.*required_checks/i,
	);
	assert.throws(
		() => prepareFromRetainedDefinition(deps, makeRetainedDelegateDefinition({ output_contract: { required_checks: ["lint"] } })),
		/verification_evidence.*required_checks/i,
	);
});

test("retained Factory definition runs Claude preflight and rejects failure with [configuration]", () => {
	assert.throws(
		() => prepareFromRetainedDefinition({
			...deps,
			preflightDelegate: () => ({ ok: false, errorClass: "configuration", reason: "Claude Code executable \"claude\" not found on PATH" }),
		}, makeRetainedDelegateDefinition()),
		/\[configuration\].*not found/i,
	);
});

test("retained Factory definition runs Codex preflight and rejects required_checks with [verification_evidence]", () => {
	const codexDelegate = {
		harness: "codex" as const,
		model: "example",
		effort: "high",
		permission_posture: "scoped" as const,
		revision: "fresh" as const,
		inactivity_s: 600,
	};
	assert.throws(
		() => prepareFromRetainedDefinition(deps, makeRetainedDelegateDefinition({ delegate: codexDelegate, required_checks: ["tests"] })),
		/verification_evidence.*required_checks/i,
	);
	assert.throws(
		() => prepareFromRetainedDefinition(deps, makeRetainedDelegateDefinition({ delegate: codexDelegate, output_contract: { required_checks: ["lint"] } })),
		/verification_evidence.*required_checks/i,
	);
	assert.throws(
		() => prepareFromRetainedDefinition({
			...deps,
			preflightDelegate: harness => {
				assert.equal(harness, "codex");
				return { ok: false, errorClass: "configuration", reason: "Codex CLI credentials unavailable (set CODEX_API_KEY)" };
			},
		}, makeRetainedDelegateDefinition({ delegate: codexDelegate })),
		/\[configuration\].*credentials/i,
	);
});

test("retained Factory publication and plan_file preparation reject disallowed extra_flags and raw args for Claude and Codex (L-a)", () => {
	for (const harness of ["claude", "codex"] as const) {
		const badExtraFlag = harness === "claude" ? ["--tools", "Bash"] : ["--sandbox", "danger-full-access"];
		const baseDelegate = {
			harness,
			model: "example",
			effort: "high",
			permission_posture: "scoped" as const,
			revision: "fresh" as const,
			inactivity_s: 600,
		};
		assert.throws(
			() => prepareFromRetainedDefinition({
				...deps,
				preflightDelegate: () => ({ ok: true, binaryPath: `/usr/bin/${harness}`, version: "99.0.0" }),
			}, makeRetainedDelegateDefinition({ delegate: { ...baseDelegate, extra_flags: badExtraFlag } })),
			/disallowed extra_flag/i,
		);
		assert.throws(
			() => prepareFromRetainedDefinition({
				...deps,
				preflightDelegate: () => ({ ok: true, binaryPath: `/usr/bin/${harness}`, version: "99.0.0" }),
			}, makeRetainedDelegateDefinition({ delegate: { ...baseDelegate, args: ["--evil"] } })),
			/does not accept raw args/i,
		);
		assert.throws(
			() => preparePlan({
				...deps,
				preflightDelegate: () => ({ ok: true, binaryPath: `/usr/bin/${harness}`, version: "99.0.0" }),
			}, {
				topology: "graph",
				project_cwd: process.cwd(),
				task: "Review docs",
				agents: [{ ...assignment, delegate: { ...baseDelegate, extra_flags: badExtraFlag } }],
			}, undefined, false, "publication"),
			/disallowed extra_flag/i,
		);
	}
});

test("Codex plan and retained Factory publication reject output_contract.required_fields missing from properties", () => {
	const codexDelegate = {
		harness: "codex" as const,
		model: "example",
		effort: "high",
		permission_posture: "scoped" as const,
		revision: "fresh" as const,
		inactivity_s: 600,
	};
	assert.throws(
		() => prepareFromRetainedDefinition({
			...deps,
			preflightDelegate: () => ({ ok: true, binaryPath: "/usr/bin/codex", version: "0.177.4" }),
		}, makeRetainedDelegateDefinition({ delegate: codexDelegate, output_contract: { required_fields: ["findings"] } })),
		/\[verification_evidence\].*findings/,
	);
	assert.throws(
		() => preparePlan({
			...deps,
			preflightDelegate: () => ({ ok: true, binaryPath: "/usr/bin/codex", version: "0.177.4" }),
		}, {
			topology: "graph",
			project_cwd: process.cwd(),
			task: "Review docs",
			agents: [{ ...assignment, delegate: codexDelegate, output_contract: { required_fields: ["findings"] } }],
		}, undefined, false, "publication"),
		/\[verification_evidence\].*findings/,
	);
});
