# Handoff: viewer-operator-ux implementation (written 2026-12-21)

For the next session. Read this first, then `spec.md` in this folder and `ORCHESTRATION.md`. Note that `ORCHESTRATION.md`, the ticket Status lines and the verification notes exist only on the integration branch, so read them in the integration worktree: `/home/deplague/.cache/viewer-operator-ux-work/integration/.scratch/viewer-operator-ux/`. The copies of `issues/` in this main-tree folder are stale (all tickets still read ready-for-agent). The repo is `/home/deplague/.pi/agent/extensions` (Pi agent extensions), branch `main`.

## What this effort is

The read-only Factory Web Viewer showed too much meta information, which made progress, statistics and issues hard to read. The redesign is operator-first: answer first, evidence under a native "Details" disclosure. The spec (`spec.md`, 59 user stories) and nine tickets (`issues/01..09-*.md`) came out of `/engineering` grill-with-docs, to-spec, to-tickets and prototype. The owner chose prototype variant C (the pipeline strip Overview). The owner then asked for `implement-spec` over the whole spec. The route they chose is **Claude Code subagents**: a fresh `builder` subagent per ticket in its own worktree, worked serially, each followed by an independent read-only Opus `reviewer` at medium effort. The orchestrator implements and reviews nothing itself.

## Where things are

| Item | Value |
|---|---|
| Integration branch | `feature/viewer-operator-ux` |
| Integration worktree | `/home/deplague/.cache/viewer-operator-ux-work/integration` |
| Integration tip | `cd0ee09` (tracker commit marking ticket 07 done) |
| Prototype (kept as a primary source, never merges) | branch `prototype/viewer-overview`, worktree `/home/deplague/.cache/viewer-operator-ux-work/prototype`, commit `65a5e44` |
| `main` | untouched. Nothing is pushed. |

**Merged and closed (tickets 01 to 07):** 01 prototype (done); 02 label table and Details disclosure (merge `26651c7`); 03 Overview pipeline strip (`49ae95a`); 04 Attention items (`cadd60c`); 05 five tabs and URL redirects (`1369c55`); 06 Stats tiles, charts and Evidence (`1e119b9`); 07 Graph panel, durations and status key (`d7802b1`). Each ticket file under `issues/` has its Status line set to done and a "Verification note" with the review history, residuals and carried-forward notes. Read those notes: they record conventions and traps.

**Ticket 08 (factory cards and sidebar status dots): BUILT, NOT REVIEWED, NOT MERGED.**
- Branch `ticket/vox-08`, worktree `/home/deplague/.cache/viewer-operator-ux-work/wt-08`, final commit `a4f59c8`, on top of `cd0ee09`. Tree clean, `git diff --check` clean.
- The builder reported: viewer suites 242 pass (baseline 231), docs 17 pass, typecheck UNVERIFIED, deterministic 2538 tests with 1 failure (the known `pane-wake` B2 flake, 19 of 19 alone).
- The builder's report is at `/tmp/claude-1000/s/838478186370/scratchpad/vox/report-08.md`. That scratchpad may be gone; a copy of the brief, the review prompt and the builder rules sits beside this file (see below).
- The Opus reviewer for ticket 08 (agent id `a06b844b8a8407d1c`) was **stopped by the owner** partway through. No review output exists. The owner has not said to continue or to skip. Ask them, or if told to continue, start a fresh reviewer from `review-prompt-08.md`. Do not merge 08 without an independent review unless the owner explicitly says so.
- Things the review prompt asks the reviewer to push on, and which I would watch myself:
  - The server computes each factory's `summary` by loading the page's own `safe.js` inside `node:vm` (new file `factory/viewer/summary.ts`). Judge the sandbox: plain data in, no `require` or process, timeouts, prototype pollution, a hostile field, results copied out as plain JSON, and per-factory failure isolation. A shared pure module may be the better shape.
  - The list is capped at 64 factories and 2 s per request. What happens to the 65th factory? An operator must never see a factory vanish from the sidebar.
  - A 10-second list poll re-reads every factory. Only 4-factory fixtures were timed (2 to 5 ms).
  - Agreement of the summary with the same factory's Overview, queue read and attention for blocked, running, idle, Uncertain, finished, failed, Deleted and damaged fixtures.
  - Poll behaviour: visibility pause, no overlapping requests, a timer leak on factory switch, focus and drawer survive a poll, no screen-reader spam.
  - Two existing assertions in `factory-web-viewer-assets.test.ts` were edited to allow the one list-poll timer (read that diff for weakening).
  - Every new label needs a marker-test state (see "Recurring problems" below).

