# 04: P3 acceptance and documentation sweep

**What to build:** Confirm the whole P3 behavior against the [P3 spec](../../factory-alignment/spec-p3.md) on one realistic fixture, and finish the documentation so no claim contradicts what shipped. A project owner reading the docs can learn where knowledge lives, what the caps are, what belongs in constraints versus knowledge versus Skills, how to declare a check, and that checks are detected, not sandboxed.

**Blocked by:** 01, 02, 03.

**Status:** ready-for-agent

- [ ] One end-to-end check on a fixture project: knowledge is pinned at launch, a root node retrieves a topic from the pinned copy, a mid-run shard edit is invisible, an over-cap index fails launch closed, and a declared check runs only from the interactive review dialog with a modifying check flagged invalid.
- [ ] The schema change is confirmed to be no SQLite change and exactly one manifest and task-input bump, and the README's version-ordering note against P2 is resolved and recorded in both specs where needed. No new dispatcher tool, `factory_inspect` action or dispatcher schema bytes exist; the tools-budget test passes.
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` describe the knowledge layout and caps, the retrieval kind, the memory boundary (rules in constraints, repository facts in knowledge, procedure in Skills), the declared checks and the detection-not-isolation statement. Stale claims are found and removed.
- [ ] `GLOSSARY.md` terms (**Factory knowledge**, **Held-out check**) match how the code and docs use them; ADRs 0001–0009 are respected and unchanged.
- [ ] The orchestrator skill guides in `~/.agents/skills/orchestrator` (outside the repo, not in git) are updated for knowledge pinning and held-out checks, and the change is noted in the ticket's completion notes.
- [ ] The full test and typecheck suites pass.
- [ ] Tickets 01–03 are marked done with their verified acceptance criteria ticked.
