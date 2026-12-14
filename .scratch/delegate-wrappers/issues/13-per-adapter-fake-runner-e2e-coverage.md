# 13: Per-adapter fake-harness primary-seam e2e coverage (Claude and Codex)

**What to build:** Add deterministic fake-binary `bootstrap/node-runner.ts` end-to-end tests for both reference adapters (`claude` and `codex`) covering the 11 primary-seam scenarios required by [dw-12](12-delegate-acceptance-and-docs-sweep.md) criterion 2: success, auth failure, rate limit, watchdog hang, closed stdin, schema reject, bypass flagged, resume versus clean-slate, steering between attempts, Write-scope violation, and surviving-descendant settlement.

**Gap:** Today all 11 scenarios pass generically through `bootstrap/delegate-runner.test.ts` using the test-only stub adapter. That does **not** satisfy `dw-12`'s per-adapter criterion:
- `bootstrap/delegate-codex.test.ts` has one fake-Codex `node-runner.ts` e2e test (`"node-runner runs scripted fake codex end-to-end across -o output, transient retry, argv, and transcript"`) plus pure adapter fixture tests, leaving the remaining 10 scenarios unexercised through `node-runner.ts` with a fake `codex` binary.
- `bootstrap/delegate-claude.test.ts` has pure adapter fixture tests only and no fake-Claude `node-runner.ts` e2e test.

**Blocked by:** 08, 09 (offline implementation complete; merged at `d83d0d8`)

**Status:** done

## Acceptance criteria

- [x] A scripted fake `claude` binary on `PATH` drives `bootstrap/node-runner.ts` across the 11 primary-seam scenarios where Claude-specific flags, stream parsing, `--json-schema`, `--resume`, or `--add-dir` behavior matter (no live network, credentials, or real `claude` binary). Covered by `bootstrap/delegate-adapters-e2e.test.ts` (Scenario 11 forces fallback with a failing `busctl` shim; `11b` covers user-systemd scope when available).
- [x] A scripted fake `codex` binary on `PATH` drives `bootstrap/node-runner.ts` across the remaining primary-seam scenarios (auth failure, rate limit, watchdog hang, closed stdin, strict-schema reject, bypass flagged, resume vs clean-slate, queued steering-note claim/inclusion, Write-scope violation, surviving-descendant settlement) with no live network, credentials, or real `codex` binary. Covered by `bootstrap/delegate-adapters-e2e.test.ts` plus existing `bootstrap/delegate-codex.test.ts`. The complete between-attempt steering handoff is covered by `bootstrap/delegate-runner.test.ts`: `"resume revision requires resumable_session, reuses session_id, pins system prompt, and has no local resume_risk when exited"`.
- [x] Any shared runner-host invariant already proven once in `delegate-runner.test.ts` is explicitly cross-referenced rather than duplicated gratuitously, while every adapter-specific flag, output, and error-classification path is exercised through the real `node-runner.ts` host.
- [x] Default deterministic suite and strict typecheck pass with zero live flags set. Verified outside the sandbox on a host with user-systemd scope: deterministic suite 2,280 tests, 2,278 pass, 0 fail, 2 opt-in live skips; strict typecheck has 0 diagnostics.
- [x] Closes the blocker on [dw-12](12-delegate-acceptance-and-docs-sweep.md) criterion 2 (note: live authenticated verification remains tracked separately in [dw-09](09-codex-cli-adapter.md) and [dw-14](14-claude-live-smoke-verification.md)).

**Fixed pre-existing defect (authorized):** `bootstrap/planning.ts` (`preparePlan` and `prepareFromRetainedDefinition`) now gates `executableOnPath("bootstrap-fake-delegate", deps.env)` on `PI_BOOTSTRAP_TEST_DELEGATE === "1"` so real `claude`/`codex` plans do not require the test stub on `PATH`. Scenario 8 runs with no `bootstrap-fake-delegate` on `PATH`, and a dedicated regression test verifies both real-harness planning without the stub and stub-mode rejection when `bootstrap-fake-delegate` is absent.