**Ticket 09 (docs, acceptance checklist, stale-claims sweep): NOT STARTED.** Blocked by all the others. See `issues/09-*.md`.

## Residuals that ticket 09 and the final review must pick up

Collected from the tickets' verification notes. The full lists are in each ticket file.
- Old `?view=` URLs still appear in `bootstrap/test-support/factory-viewer-manual-fixture.ts` and in the guide's scenario steps (they work through the redirect). The "Live Graph" wording that `docs.test.ts` pins and `T.live_graph_is_stale_last_check` still need a sweep. The server still sends old view names in `detail_view` and `receipt_url`; the page rewrites them and the API is fixed by the constraints.
- The guide gives the Attention notice order backwards: "unconfirmable evidence, then uncertain requests". The code puts uncertain requests first and the evidence notice last.
- Ticket 04: items past the 5000-item scan bound are dropped silently; the evidence notice can fall outside the 50 shown.
- Ticket 06: `stats_of_runs` ("N of M runs", the First-pass tile's denominator) has no marker-test state; give one guard Stats state an available first-pass rate. A shared size limit for the metrics payload and `/factory metrics --json` is an open follow-up (`cycle_time_series` and `outcomes.records` are unbounded; the page draws only the latest 100 points).
- Ticket 05: the assets test's private DOM harness still lowercases tag names (the shared harness upper-cases HTML tags and keeps SVG case).
- Ticket 03: the child-expansion rollup was only tested on synthetic data; nothing produces `parent_node_id` yet. Ticket 07 does not aggregate child-expansion durations either.
- Ticket 07: `aria-live="off"` inside a polite parent is inconsistent on VoiceOver and Safari (manual screen-reader checklist).
- Ticket 01's own 1280px, 390px and light/dark check was never run.
- Upstream, out of scope: a server-side cap on attention items, ageing settled failures out of Inspect's own summary, telling Direction requests apart from exhaustion requests.

## Not verified anywhere

- **Typecheck:** `node bootstrap/run-tests.ts typecheck` reports UNVERIFIED. The Pi package at `/usr/lib/pi` has no valid TypeScript declarations on this machine. It is reported as unverified in every report, never as a pass. Installing declarations needs the owner's go-ahead.
- **Browser checks:** no browser is installed, so every layout (1280px and 390px), contrast-as-rendered, keyboard, screen-reader, drawer and CSP-console check is "NOT YET RUN" and listed in the guide's manual checklist. Nothing here may claim how the viewer looks. The viewer has no dark mode, so the "light and dark contrast" wording in tickets is met for light only (dark is N/A); say so rather than "passed".

## Test baselines (integration tip `d7802b1`, before ticket 08)

- Viewer suites: `node --test --experimental-strip-types --test-force-exit --test-timeout=60000 bootstrap/factory-web-viewer*.test.ts bootstrap/factory-viewer-command.test.ts bootstrap/delegate-viewer.test.ts` gives 231 pass.
- Docs: `bootstrap/docs.test.ts` gives 17 pass.
- Deterministic: `node bootstrap/run-tests.ts deterministic` gave 2527 tests, 2523 pass, 0 fail, 4 skipped (missing-capability skips).
- Load-dependent flakes rotate between full runs and each passes alone: `pane-wake` B2 (fails in most runs, 19 of 19 alone), `delegate-runner`, `delegate-adapters-e2e` (codex steering), `command-node`, `antigravity-live`, `delegate-viewer`. Rerun a failing file alone and record that. Never report them as passes of the full run. One pre-existing failure from the very first baseline (`delegate-runner` required-artifact test) was seen only before ticket 02 and not since.

## How the loop works (and why)

Per ticket: create a worktree `wt-NN` on branch `ticket/vox-NN` from the integration tip; write `brief-NN.md` and spawn a `builder` subagent that reads it plus `builder-rules.md`; on its report, **verify the tree, `git status` and `git diff --check` yourself** (builders have twice reported results that did not match reality); write `review-prompt-NN.md` and spawn a read-only `reviewer` (model opus, effort medium); on CHANGES REQUESTED, send the findings to the same builder via SendMessage, then send only the new delta to the same reviewer; on a clean verdict, merge with `git merge --no-ff`, run the viewer, docs and deterministic suites on the merged tip, mark the ticket done (Status line, tick verified criteria only, add a verification note with residuals), commit that on the integration branch, remove the worktree and branch.

**A third failed review round goes to the owner** with AskUserQuestion (it happened once, ticket 02; they chose "fix it, quick check, then merge"). Other owner decisions: merging the integration branch to `main`, any push, a builder tier change, a spec/ticket conflict, installing Pi declarations.

## Recurring problems the reviewers keep finding

Brief builders about these up front:
- **Unrendered or vacuous label-table coverage.** Reviewers found new labels with no marker-test state in tickets 02, 06, 07 and probably 08. Ask for a state per new label and proof that a literal swap fails.
- **Tests that pass vacuously.** Ticket 07's "facts only under Details" test stripped every `<details>`. Ticket 04's weak assertions were similar. Ask for mutation proof on a scratch copy.
- **Harness versus browser mismatches.** The tag-name case bug in ticket 05; one-letter units under the marker test's two-letter floor in ticket 06.
- **Caps and windows applied in the wrong order** (ticket 04) and unbounded series (ticket 06).
- **Builders reporting results that do not match reality.** Verify before review.

## Remaining plan

1. Resolve ticket 08 with the owner (continue the review, or direct otherwise). Review rounds, fix, merge, run suites, mark done.
2. Ticket 09: docs, the acceptance checklist and the stale-claims sweep (including the residuals above).
3. Run `/code-review` on the whole integration branch against `main`, and report the branch to the owner.
4. The owner decides whether to merge to `main`. Do not push. Do not merge without their say.
5. Clean up: remove the remaining worktrees under `/home/deplague/.cache/viewer-operator-ux-work/` (keep the prototype worktree as a primary source).

## Uncommitted state on `main` to reconcile at merge time

In the main working tree: `GLOSSARY.md` (added **Attention item**; narrowed **Outstanding attention**) and `.scratch/viewer-operator-ux/` (spec, tickets and this handoff) are uncommitted, as duplicates of what the integration branch already commits. `.scratch/delegate-wrappers/issues/08-claude-code-adapter.md` was modified before this effort and is not mine. `.pi/` was already untracked. A merge to `main` may stop on "untracked files would be overwritten": delete or reconcile the main-tree duplicates first, and tell the owner.

## Other notes

- The repo-root `ORCHESTRATION.md` (2026-12-12) assumes a Pi orchestrator and a Pi `bootstrap_generate` builder graph, which cannot be called from a Claude Code session. That is why the owner chose Claude Code subagents. The auto-memory index (builder tiering, agy-based notes) predates this route and may need an update.
- Standing user preferences: create files with the Write tool (not Bash mkdir); update `bootstrap/README.md` and `bootstrap/HOST.md` when relevant; after widget, persona or Bootstrap changes sync `~/.agents/skills/orchestrator`. Never put the user's email or personal details in external requests.
- Subagent ids from this session (builders and reviewers) are unlikely to be resumable in a new session. Start fresh agents from the briefs and review prompts.

## Files saved next to this one

Copies of the scratchpad prompts that the next session will want, since the scratchpad can be cleared: `handoff-builder-rules.md`, `handoff-brief-08.md` and `handoff-review-prompt-08.md`.
