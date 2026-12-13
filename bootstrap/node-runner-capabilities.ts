import { DELEGATE_CAPABILITIES, type DelegateConfig } from "./delegate-config.ts";
import { COMMAND_RUNNER_CAPABILITIES } from "./node-runner-command.ts";
import type { NodeRunnerCapabilities } from "./node-runner-contract.ts";
import type { NodeKind } from "./session-store.ts";

/** The Pi worker is not hosted by the generic Node runner, but declares the same capabilities. */
const PI_WORKER_CAPABILITIES: NodeRunnerCapabilities = Object.freeze({
	launch_mode: "host_terminal",
	local_checkout_access: "exclusive_or_shared",
	loop_revision_mode: "parked_process",
	steering_notes: true,
	direction_requests: true,
	token_telemetry: true,
	decision_verdicts: true,
	external_effects: "unbounded",
	completion_channel: "host_ipc",
	structured_review: true,
	persona_fallback: true,
	pane_wake: true,
});

interface RunnerIdentity {
	kind?: NodeKind;
	delegate?: Pick<DelegateConfig, "harness">;
}

const staticCapabilities = {
	agent: PI_WORKER_CAPABILITIES,
	// The dispatcher can reach the command runner's socket without an active Coms session.
	command: Object.freeze({ ...COMMAND_RUNNER_CAPABILITIES, direct_coms_handoff: true }),
};

export function supportsPaneWake(capabilities: NodeRunnerCapabilities | undefined): boolean {
	return capabilities?.launch_mode === "host_terminal" && capabilities.pane_wake === true;
}

/** Resolve legacy records as Pi agents; never infer capabilities for an unidentified delegate. */
export function resolveRunnerCapabilities(node: RunnerIdentity): NodeRunnerCapabilities | undefined {
	const kind = node.kind ?? "agent";
	return kind === "delegate"
		? node.delegate && DELEGATE_CAPABILITIES[node.delegate.harness]
		: staticCapabilities[kind];
}
