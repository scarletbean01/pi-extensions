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

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] README, HOST.md, GRAPH-SPEC.md and RELEASE-NOTES.md describe the shipped behaviour, with no stale claim (docs test `bootstrap/docs.test.ts` passes).
- [x] `GLOSSARY.md` uses **Direct run** and **Loop badge** consistently with the docs.
- [x] Full focused suites and `node bootstrap/run-tests.ts runtime` pass except the unchanged baseline failures, with counts recorded.
- [x] Before/after fixture renders are recorded in `findings/`.
- [x] README (~621) and HOST.md (~42) say the release-time offer scan also runs after a restart (follow-up from ticket 00's review).
- [x] README and HOST.md state that a graph join command node downstream of a finalized review loop receives the finalized attempt's result in `BOOTSTRAP_PREDECESSOR_PATHS` even on attempt 1 (follow-up from ticket 01's review).
- [x] Ticket 04 follow-ups: decide and apply the `graph-view.ts` dedupe (second horizontal renderer ~680 lines: shared edge styling, shared loop-annotation widening, one barycenter helper, possible migration of clean dense layouts onto the extended renderer); state in `GRAPH-SPEC.md` §9 that legacy dense drawings keep `┼` forks in stars and some right-to-left merge shapes (Sample C).
- [x] Ticket 05 follow-ups: docs say partial-drop dense tier (b) keeps legacy `┼` star hubs and `└───┐` skews; tighten the decoder-test skip accounting; make vertical compact mode labels unambiguous (global disambiguation, as tier (d) now does).
- [x] Ticket 06 follow-ups: release notes mention that factory publication and retained definitions still require `coms.ts` for pure-command plans, that a pure-command run staged but not launched before this change may need a fresh dry-run, and that a restarted command loop member with an undelivered result exits (agent workers stay parked); optionally fix the needs_attention wording "parked agent build exited" for command nodes.

## Verification note

All suite commands below used `env -u HC_TERMINAL_ID -u HC_SESSION -u HC_SOCKET -u HERDR_ENV -u HERDR_PANE_ID` (before `node`).

- `timeout 45 … node --test bootstrap/docs.test.ts`: 8/8. README, Host contract, graph spec, and release notes use **Direct run** and **Loop badge** as defined in the glossary, including restart scanning, finalized input on a downstream join's first attempt, and dense tier (b)'s partial-drop shapes.
- `timeout 180 … node --test bootstrap/{command-node,handoff,handoff-service,worker,graph-joins,docs,lifecycle,review-loop,graph-loops,recovery-service,pane-wake,tools,briefs-contracts,graph-view,graph-widget,automatic-cleanup}.test.ts`: 802/802, no skips. The oversized-command flake did not occur.
- `timeout 320 … node bootstrap/run-tests.ts runtime`: 60/60, no skips.
- `timeout 240 … node bootstrap/run-tests.ts deterministic --timeout-ms 180000`: 1,803/1,807, no skips; the three `hc-live-isolation.test.ts` failures (109, 269, 457) and `lanes.test.ts:1832` also failed on the untouched ticket starting tree (1,801/1,805). The same full command on the `62c0c26` archive gave 1,685/1,689: the same three `hc-live-isolation` failures, plus a base-only `pane-wake.test.ts` cross-process claim failure. The archived `lanes` case passed on those invocations; it is not a ticket 07 regression.
- [Acceptance renders](../findings/widget-before-after.md): all 36 width/scenario comparisons, 11 vertical-to-horizontal transitions and no horizontal-to-vertical transitions. At 60 columns scenario 5 stays vertical and now shows all 18 nodes. Scenario 12's historical description incorrectly says the base fixture was vertical at width 100; the archived renderer already drew it horizontally.
- Vertical follow-up: all 25 render calls behind the original 23 snapshots were byte-identical (58 plain/themed comparisons). The fixtures and fresh corpus below agreed except for 240 renders of 120 deliberately ambiguous vertical cases, each showing a shared `café-…` stem before the fix; the regression test confirms that ambiguous compact rows wrap and distinguish the labels afterward. Strict decoder exceptions now pin the two observed legacy skews (`g=88`, widths 100 and 160).
- Dedupe: shared edge colours and horizontal glyphs, loop badge widening and cell assembly, and barycenter ordering; route planning remains separate. Zero byte differences across the original snapshots, the committed SHA-256 corpus (180 pinned cases, unchanged digests), and 13,704 additional plain/themed before/after comparisons: 12 fixtures at every width 40–200, 1,600 fresh seeded DAGs at three width/height pairs each (covering widths 40–200 and heights 4–24), and the 120 ambiguity probes. An additional instrumented run compared 35,879 renders with no differences; only its wall-clock assertion failed because the instrumentation renders each call repeatedly. The uninstrumented test passed in the focused set.
- Left as documented: dense-to-extended migration is out of scope; the optional `parked agent … exited` diagnostic remains unchanged.

## Final verification note (orchestrator; merge 3ba18a7, ticket head 48d8908)

- Review: three Opus medium rounds. Round 1 PASS with non-blocking items (one of them the `lanes.test.ts:1832` finding below). Round 2 FAIL: one blocker, test-only (the fixture rewrite of section 5d of the B2 test in `lanes.test.ts` could not fail). Round 3 PASS after restoring the original 5d block and adding a 250 ms wait before the "cleared fault must not schedule another retry" assertion; mutation checks (busy fault, corrupt fault, late extra retry) each fail the test; `lanes.test.ts` 14/14 on five runs.
- Builders: the pi builder (gpt-6.2-sol) built ticket 07 and its first fix round; its usage limit ran out during round 2, and a Claude `senior_builder` subagent made the last test-only commit (48d8908), as the user chose.
- Tests at the merged head: focused 17 files 816/816 (reviewer, worktree and `git archive` copy); `node bootstrap/run-tests.ts runtime` 60/60; deterministic run 1,804/1,807 with only the three `hc-live-isolation` failures (they fail in the hc caller cgroup).
- **Correction to earlier notes:** `lanes.test.ts:1832` was NOT a baseline failure. It passes on `62c0c26` and `1cfe6b8` and fails from ticket 00's merge (`41e21ab`): ticket 00's always-on release scan claims an offer left on disk, so the first follow-up in the old fixture is a `bootstrap-pane-wake` (`display: true`), not the ownership-admit retry. The reviewer proved the retry path still works (four product mutations caught) and that this was a stale fixture; fixed in `d71adb1`/`48d8908`. Tickets 02, 03 and 06 repeated "baseline" because their bases already contained ticket 00.
- Environment note: running the `tools`/`docs` suites with `HC_TERMINAL_ID` set (as in any hc pane) makes the host pick the hc backend while the fixtures' `PATH` has only `pi`/`herdr` stubs (46 failures); always run with `env -u HC_TERMINAL_ID -u HC_SESSION -u HC_SOCKET -u HERDR_ENV -u HERDR_PANE_ID`. Pre-existing; a later change could make the fixtures clear those variables.
- Open, not blocking: a pane-wake cross-process test failed once under load on the `62c0c26` archive (passes alone): possible race, tracked in the release notes; section 4 of the B2 test has a join-poll half that cannot fail (pre-existing); some factory docs still say "standalone" for runs without a factory (the glossary bans only "Standalone run" and "unmanaged run").
