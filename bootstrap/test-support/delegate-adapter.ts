import type { DelegateCapabilities } from "../delegate-config.ts";

/** Plan-only adapter double: verdicts alone do not imply native schema enforcement. */
export const limitedDelegateAdapter = {
	capabilities: Object.freeze({
		launch_mode: "headless_process",
		local_checkout_access: "none",
		loop_revision_mode: "clean_slate",
		steering_notes: false,
		direction_requests: false,
		token_telemetry: false,
		decision_verdicts: true,
		external_effects: "none",
		completion_channel: "stdout_stream",
		native_schema_output: false,
	} satisfies DelegateCapabilities),
};
