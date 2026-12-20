/**
 * Captured `claude auth status` output (Claude Code 2.1.353), default JSON form.
 * Captured by running the real CLI with a scrubbed environment; account identifiers (email, org id,
 * org name, stored-login organization) and local paths are REDACTED. The API-key and OAuth-token
 * captures used dummy values against an empty HOME, offline. Exit code in comments is what the CLI returned.
 */

/** Signed in with a Claude subscription login, no ANTHROPIC_* variables (exit 0). */
export const CLAUDE_AUTH_STATUS_SUBSCRIPTION = JSON.stringify({
	loggedIn: true,
	authMethod: "claude.ai",
	apiProvider: "firstParty",
	analyticsDisabled: false,
	projectsDirectory: "REDACTED",
	configDirectory: "REDACTED",
	loginExpiresAt: "2027-01-16T23:35:43.632Z",
	consoleProfileSignInOffered: true,
	consoleProfileSignInFirst: true,
	email: "REDACTED",
	orgId: "REDACTED",
	orgName: "REDACTED",
	subscriptionType: "pro",
	storedClaudeAiLogin: true,
	planTier: "pro",
	storedLoginOrganizationUuid: "REDACTED",
}, null, 2);

/** No login and no credential variables (exit 1, JSON still printed on stdout). */
export const CLAUDE_AUTH_STATUS_SIGNED_OUT = JSON.stringify({
	loggedIn: false,
	authMethod: "none",
	apiProvider: "firstParty",
	analyticsDisabled: false,
	projectsDirectory: "REDACTED",
	configDirectory: "REDACTED",
	loginExpiresAt: null,
	consoleProfileSignInOffered: true,
	consoleProfileSignInFirst: true,
}, null, 2);

/** ANTHROPIC_API_KEY set (dummy value), no stored login (exit 0). */
export const CLAUDE_AUTH_STATUS_API_KEY = JSON.stringify({
	loggedIn: true,
	authMethod: "api_key",
	apiProvider: "firstParty",
	analyticsDisabled: false,
	projectsDirectory: "REDACTED",
	configDirectory: "REDACTED",
	loginExpiresAt: null,
	consoleProfileSignInOffered: true,
	apiKeySource: "ANTHROPIC_API_KEY",
}, null, 2);

/** CLAUDE_CODE_OAUTH_TOKEN set (dummy value, as `claude setup-token` would supply), no stored login (exit 0). */
export const CLAUDE_AUTH_STATUS_OAUTH_TOKEN = JSON.stringify({
	loggedIn: true,
	authMethod: "oauth_token",
	apiProvider: "firstParty",
	analyticsDisabled: false,
	projectsDirectory: "REDACTED",
	configDirectory: "REDACTED",
	loginExpiresAt: null,
	consoleProfileSignInOffered: true,
}, null, 2);
