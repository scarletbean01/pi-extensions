# 02: Run a Claude delegate on the subscription

**What to build:** A Claude **Delegate node** with `auth: "subscription"` runs end to end on the operator's Claude subscription login, never on an API key. Planning proves the login before any spend, the invocation drops `--bare`, and the environment carries no Anthropic or provider credential. See the [spec](../spec.md) (Implementation Decisions: `subscription` invocation, environment and preflight; the probe seam; User Stories 6-22).

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Preflight for `subscription` checks, in order, `claude` on `PATH`, the supported version, then the CLI's own auth-status output run with an environment that has no `ANTHROPIC_*` variables. It requires an auth method of `claude.ai`. Any failure is a `[configuration]` error whose message says how to sign in and how to check.
- [ ] A supplied `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`, reaching the node through `passthrough_env` in `scoped` posture) is accepted as an alternative to the stored login.
- [ ] The shared probe registry runs the extra auth-status probe for Claude and hands the result to the pure preflight as plain input; the adapter never spawns.
- [ ] The preflight never reads, copies or hashes credential files, and never falls back to the API key.
- [ ] The `subscription` invocation drops `--bare` and applies the isolation flags (ignore user, project and local setting sources, disable slash commands and skills, disable Claude in Chrome, disable auto-memory, disable CLAUDE.md auto-discovery) in both `scoped` and `bypass`. `scoped` keeps restricted mode, strict MCP config, the tool allowlist and its permission mode. The system-prompt snapshot is requested explicitly if the CLI does not default it on outside `--bare`.
- [ ] The `subscription` environment removes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, the Bedrock, Vertex and Foundry switches and their variables, and every token-shaped variable. `passthrough_env` still reaches a `scoped` node; `bypass` still rejects any extra `passthrough_env`.
- [ ] Resume, structured output, review and decision delegates, and token telemetry work in `subscription` mode as they do under `api_key`.
- [ ] Real `claude auth status` output shapes (signed in with a subscription, signed in with an API key, signed out) and the stream init event are captured as fixtures where it can be done safely; shapes that cannot be captured are written down as unverified, not invented.
- [ ] Tests at the Claude adapter's pure interface, using a fake `claude`, cover each preflight outcome, the argument list per Auth mode and posture, and the environment scrubbing.
