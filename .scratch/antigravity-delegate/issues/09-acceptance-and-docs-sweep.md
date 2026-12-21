# 09: Acceptance and docs sweep

**What to build:** The third adapter is documented, and the whole spec is checked against what was built. A reader of the docs learns that Antigravity replaces the Gemini CLI follow-up, how it differs from Claude and Codex, and what its known limits are. See the [spec](../spec.md) (Implementation Decisions: Documentation; User Stories 58-63).

**Blocked by:** 01, 02, 03, 04, 05, 06, 07, 08

**Status:** done with exceptions — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22. Unticked: the traceability matrix has only row 56 for Antigravity, not a row per spec story; typecheck was not run (no Pi declarations); no per-story trace to a test or a verified-live note exists. Full deterministic suite: 2636 pass, 10 skipped, 1 fail (the known pane-wake B2 flake, 19 of 19 alone).

- [x] ADR 0015's implementation-status paragraph and its "Consequences" bullet describe Antigravity as the third adapter in place of the Gemini CLI follow-up; no new ADR is written and `GLOSSARY.md` is unchanged.
- [x] The delegate documentation and release notes name the adapter, its preflight (`agy login --status`, version 1.6.1), its environment (`PATH` and `HOME` only), the always-disabled shared server, and its known limits (sandbox gaps from ticket 03, usage semantics from ticket 01, resume findings from ticket 05).
- [ ] The traceability matrix has rows for the Antigravity stories, including the row that marked a Gemini adapter out of scope.
- [x] The shared Node runner, planner and dispatcher contain no Antigravity-specific code, and the dispatcher stays inside its eight-tool schema ceiling.
- [x] The documentation consistency tests pass with the edited docs.
- [ ] The full deterministic test suite and typecheck pass, and the live tests stay off by default in CI.
- [ ] Each spec user story is traced to a test or an explicit "verified live" note, and any story that is not is recorded as a follow-up ticket.
