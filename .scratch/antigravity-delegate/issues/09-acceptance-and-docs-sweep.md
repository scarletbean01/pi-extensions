# 09: Acceptance and docs sweep

**What to build:** The third adapter is documented, and the whole spec is checked against what was built. A reader of the docs learns that Antigravity replaces the Gemini CLI follow-up, how it differs from Claude and Codex, and what its known limits are. See the [spec](../spec.md) (Implementation Decisions: Documentation; User Stories 58-63).

**Blocked by:** 01, 02, 03, 04, 05, 06, 07, 08

**Status:** done

- [x] ADR 0015's implementation-status paragraph and its "Consequences" bullet describe Antigravity as the third adapter in place of the Gemini CLI follow-up; no new ADR is written and `GLOSSARY.md` is unchanged.
- [x] The delegate documentation and release notes name the adapter, its preflight (`agy login --status`, version 1.6.1), its environment (`PATH` and `HOME` only), the always-disabled shared server, and its known limits (sandbox gaps from ticket 03, usage semantics from ticket 01, resume findings from ticket 05).
- [x] The traceability matrix has rows for the Antigravity stories, including the row that marked a Gemini adapter out of scope.
- [x] The shared Node runner and dispatcher contain no Antigravity-specific code (the planner's retained-Factory stub path and the dispatcher `harness` enum are built from the delegate registry keys; guarded by a test, ticket 10), and the dispatcher stays inside its eight-tool schema ceiling.
- [x] The documentation consistency tests pass with the edited docs.
- [x] The full deterministic test suite and typecheck pass, and the live tests stay off by default in CI.
- [x] Each spec user story is traced to a test or an explicit "verified live" note, and any story that is not is recorded as a follow-up ticket.

## Verification note (2026-12-22)

- Matrix: a separate "Antigravity Story Mapping" section (rows A1-A63, one per spec story) was added to `.scratch/delegate-wrappers/traceability-matrix.md`; existing rows are untouched. Row 56 (the Gemini-adapter-out-of-scope row) remains and is satisfied by A1 and the section intro.
- Typecheck: `PI_BOOTSTRAP_TYPECHECK_PI_ROOT=/home/deplague/.cache/delegate-wrappers-work/typecheck-pi/node_modules/@earendil-works/pi-coding-agent node bootstrap/run-tests.ts typecheck` passes (strict production typecheck, Pi 1.8.0 declarations, @types/node 22.19.19, no diagnostics). `/usr/lib/pi` alone has no TypeScript declarations, so the override is needed.
- Deterministic suite: `node --test bootstrap/*.test.ts` gave 2647 tests, 2634 pass, 10 skipped, 3 fail. The three failures (command-node real-subprocess revision loop, pane-wake B2, runtime-dispatcher-activation Pi reload) ran concurrently with the typecheck; rerun alone, those three files pass 136 of 136. Live tests stay off by default (they skip without `PI_BOOTSTRAP_LIVE_*_TEST`).
- Story trace: 58 of 63 stories are traced to named tests; live-verified items cite RELEASE-NOTES.md and ticket 05. Stories 6, 58, 59, 62 and 63 are not traced to a test and are recorded in [ticket 10](10-guard-tests-for-untraced-antigravity-stories.md). Auth, rate-limit and network shapes (story 30) are synthetic, not captured live.
