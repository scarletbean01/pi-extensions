/** The Auth mode of a Claude delegate, and the one rule that reads a missing value. */

export const DELEGATE_AUTH_MODES = ["subscription", "api_key"] as const;
export type DelegateAuthMode = (typeof DELEGATE_AUTH_MODES)[number];

/**
 * The Auth mode a delegate or its evidence runs under: the stored value, or `api_key` for a Claude record that predates the
 * setting (ADR 0018). Harnesses other than Claude have no Auth mode.
 */
export function resolveDelegateAuth(config: { harness: string; auth?: DelegateAuthMode }): DelegateAuthMode | undefined {
	return config.auth ?? (config.harness === "claude" ? "api_key" : undefined);
}
