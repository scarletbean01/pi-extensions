# 09: Codex CLI adapter

**What to build:** A plan can run a delegate on Codex CLI, validating the adapter contract with a second vendor. The adapter uses exec mode with JSON events, an output schema and last-message file for the final result, resume by thread identifier, and optional ephemeral sessions, mapped to the node's posture and Write scope through Codex sandbox modes. Same pure-module rules as the Claude adapter. See Harness adapter contract and Further Notes in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 04, 05, 06, 07 (can run in parallel with 08)

**Status:** ready-for-agent

- [x] The adapter never spawns, signals or reaps; it needs no change to the shared runner (if one is required, that is a finding recorded in the ticket evidence).
- [x] Capabilities declared statically, including `completion_channel: stdout_stream`; Decision node allowed only if schema-enforced output is declared and works.
- [x] Preflight checks binary, version and credential availability, failing as a configuration `failure`.
- [x] Scoped posture maps to Codex sandbox modes (read-only for read-only scopes, workspace-write otherwise); bypass uses the explicit bypass option and is recorded.
- [x] Usage normalization: Codex reports total input including cache, so the adapter stores uncached input = total minus cached, so cache-hit share compares identically with Pi agents and Claude Code; unreported fields are null, never guessed.
- [ ] Resume by thread identifier is supported or explicitly declared unsupported, per what the live run confirms.
- [x] Pure fixture tests of recorded event streams cover success, failed turn, auth failure, rate limit, usage normalization and null handling.
- [ ] An opt-in live smoke test (skipped when the binary is absent or unauthenticated) confirms resume prompt stability, stdin-EOF behavior and terminal-event usage fields, and the ticket evidence records what was observed.
- [x] Adding a third adapter (Gemini CLI) remains possible without runner changes; nothing in the runner references `claude` or `codex` by name.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.

## Evidence

- **Observed locally (read-only, no network/auth):**
  - `codex --version` reports `codex-cli 0.177.4`.
  - `codex exec --help` and `codex exec resume --help` confirm the exact flag surface (`exec resume` omits `-s`, `-C`, and `--color`; `--add-dir` is documented as writable; `--strict-config` is accepted without colliding with fixed flags; `--skip-git-repo-check` is always emitted by the adapter and cannot be repeated).
  - Offline probes reported by the external Opus review (dummy keys under `unshare -rn`): `OPENAI_API_KEY` alone fails `codex exec` with `Not logged in. Run codex login or set CODEX_API_KEY.`; `CODEX_API_KEY` passes auth; Codex emits transient top-level `{"type":"error","message":"Reconnecting... n/5 ..."}` events during retries; `thread.started` carries only `thread_id` (no `cli_version` or `model`); `exec resume` parses and validates `-c sandbox_mode=...`; stdin `/dev/null` proceeds after printing `Reading additional input from stdin...`.
- **Not observed (live authenticated Codex run unrun by policy; `PI_BOOTSTRAP_LIVE_CODEX_TEST` never set):**
  - Real authenticated API behavior for `exec resume` prompt stability and re-sent `developer_instructions`.
  - Whether `-c sandbox_mode=...` holds on a resumed thread over any saved thread reviewer/sandbox settings.
  - Whether `turn.completed.usage` is per-turn or cumulative across `exec resume` (the opt-in live smoke test records and compares `firstUsage` and `secondUsage` without asserting a guessed invariant).
  - Live server acceptance of the emitted OpenAI strict JSON schema (all properties required, optional fields nullable, `additionalProperties: false`, no untyped `{}`, no `minLength`/`maxLength`/`minItems`/`maxItems` keywords).
  - Live retry-then-success event sequencing and real stdin-EOF behavior against an authenticated turn.
  - Real `cli_version` reporting in JSONL (`cli_version` remains `null` when unreported in stream events).
