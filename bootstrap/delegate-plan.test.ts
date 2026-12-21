import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FAILURE_POLICIES, WORKSPACE_STRATEGY } from "./ownership.ts";
import { normalizeDelegateConfig, resolveDelegateAuth } from "./delegate-config.ts";
import { normalizeAgents, prepareFactoryDefinition, prepareFromRetainedDefinition, preparePlan, type RequestedAgent, type RetainedFactoryDefinition } from "./planning.ts";
import { limitedDelegateAdapter } from "./test-support/delegate-adapter.ts";

const config = { harness: "claude", model: "example", effort: "high" };
const deps = { env: {}, home: "/", execPath: process.execPath, extensionDir: join(dirname(fileURLToPath(import.meta.url)), ".."), checkHostAvailable: () => {} };
const assignment = { node_id: "external", kind: "delegate", sub_task: "Review documentation", delegate: config };

test("a delegate plan loads without a persona and normalizes scoped, fresh, and 600 defaults", () => {
	const [node] = normalizeAgents("graph", [assignment]);
	assert.equal(node.kind, "delegate");
	assert.deepEqual(node.delegate, { ...config, permission_posture: "scoped", auth: "subscription", revision: "fresh", inactivity_s: 600 });
});

test("a new Claude delegate declaration resolves an absent Auth mode to subscription and keeps an explicit one", () => {
	for (const auth of ["api_key", "subscription"] as const) {
		const [node] = normalizeAgents("graph", [{ ...assignment, delegate: { ...config, auth } }]);
		assert.equal(node.delegate?.auth, auth);
	}
	for (const source of ["plan_file", "dispatcher"] as const) {
		const [unset] = normalizeAgents("graph", [assignment], undefined, { source });
		assert.equal(unset.delegate?.auth, "subscription", `${source} authoring`);
	}
});

test("other harnesses never resolve an Auth mode", () => {
	for (const harness of ["codex", "antigravity"] as const) {
		const [node] = normalizeAgents("graph", [{ ...assignment, delegate: { harness } }]);
		assert.equal(Object.hasOwn(node.delegate ?? {}, "auth"), false);
		assert.equal(resolveDelegateAuth(node.delegate!), undefined);
	}
});

test("a frozen delegate config without an Auth mode is left as written and resolves to api_key", () => {
	const frozen = { harness: "claude", model: "example", effort: "high", permission_posture: "scoped", revision: "fresh", inactivity_s: 600 };
	const uses = { intervention: false, decision: false, parent: false };
	const read = normalizeDelegateConfig(frozen, "external", uses, { source: "plan_file" });
	assert.deepEqual(read, frozen);
	assert.equal(resolveDelegateAuth(read), "api_key");
	assert.deepEqual(normalizeDelegateConfig({ ...frozen, auth: "subscription" }, "external", uses, { source: "plan_file" }).auth, "subscription");
	assert.equal(normalizeDelegateConfig(frozen, "external", uses, { source: "plan_file", provenance: "authored" }).auth, "subscription");
});

test("an unknown Auth mode is rejected listing the allowed values", () => {
	assert.throws(
		() => normalizeAgents("graph", [{ ...assignment, delegate: { ...config, auth: "oauth" } }]),
		/delegate\.auth must be one of subscription, api_key/,
	);
});

for (const harness of ["codex", "antigravity"] as const) {
	test(`Auth mode on a ${harness} delegate is a validation error`, () => {
		assert.throws(
			() => normalizeAgents("graph", [{ ...assignment, delegate: { harness, auth: "api_key" } }]),
			/delegate\.auth.*claude/,
		);
	});
}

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

