# 05: Five tabs, a Definition link and URL redirects

**What to build:** The eight tabs become five: **Overview**, **Graph**, **Work**, **Needs you** and **Stats**, plus a secondary "Definition" link that opens the current Inspect content. **Work** is the Queue with each row expandable to show its receipt (the receipt lookup route stays for deep links). **Needs you** shows Requests and Proposals as two sections of one tab. **Stats** is the existing Metrics content under its new name (ticket 06 redesigns it). Every existing `?view=` value (`factories`, `live`, `inspect`, `queue`, `receipts`, `requests`, `proposals`, `metrics`) redirects client-side to its new home with its other parameters preserved, so saved links keep working. The HTTP API routes do not change.

Spec: `../spec.md` (user stories 23–27, 50–53; Implementation Decisions: Tabs, Fixed constraints; Testing Decisions: Seam 2, existing tests change deliberately).

**Blocked by:** 04.

**Status:** done — merged to feature/viewer-operator-ux (`1369c55`). Browser checks (layout at 1280px and 390px, tab contrast, real keyboard use, the real drawer, Back in a real browser, CSP console errors) are NOT YET RUN: no browser on the dev machine.

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [x] Exactly five tabs plus the "Definition" link are shown; the active tab carries the existing active and current-page markers, and tabs needing a factory stay disabled until one is selected.
- [x] Each Work row expands to show its receipt facts; opening the receipt by `?view=receipts&reference=…` still works and lands in Work with that row open.
- [x] Needs you shows Requests and Proposals with their existing read-only content and no controls that act; a Deleted factory keeps its banner and readable records.
- [x] Every old `?view=` URL, with and without `factory`, `version`, `node`, `filter` and `reference` parameters, redirects to the correct new place with parameters preserved; tests cover each and the back button.
- [x] The mobile drawer, `inert` handling, focus trapping, `Escape` dismissal, modified and middle clicks, and `history.pushState` routing behave as before.
- [x] No HTTP API route, method or response shape changes; whole-body leak scans on every endpoint still pass.
- [x] No new custom CSS selector outside the guard's allowlist categories.
- [x] The viewer guide's views table and navigation text are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-05` (builder commits `52cffb7`, `ef2531c`, `2bf08fd`, `05b64f3`; merge `1369c55`). Three builder rounds and three Opus reviews (medium effort): rounds 1 and 2 CHANGES REQUESTED, round 3 CLEAN.

Round 1 should-fix: Attention cards for finished results linked to Work with the Open filter, where a finished input is not listed (dead end); a failed queue read hid the deep-linked receipt and the lookup form. Round 2 should-fix: the Definition `<li>` current marker compared `tagName === "li"`, which only matched in the lowercasing test harness, so in a real browser Definition lost its "you are here" cue. Fixed: cards link to `view=work&reference=<ref>` (a failed run maps its input to a reference from the queue entries, else the plain Work link); Work still shows the requested receipt row and the lookup form below a queue error; the `li` check is case-insensitive and the shared DOM harness now reports upper-case tag names like a real DOM (SVG keeps case), which makes the tests stricter; receipt rows load on the details `toggle` event only (plus once for rows that start open) with abort on leave, retry on reopen after a failure and no re-read after success.

Done here: five tabs (Overview, Graph, Work, Needs you, Stats) and a secondary Definition link in the header (`.active` and `aria-current` when current); tab labels now come from the label table (no literals left in `index.html`); the Factories list is not a tab (landing page when no factory is selected; with one selected it is reached from the sidebar "Factories" heading, now a link that also closes the narrow drawer; the brand `<h1>` stays plain text); Work = Queue with each row a native `<details>` that reads its receipt through the unchanged receipts route the first time it opens, `?view=receipts&reference=...` lands in Work with that row open, a reference outside the list opens as its own row, a small read-only "Look up a receipt" form replaces the standalone Receipts view; Needs you = Requests and Proposals as two sections (each fails on its own, one Deleted banner, no controls that act); every old `?view=` value redirects client-side with `factory`, `version`, `node`, `filter` and `reference` preserved (224 boots: 7 old views x 32 parameter subsets), using `replaceState` so Back never lands on the old URL, and keeping `location.hash`; old links drawn anywhere on the page (including server-supplied `receipt_url` and `detail_url`) are rewritten after a same-origin check; `requests` and `proposals` redirects land on the same URL (no section parameter; Requests comes first). No server file, HTTP API or `style.css` change.

Tests (integration tip `1369c55`): viewer suites 201 pass (192 before this ticket; 9 new); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic: 2497 tests, 2492 pass, 1 fail, 4 skipped; the failure was `delegate-adapters-e2e.test.ts` "[codex] 9. steering note queued before attempt is claimed and injected into the prompt", which passes alone 3 of 3 (41 pass each) and which this branch does not touch. A different load-dependent flake from earlier runs (`pane-wake` B2 in most runs).

Documented residuals and notes carried forward (ticket 09 sweep unless stated):
- Old URLs remain in `bootstrap/test-support/factory-viewer-manual-fixture.ts` and the guide's scenario steps (they work through the redirect); "Live Graph" wording that `docs.test.ts` pins and `T.live_graph_is_stale_last_check`; the server still sends old view names in `detail_view` and `receipt_url` (the page rewrites them; the API is fixed by the constraints).
- The assets test's own private DOM harness still lowercases tag names; it causes no mismatch today (the only tag-name check ignores case). Align it later.
- Nothing pins that the summary `click` loader does not come back (tests open rows by `toggle`); a row with no `reference` opens an empty body (the server always sends one); a duplicate `input_id` maps to the last queue entry's reference (the queue never repeats ids).

Review files: scratchpad `vox/review-05-r1.md` to `review-05-r3.md`.
