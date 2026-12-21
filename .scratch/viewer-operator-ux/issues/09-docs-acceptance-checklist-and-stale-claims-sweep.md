# 09: Docs, acceptance checklist and stale-claims sweep

**What to build:** The viewer guide reads as one coherent document for the redesigned viewer: starting and stopping, the five tabs and Definition link, Overview and Attention items, Stats, the Graph panel, factory cards, redirects, polling, Stale vs Uncertain vs reconciliation, the read-only and privacy contract, known limits, and the verification section. The manual acceptance checklist covers the Overview, Work, Needs you, Stats and Graph at 1280px and 390px, keyboard-only use, contrast in light and dark, CSP and external requests, and a run progressing during a poll, with each item recorded only as what was actually run (no browser is installed on the development machine, so unrun items stay "not yet run"). Documentation, `GLOSSARY.md` and ADR cross-references are checked against the shipped wording, and `bootstrap/README.md`, `bootstrap/HOST.md` and the factory docs are swept for stale claims about the old eight-tab viewer.

Spec: `../spec.md` (user story 59; Implementation Decisions: Documentation; Testing Decisions: Manual acceptance).

**Blocked by:** 02, 03, 04, 05, 06, 07, 08.

**Status:** ready-for-agent

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [ ] No part of the viewer guide, `bootstrap/README.md`, `bootstrap/HOST.md` or the factory docs still describes eight tabs, the Live Graph as the default landing, or the old Metrics layout as current.
- [ ] The viewer guide's views table, API contract (including the additive `summary` and any additive metrics fields), redirects table and privacy contract match what ships; the docs test is updated with it and passes.
- [ ] The manual acceptance checklist lists each browser check with its status as actually run or "not yet run"; no item claims a result that was not run.
- [ ] `GLOSSARY.md` still defines **Attention item** and **Outstanding attention** consistently with the shipped wording, and no UI-only wording has leaked into it.
- [ ] A full-suite run (`node bootstrap/run-tests.ts deterministic`, plus the viewer and docs suites) is recorded with its real result; failures that predate this work are named, not hidden.
- [ ] Status is set to done and verified criteria are ticked on every ticket in this spec when the integration branch merges.