test("launch preparation preflights a subscription Claude delegate with its Auth mode and fails closed as [configuration]", () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const seen: unknown[] = [];
	const prepare = (auth: "api_key" | "subscription", ok: boolean) => preparePlan({
		...deps,
		extensionDir: root,
		preflightDelegate: (_harness, _env, settings) => {
			seen.push(settings);
			return ok
				? { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.353" }
				: { ok: false, errorClass: "configuration", reason: "Claude subscription auth unavailable: signed out; sign in with `claude auth login`" };
		},
	}, {
		topology: "graph", project_cwd: root, task: "Review docs", agents: [{ ...assignment, delegate: { ...config, auth } }],
	}, undefined, false);
	assert.doesNotThrow(() => prepare("api_key", true));
	assert.doesNotThrow(() => prepare("subscription", true));
	assert.throws(() => prepare("subscription", false), /\[configuration\].*claude auth login/);
	assert.deepEqual(seen, [
		{ auth: "api_key", passthrough_env: undefined },
		{ auth: "subscription", passthrough_env: undefined },
		{ auth: "subscription", passthrough_env: undefined },
	]);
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

test("every production planning path rejects a delegate declaring delegation with the named [leaf-only] error", () => {
	const request = {
		topology: "graph" as const, project_cwd: process.cwd(), task: "Review docs",
		agents: [{ ...assignment, delegation: {} }],
	};
	assert.throws(() => preparePlan(deps, request, undefined, false), /\[leaf-only\]/, "dispatcher planning");
	assert.throws(() => preparePlan(deps, request, undefined, true, "publication"), /\[leaf-only\]/, "publication planning");
	assert.throws(() => prepareFactoryDefinition(deps, request), /\[leaf-only\]/, "plan_file Factory publication");
	const retained = makeRetainedDelegateDefinition({ delegation: {} } as Partial<RetainedFactoryDefinition["agents"][number]["node"]>);
	assert.throws(() => prepareFromRetainedDefinition(deps, retained), /\[leaf-only\]/, "retained definition launch");
	assert.throws(
		() => prepareFromRetainedDefinition({ ...deps, env: { PI_BOOTSTRAP_TEST_DELEGATE: "1" } }, retained),
		/\[leaf-only\]/,
		"retained definition launch (stub runtime)",
	);
});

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

test("a direct-run plan without Auth mode is preflighted as subscription, a retained definition without it as api_key", () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const seen: unknown[] = [];
	const preflightDelegate = (_harness: string, _env: unknown, settings?: unknown) => {
		seen.push(settings);
		return { ok: true as const, binaryPath: "/usr/bin/claude", version: "2.1.353" };
	};
	preparePlan({ ...deps, extensionDir: root, preflightDelegate }, {
		topology: "graph", project_cwd: root, task: "Review docs", agents: [assignment],
	}, undefined, false);
	const retained = prepareFromRetainedDefinition({ ...deps, extensionDir: root, preflightDelegate }, { ...makeRetainedDelegateDefinition(), coms_extension: join(root, "coms.ts") });
	assert.deepEqual(seen, [
		{ auth: "subscription", passthrough_env: undefined },
		{ auth: "api_key", passthrough_env: undefined },
	]);
	assert.equal(Object.hasOwn(retained.nodes[0].delegate ?? {}, "auth"), false, "a frozen node is not rewritten");
});

test("a retained plan keeps its delegate config byte for byte, so its fingerprint does not change", () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	const plan = prepareFromRetainedDefinition(
		{ ...deps, extensionDir: root, preflightDelegate: () => ({ ok: true, binaryPath: "/usr/bin/claude", version: "2.1.353" }) },
		{ ...makeRetainedDelegateDefinition(), coms_extension: join(root, "coms.ts") },
	);
	assert.deepEqual(plan.nodes[0].delegate, { harness: "claude", model: "example", effort: "high", permission_posture: "scoped", revision: "fresh", inactivity_s: 600 });
});

