# 07: Docs, release notes and acceptance

**What to build:** Bring the docs in line with tickets 00–06 and run the full suites.

- `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md` (§3 command nodes, §5, §9 widget: loop badge, lossless vertical, horizontal tiers) and `bootstrap/RELEASE-NOTES.md`: describe command-node behaviour in direct-run review loops (parity with factory runs), the widget's layout tiers and loop badge, and the cleanup items. Remove any stale claim. Use **direct run** as the term; check `GLOSSARY.md` is consistent.
- Note the follow-ups this work leaves open, if any, in the tickets they came from.
- Run the full focused test set and `node bootstrap/run-tests.ts runtime` under a bounded timeout and record the counts and the baseline failures in the verification note.
- Manual acceptance: render the twelve fixtures in `../findings/repro-graph-widget.ts` at widths 60, 100 and 160 and attach the before/after of scenarios 2, 3, 4, 5, 9 and 10 (a note in `findings/`).

The orchestrator (not the builder) syncs the orchestrator skill guides outside the repo (`~/.agents/skills/orchestrator`) after merge, as `memory/orchestrator-skill-sync` requires.

Spec: `../spec.md`.

**Blocked by:** 00, 01, 02, 03, 04, 05, 06

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** not started

- [ ] README, HOST.md, GRAPH-SPEC.md and RELEASE-NOTES.md describe the shipped behaviour, with no stale claim (docs test `bootstrap/docs.test.ts` passes).
- [ ] `GLOSSARY.md` uses **Direct run** and **Loop badge** consistently with the docs.
- [ ] Full focused suites and `node bootstrap/run-tests.ts runtime` pass except the unchanged baseline failures, with counts recorded.
- [ ] Before/after fixture renders are recorded in `findings/`.
- [ ] README (~621) and HOST.md (~42) say the release-time offer scan also runs after a restart (follow-up from ticket 00's review).
- [ ] README and HOST.md state that a graph join command node downstream of a finalized review loop receives the finalized attempt's result in `BOOTSTRAP_PREDECESSOR_PATHS` even on attempt 1 (follow-up from ticket 01's review).
- [ ] Ticket 04 follow-ups: decide and apply the `graph-view.ts` dedupe (second horizontal renderer ~680 lines: shared edge styling, shared loop-annotation widening, one barycenter helper, possible migration of clean dense layouts onto the extended renderer); state in `GRAPH-SPEC.md` §9 that legacy dense drawings keep `┼` forks in stars and some right-to-left merge shapes (Sample C).
- [ ] Ticket 05 follow-ups: docs say partial-drop dense tier (b) keeps legacy `┼` star hubs and `└───┐` skews; tighten the decoder-test skip accounting; make vertical compact mode labels unambiguous (global disambiguation, as tier (d) now does).
- [ ] Ticket 06 follow-ups: release notes mention that factory publication and retained definitions still require `coms.ts` for pure-command plans, that a pure-command run staged but not launched before this change may need a fresh dry-run, and that a restarted command loop member with an undelivered result exits (agent workers stay parked); optionally fix the needs_attention wording "parked agent build exited" for command nodes.
