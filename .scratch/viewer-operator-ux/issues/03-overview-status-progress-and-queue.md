# 03: Overview: status line, progress, elapsed time and queue

**What to build:** Selecting a factory opens a new **Overview** tab as the default. It shows a plain-language status line ("Running, step 3 of 7: reviewer"), a progress bar of nodes finished out of the run's bound-version graph (skipped nodes count as finished; the bar never moves backwards; a node re-run by a review loop shows a "revision N" chip; child expansions roll up into their parent's subtree count), elapsed time from the run's start (falling back to the first node's start, stopping at the run's end), the queue depth and what is at the head, and the last few results. A **Deleted factory** says it was permanently retired and shows no progress. A Stale overlay (client refresh failure) and an Uncertain snapshot (server-side evidence state) keep their current distinct treatment. The Overview polls on the same visible-page cadence Live Graph uses and patches in place. Follow the owner's verdict on the prototype (ticket 01) noted below.

**Prototype verdict (ticket 01, 2026-12-21):** the owner chose **variant C, the pipeline strip**. Primary source: branch `prototype/viewer-overview` (commit `65a5e44`, `prototype/viewer-overview/index.html`); do not reuse its code, rewrite it under production constraints. What C means for this ticket:
- Below the status line the run is drawn as a **row of step chips** (one per node of the bound-version graph): symbol and word for the state (Done, Running, Waiting for you, Failed, Not started, never colour alone), the node's duration, and a "revision N" chip on a re-run node. The progress bar sits under the row ("N of M steps finished", elapsed time). The row scrolls sideways inside its own box on a narrow screen; the page itself never scrolls sideways.
- Queue and Recent results are **one combined timeline card**: "Up next" (queue head first, with its plain state) above "Just finished" (last few results with outcome and age), instead of two cards. An empty queue says "Nothing queued."
- The attention list sits beside the timeline (ticket 04 fills it; this ticket reserves its place and shows an empty-state card).
- The status pill, one-line status and name sit above the chips; the collapsed "Details" disclosure sits under the progress bar and opens by itself when the bound version differs from the current one or evidence is damaged.
- An idle factory shows no chip row; the card shows the plain "Idle" status and the time of the last result.
- **Not settled by the prototype:** whether a failed node counts as finished for the progress bar (assume it does, since it is terminal, label it "Failed" in its chip, and say so in the verification note); Deleted, Stale and Uncertain treatments; real Attention items.

Spec: `../spec.md` (user stories 1–10, 22, 48–50, 53; Implementation Decisions: Overview content, Progress, Deleted and uncertain factories, Fixed constraints; Testing Decisions: Seams 1 and 2).

**Blocked by:** 01, 02.

**Status:** ready-for-agent

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [ ] Selecting a factory opens Overview by default; the existing views remain reachable through the current tabs until ticket 05.
- [ ] The status line and progress bar are driven by the existing live snapshot; any additive field is read-only, inside the privacy projection, and covered by leak scans.
- [ ] Progress is monotonic across a review loop re-run (revision chip shown), counts skipped nodes as finished, rolls child expansions into their parent, and can reach full; tests cover each case.
- [ ] Elapsed time starts at the run start or the first node's start and stops at the run's end; an ended run is never shown as active.
- [ ] The run is shown as a row of step chips (state symbol and word, duration, revision chip) with the progress bar beneath it, as in the chosen prototype variant; the row scrolls inside its own box at 390px.
- [ ] Queue depth, the head's plain-language state and the last few results are shown in one "Up next / Just finished" timeline card; an idle factory with nothing queued says so.
- [ ] A Deleted factory shows the retired state with no progress or head; a Stale overlay and an Uncertain snapshot render exactly as today's treatments, distinct from each other.
- [ ] The Overview patches in place on each poll; selection, open disclosures and focus survive; no overlapping requests; polling pauses when the page is hidden.
- [ ] Keyboard and screen-reader behaviour (headings, polite announcements for meaningful state changes) matches the existing viewer; no new custom CSS selector outside the guard's allowlist.
- [ ] The viewer guide is updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