test("retained Factory definition hands a subscription node's Auth mode and passthrough_env to the Claude preflight", () => {
	const seen: unknown[] = [];
	const delegate = { harness: "claude" as const, model: "example", effort: "high", permission_posture: "scoped" as const, revision: "fresh" as const, inactivity_s: 600, auth: "subscription" as const, passthrough_env: ["CLAUDE_CODE_OAUTH_TOKEN"] };
	assert.throws(() => prepareFromRetainedDefinition({
		...deps,
		preflightDelegate: (_harness, _env, settings) => {
			seen.push(settings);
			return { ok: false, errorClass: "configuration", reason: "Claude subscription auth unavailable: signed out; sign in with `claude auth login`" };
		},
	}, makeRetainedDelegateDefinition({ delegate })), /\[configuration\].*claude auth login/);
	assert.deepEqual(seen, [{ auth: "subscription", passthrough_env: ["CLAUDE_CODE_OAUTH_TOKEN"] }]);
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

function withFakeDelegateBin(run: (env: NodeJS.ProcessEnv) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "dw09-plan-bin-"));
	try {
		const bin = join(dir, "bootstrap-fake-delegate");
		writeFileSync(bin, "#!/bin/sh\nexit 0\n", "utf8");
		chmodSync(bin, 0o755);
		run({ PATH: dir });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("Codex plan and retained Factory publication reject user-declared array/object output properties while allowing adapter-generated artifacts", () => {
	const codexDelegate = {
		harness: "codex" as const,
		model: "example",
		effort: "high",
		permission_posture: "scoped" as const,
		revision: "fresh" as const,
		inactivity_s: 600,
	};
	const okPreflight = () => ({ ok: true as const, binaryPath: "/usr/bin/codex", version: "0.177.4" });
	for (const [label, propSpec] of [
		["array", { tags: { type: "array" as const, required: true } }],
		["object", { meta: { type: "object" as const, required: false } }],
	] as const) {
		assert.throws(
			() => prepareFromRetainedDefinition(
				{ ...deps, preflightDelegate: okPreflight },
				makeRetainedDelegateDefinition({ delegate: codexDelegate, output_contract: { properties: propSpec } }),
			),
			new RegExp(`\\[verification_evidence\\].*"${label}"`),
		);
		assert.throws(
			() => preparePlan(
				{ ...deps, preflightDelegate: okPreflight },
				{
					topology: "graph",
					project_cwd: process.cwd(),
					task: "Review docs",
					agents: [{ ...assignment, delegate: codexDelegate, output_contract: { properties: propSpec } }],
				},
				undefined,
				false,
				"publication",
			),
			new RegExp(`\\[verification_evidence\\].*"${label}"`),
		);
	}
	const validComsExtension = realpathSync(fileURLToPath(import.meta.url));
	const repoRoot = dirname(dirname(validComsExtension));
	withFakeDelegateBin(env => {
		const okDeps = { ...deps, env, extensionDir: repoRoot, preflightDelegate: okPreflight };
		assert.doesNotThrow(() => prepareFromRetainedDefinition(
			okDeps,
			{
				...makeRetainedDelegateDefinition({
					delegate: codexDelegate,
					output_contract: {
						properties: { report: { type: "string", required: true } },
						require_artifacts: true,
					},
				}),
				coms_extension: validComsExtension,
			},
		));
		assert.doesNotThrow(() => preparePlan(
			okDeps,
			{
				topology: "graph",
				project_cwd: repoRoot,
				coms_extension: validComsExtension,
				task: "Review docs",
				agents: [{
					...assignment,
					delegate: codexDelegate,
					output_contract: {
						properties: { report: { type: "string", required: true } },
						require_artifacts: true,
					},
				}],
			},
			undefined,
			false,
			"publication",
		));
	});
});

test("Codex direct and retained Decision planning reserve default and custom decision fields while rejecting unrelated untyped required_fields", () => {
	const codexDelegate = {
		harness: "codex" as const,
		model: "example",
		effort: "high",
		permission_posture: "scoped" as const,
		revision: "fresh" as const,
		inactivity_s: 600,
	};
	const okPreflight = () => ({ ok: true as const, binaryPath: "/usr/bin/codex", version: "0.177.4" });
	const cwd = realpathSync(process.cwd());

	const validComsExtension = realpathSync(fileURLToPath(import.meta.url));
	const repoRoot = dirname(dirname(validComsExtension));
	const makeDirectDecisionPlan = (field: string | undefined, requiredFields: string[]) => ({
		topology: "graph" as const,
		project_cwd: repoRoot,
		coms_extension: validComsExtension,
		task: "Review docs",
		agents: [
			{
				node_id: "draft",
				kind: "delegate" as const,
				sub_task: "Draft docs",
				delegate: codexDelegate,
			},
			{
				node_id: "review",
				kind: "delegate" as const,
				sub_task: "Review docs",
				depends_on: ["draft"],
				delegate: codexDelegate,
				decision: {
					...(field !== undefined ? { field } : {}),
					on_reject: "draft",
					max_revisions: 1,
				},
				output_contract: { required_fields: requiredFields },
			},
		],
	});

	const makeRetainedDecisionDef = (field: string, requiredFields: string[]): RetainedFactoryDefinition => {
		const base = makeRetainedDelegateDefinition();
		return {
			...base,
			coms_extension: validComsExtension,
			agents: [
				{
					node: {
						node_id: "draft",
						persona: "delegate",
						kind: "delegate",
						sub_task: "Draft docs",
						inbound_edges: [],
						delegate: codexDelegate,
					},
					resolved_model: "",
					resolved_thinking: "",
					resolved_skills: [],
					resolved_extensions: [],
					resolved_context_files: true,
					persona_source: "builtin",
				},
				{
					node: {
						node_id: "review",
						persona: "delegate",
						kind: "delegate",
						sub_task: "Review docs",
						inbound_edges: ["draft"],
						delegate: codexDelegate,
						output_contract: { required_fields: requiredFields },
					},
					decision: {
						field,
						approve: "approve",
						reject: "changes_requested",
						on_reject: "draft",
						max_revisions: 1,
						max_revisions_source: "request",
						on_exhausted: "needs_attention",
					},
					resolved_model: "",
					resolved_thinking: "",
					resolved_skills: [],
					resolved_extensions: [],
					resolved_context_files: true,
					persona_source: "builtin",
				},
			],
		};
	};

	withFakeDelegateBin(env => {
		const okDeps = { ...deps, env, extensionDir: repoRoot, preflightDelegate: okPreflight };
		// Default verdict field accepted on direct and retained paths.
		assert.doesNotThrow(() => preparePlan(okDeps, makeDirectDecisionPlan(undefined, ["verdict"]), undefined, false, "publication"));
		assert.doesNotThrow(() => prepareFromRetainedDefinition(okDeps, makeRetainedDecisionDef("verdict", ["verdict"])));

		// Custom decision field accepted on direct and retained paths.
		assert.doesNotThrow(() => preparePlan(okDeps, makeDirectDecisionPlan("gate_result", ["gate_result"]), undefined, false, "publication"));
		assert.doesNotThrow(() => prepareFromRetainedDefinition(okDeps, makeRetainedDecisionDef("gate_result", ["gate_result"])));

		// Unrelated untyped required_fields still rejected on both paths.
		assert.throws(
			() => preparePlan(okDeps, makeDirectDecisionPlan("gate_result", ["gate_result", "untyped_extra"]), undefined, false, "publication"),
			/\[verification_evidence\].*untyped_extra/,
		);
		assert.throws(
			() => prepareFromRetainedDefinition(okDeps, makeRetainedDecisionDef("gate_result", ["gate_result", "untyped_extra"])),
			/\[verification_evidence\].*untyped_extra/,
		);
	});
});

test("antigravity planning rejects required_checks, invalid effort, raw args, disallowed extra_flags, bypass+passthrough, intervention, and parent", () => {
	const agyDelegate = { harness: "antigravity" as const, permission_posture: "scoped" as const, revision: "fresh" as const, inactivity_s: 600 };
	const makeReq = (nodeOverrides: Record<string, unknown> = {}, delegateOverrides: Record<string, unknown> = {}) => ({
		topology: "graph" as const,
		project_cwd: process.cwd(),
		task: "antigravity plan checks",
		agents: [{
			kind: "delegate" as const,
			node_id: "agy_node",
			sub_task: "work",
			delegate: { ...agyDelegate, ...delegateOverrides },
			...nodeOverrides,
		}],
	});
	const okDeps = {
		...deps,
		preflightDelegate: () => ({ ok: true as const, binaryPath: "/usr/bin/agy", version: "1.6.1" }),
	};
	assert.doesNotThrow(() => preparePlan(okDeps, makeReq(), undefined, false, "publication"));
	assert.throws(() => preparePlan(okDeps, makeReq({ required_checks: ["test"] }), undefined, false, "publication"), /\[verification_evidence\]/);
	assert.throws(() => preparePlan(okDeps, makeReq({}, { effort: "invalid" }), undefined, false, "publication"), /effort/);
	assert.throws(() => preparePlan(okDeps, makeReq({}, { args: ["--server"] }), undefined, false, "publication"), /raw args/i);
	assert.throws(() => preparePlan(okDeps, makeReq({}, { extra_flags: ["--server"] }), undefined, false, "publication"), /disallowed/);
	assert.throws(() => preparePlan(okDeps, makeReq({}, { permission_posture: "bypass", passthrough_env: ["FOO"] }), undefined, false, "publication"), /bypass_with_passthrough_env/);
	assert.throws(() => preparePlan(okDeps, makeReq({ intervention: { on_ambiguity: "ask" } }), undefined, false, "publication"), /\[direction_requests\]/);
	assert.throws(() => preparePlan(okDeps, makeReq({ delegation: { children: [] } }), undefined, false, "publication"), /leaf-only/);

	const failedPreflightDeps = {
		...okDeps,
		preflightDelegate: () => ({ ok: false as const, errorClass: "configuration" as const, reason: "agy is not signed in" }),
	};
	assert.throws(() => preparePlan(failedPreflightDeps, makeReq(), undefined, false, "publication"), /\[configuration\].*not signed in/);
});
