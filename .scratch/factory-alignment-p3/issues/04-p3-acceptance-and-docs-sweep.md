# 04: P3 acceptance and documentation sweep

**What to build:** Confirm the whole P3 behavior against the [P3 spec](../../factory-alignment/spec-p3.md) on one realistic fixture, and finish the documentation so no claim contradicts what shipped. A project owner reading the docs can learn where knowledge lives, what the caps are, what belongs in constraints versus knowledge versus Skills, how to declare a check, and that checks are detected, not sandboxed.

**Blocked by:** 01, 02, 03.

**Status:** done

- [x] One end-to-end check on a fixture project: knowledge is pinned at launch, a root node retrieves a topic from the pinned copy, a mid-run shard edit is invisible, an over-cap index fails launch closed, and a declared check runs only from the interactive review dialog with a modifying check flagged invalid.
- [x] The schema change is confirmed to be no SQLite change and exactly one manifest and task-input bump, and the README's version-ordering note against P2 is resolved and recorded in both specs where needed. No new dispatcher tool, `factory_inspect` action or dispatcher schema bytes exist; the tools-budget test passes.
- [x] `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` describe the knowledge layout and caps, the retrieval kind, the memory boundary (rules in constraints, repository facts in knowledge, procedure in Skills), the declared checks and the detection-not-isolation statement. Stale claims are found and removed.
- [x] `GLOSSARY.md` terms (**Factory knowledge**, **Held-out check**) match how the code and docs use them; ADRs 0001–0009 are respected and unchanged.
- [x] The orchestrator skill guides in `~/.agents/skills/orchestrator` (outside the repo, not in git) are updated for knowledge pinning and held-out checks, and the change is noted in the ticket's completion notes.
- [x] The full test and typecheck suites pass.
- [x] Tickets 01–03 are marked done with their verified acceptance criteria ticked.

## Completion Notes

- Added end-to-end P3 acceptance test in `bootstrap/factory-p3-acceptance.test.ts`.
- Updated `bootstrap/README.md` (removed stale `versions 2–9` claim in the upgrade playbook), `.scratch/factory-alignment/spec-p2.md`, and `.scratch/factory-alignment/spec-p3.md` (recorded resolved P2→P3 version ordering: P2 v10/SQLite v14, P3 v11/no SQLite bump).
- Updated `~/.agents/skills/orchestrator/factory/GUIDE.md` and `~/.agents/skills/orchestrator/bootstrap/GUIDE.md` (outside the repo) for Factory knowledge pinning (`KNOWLEDGE_VERSION = 11`, caps, memory boundary, root-node `bootstrap_read_input`) and held-out checks (`heldOutChecks`, exclusive checkout lease, detection-not-isolation).
