# 09: Codex CLI adapter

**What to build:** A plan can run a delegate on Codex CLI, validating the adapter contract with a second vendor. The adapter uses exec mode with JSON events, an output schema and last-message file for the final result, resume by thread identifier, and optional ephemeral sessions, mapped to the node's posture and Write scope through Codex sandbox modes. Same pure-module rules as the Claude adapter. See Harness adapter contract and Further Notes in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 04, 05, 06, 07 (can run in parallel with 08)

**Status:** ready-for-agent

- [ ] The adapter never spawns, signals or reaps; it needs no change to the shared runner (if one is required, that is a finding recorded in the ticket evidence).
- [ ] Capabilities declared statically, including `completion_channel: stdout_stream`; Decision node allowed only if schema-enforced output is declared and works.
- [ ] Preflight checks binary, version and credential availability, failing as a configuration `failure`.
- [ ] Scoped posture maps to Codex sandbox modes (read-only for read-only scopes, workspace-write otherwise); bypass uses the explicit bypass option and is recorded.
- [ ] Usage normalization: Codex reports total input including cache, so the adapter stores uncached input = total minus cached, so cache-hit share compares identically with Pi agents and Claude Code; unreported fields are null, never guessed.
- [ ] Resume by thread identifier is supported or explicitly declared unsupported, per what the live run confirms.
- [ ] Pure fixture tests of recorded event streams cover success, failed turn, auth failure, rate limit, usage normalization and null handling.
- [ ] An opt-in live smoke test (skipped when the binary is absent or unauthenticated) confirms resume prompt stability, stdin-EOF behavior and terminal-event usage fields, and the ticket evidence records what was observed.
- [ ] Adding a third adapter (Gemini CLI) remains possible without runner changes; nothing in the runner references `claude` or `codex` by name.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
