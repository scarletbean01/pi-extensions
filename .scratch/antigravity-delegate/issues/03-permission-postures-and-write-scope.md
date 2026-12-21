# 03: Permission postures and Write scope

**What to build:** An Antigravity delegate runs under `scoped` by default and under `bypass` only by explicit opt-in. The mechanical **Write scope** check settles what the delegate changed, and the harness's own flags stay defense in depth. See the [spec](../spec.md) (Implementation Decisions: Permission postures, Config surface; User Stories 9-14, 56-57, 63).

**Blocked by:** 01

**Status:** done — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22 against code, docs and tests

- [x] `scoped` (the default) launches `agy` in accept-edits mode inside its sandbox, with non-workspace access forced off through a per-session settings override that is never saved, and with the session directory added to the workspace. The user's saved `agy` settings file is not modified.
- [x] `bypass` launches with permission prompts skipped, is refused at normalization and at invocation when any `passthrough_env` is configured, and is recorded in the **Factory definition version** and flagged as unbounded external effects in reports and the viewer.
- [x] A real-CLI check records what the sandbox and the settings override actually restrict (workspace-only writes, `/tmp` and session-directory behaviour, non-workspace reads) and the gaps are recorded as known limits in this ticket's evidence.
- [x] `extra_flags` and raw `args` are plan-file or blueprint only and rejected from the dispatcher; `extra_flags` accepts only an explicit allowlist with exact separate-argument arity, no duplicates, and nothing the adapter already emits.
- [x] End-to-end tests with a fake `agy` cover Write-scope outcomes: an in-scope write succeeds, an out-of-scope write settles by the existing blocking or warning rules, and a read-only scope is honoured.
- [x] Unit tests cover invocation arguments for each posture, the settings override, and `extra_flags` allowlist validation on both direct and retained Factory paths before preflight and attempt reservation.
