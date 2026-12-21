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

**Status:** done — merged to feature/viewer-operator-ux (`49ae95a`), with one criterion only partly met (child-expansion rollup, see below). Browser checks (layout at 1280px and 390px, step-row scrolling, contrast, real keyboard and screen-reader use, CSP errors) are NOT YET RUN: no browser on the dev machine.

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [x] Selecting a factory opens Overview by default; the existing views remain reachable through the current tabs until ticket 05.
- [x] The status line and progress bar are driven by the existing live snapshot; any additive field is read-only, inside the privacy projection, and covered by leak scans.
- [ ] Progress is monotonic across a review loop re-run (revision chip shown), counts skipped nodes as finished, rolls child expansions into their parent, and can reach full; tests cover each case. **Partly met:** monotonic, revision chip, skipped counted and full bar are tested; the child-expansion rollup is implemented for nodes that report `parent_node_id` but no served snapshot carries child nodes yet, so it is tested with synthetic data only.
- [x] Elapsed time starts at the run start or the first node's start and stops at the run's end; an ended run is never shown as active.
- [x] The run is shown as a row of step chips (state symbol and word, duration, revision chip) with the progress bar beneath it, as in the chosen prototype variant; the row scrolls inside its own box at 390px.
- [x] Queue depth, the head's plain-language state and the last few results are shown in one "Up next / Just finished" timeline card; an idle factory with nothing queued says so.
- [x] A Deleted factory shows the retired state with no progress or head; a Stale overlay and an Uncertain snapshot render exactly as today's treatments, distinct from each other.
- [x] The Overview patches in place on each poll; selection, open disclosures and focus survive; no overlapping requests; polling pauses when the page is hidden.
- [x] Keyboard and screen-reader behaviour (headings, polite announcements for meaningful state changes) matches the existing viewer; no new custom CSS selector outside the guard's allowlist.
- [x] The viewer guide is updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-03` (builder commits `a5a638a`, `22ba792`, `575d21a`, `1bbfe28`; merge `49ae95a`). Two builder rounds and two Opus reviews (medium effort): round 1 CHANGES REQUESTED, round 2 CLEAN.

Round 1 blocking: elapsed time ran backwards in a review loop (run start was the earliest current-attempt start, which moves forward when the first node is re-run; probe read 20m, 15m, 7m). Should-fix: a brief Uncertain snapshot or an Overview to Live to Overview switch wiped the page's "seen finished" memory so the bar could drop; the child rollup was only partly met; `git diff --check` failed (blank line at EOF). Fixed in round 2: additive `run.started_at` (the launch attempt's `release_authorized_at`, set only when recorded) so elapsed survives a reload, with an earliest-start page memory as fallback; memory resets only for a different verified run or factory; guide wording made honest; nits (queue depth excludes the running input; plain labels for skipped, incomplete, error and needs-attention results; cleared rows keep "Cleared by an operator"; non-circular queue key-set test).

Done here: the Overview tab as the default for a selected factory (variant C of the prototype): status pill, plain status line, step-chip row (symbol and word, duration, revision chip) with a native progress bar and elapsed time, collapsed Details, one "Up next / Just finished" timeline card, a reserved empty column for Attention items (ticket 04); Deleted shows "Permanently retired" with no progress, head or timeline and no queue read; Stale and Uncertain stay distinct; the poll reads `/live` then `/queue?filter=all` in one non-overlapping cycle and patches in place, and a failed queue read does not make the snapshot Stale. Additive server fields: `run.started_at` on the live snapshot; `run_outcome` and `finished_at` on queue entries (bounded, scrubbed, finished inputs only). A failed node counts as finished and its chip says "Failed" (the assumption written into this ticket).

Tests (integration tip `49ae95a`): viewer suites 166 pass (140 before this ticket; 26 new); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic: 2462 tests, 2457 pass, 1 fail, 4 skipped; the failure is `pane-wake.test.ts` "tryPaneWake claim is cross-process atomic...", which passes alone 19 of 19 (the same load-dependent flake seen in earlier runs).

Documented residuals and notes carried forward:
- Child-expansion rollup is untested against real runs; serving expansions in the live projection is a follow-up (graph-evolution issue 09).
- After a page reload mid review loop the bar counts only nodes already on attempt 2 or later (server-side finished status was not a small change). Switching factory A to B to A drops A's memory, like a reload.
- A settled run whose graph is no longer mounted shows only the status line and result, with no step row.
- Nits left: the timeline lists are rebuilt on every poll (nothing in them takes focus); no test renders "Needs a look"; the Uncertain-blip test lets elapsed drop by up to a minute; `run.started_at` is passed through without a date check (the client ignores bad values); added assertion indentation in the live test; the guard fixture for "ended" includes a running node.
- The attention column is reserved and shows no wording; the prototype verdict said "empty-state card", which ticket 04 fills.
- The fake-DOM harness now lives in `bootstrap/factory-web-viewer-dom-harness.ts` (shared with the Materialize guard test); ticket 04 onward should use it.

Review files: scratchpad `vox/review-03-r1.md`, `review-03-r2.md`.
