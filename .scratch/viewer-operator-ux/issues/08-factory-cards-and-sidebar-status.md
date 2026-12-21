# 08: Factory cards and sidebar status dots

**What to build:** The Factories page shows a card per factory with its state, a one-line status, queue depth and attention count, and each sidebar row shows a status dot, so the operator can see which factory needs them from any tab. `GET /api/factories` gains an additive `summary` object per factory (state, one-line status, queue depth, attention count), computed read-only from the same sources as the Overview. While the page is visible, the list and sidebar refresh on a poll. Deleted and damaged entries keep their existing sections and wording; a damaged entry shows "evidence unavailable" in place of a summary.

Spec: `../spec.md` (user stories 45–48, 50–55; Implementation Decisions: Factories page and sidebar, Fixed constraints; Testing Decisions: Seams 1 and 2).

**Blocked by:** 04.

**Status:** done — merged to feature/viewer-operator-ux (`9ed8fcf`). Browser checks (cards and dots at 1280px and 390px, rendered dot contrast, focus rings, drawer behaviour, hide/show request pausing in DevTools, Stale banner with the viewer stopped, behaviour at scale, VoiceOver/screen-reader live-region checks) are NOT YET RUN: no browser on the dev machine. Light-only contrast verified against the vendored CSS; dark mode is N/A (the viewer has no dark mode).

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`). Round 1/2 review of Ticket 08 ran in Antigravity on the session's model with the owner's approval after the prior Opus reviewer was stopped.

- [x] `GET /api/factories` returns `summary` for each active factory without changing any existing field; a damaged entry returns "evidence unavailable" and no invented summary; existing consumers and tests of the response still pass.
- [x] The summary's state, queue depth and attention count agree with the same factory's Overview and Work tab for the same fixture.
- [x] The Factories page shows one card per factory with state pill, one-line status, queue depth and attention count; Deleted and damaged sections keep their wording and the collapsed Deleted section.
- [x] Each sidebar row shows a status dot that carries a word or symbol (not colour alone) and a text alternative; it refreshes without stealing focus or resetting the drawer, and the poll pauses when the page is hidden with no overlapping requests.
- [x] Opening a factory from a card goes to its Overview (or Definition for a damaged entry), as the sidebar does today.
- [x] The summary stays inside the privacy projection and the response stays read-only; whole-body leak scans on every endpoint still pass.
- [x] No new custom CSS selector outside the guard's allowlist categories.
- [x] The viewer guide's Factories section and HTTP API contract are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-08` (builder commits `0f9e83f`..`a4f59c8` and round 1 fix commit `11a57b2`; merge `9ed8fcf`). Independent read-only review ran two rounds: round 1 CHANGES REQUESTED (3 should-fix, 2 minor nits), round 2 CLEAN.

Round 1 should-fix: sidebar row accessible name duplicated the attention count (`"Status: Running; 1 item needs attention"` next to `"1 to look at"`); Factories page left `#content` at `aria-live="polite"` during 10 s polls (unlike Overview/Graph); `patchFactoryCard` never updated `card.link` after a factory rename. Nits: `runInContext` load call had no timeout; the 10 s list-poll cadence appeared only in the manual checklist, not section prose. All fixed in `11a57b2`: `sidebar_status_alt` simplified to `Status: ${p1}`; `render()` sets `#content` `aria-live="off"` for `factories` (restored to `"polite"` elsewhere, with `role="alert"` on errors); `patchFactoryCard` calls `setTextIfChanged(card.link, ...)`; `summary.ts:50` passes `{ filename: "safe.js", timeout: 1000 }`; guide prose documents the 10 s poll cadence and visibility pause.

Done here: additive `summary` object per active factory on `GET /api/factories` computed in `factory/viewer/summary.ts` by loading `assets/safe.js` in a restricted `node:vm` sandbox (`{ URLSearchParams }` only, timeouts on load and call, JSON round-trip copy out, per-factory `try/catch` isolation, capped at 64 factories and 2 s per request), reusing `summarizeFactoryCard`, `summarizeAttentionItems`, `splitQueueEntries` and `summarizeRunProgress`; damaged entries show "evidence unavailable" and no invented summary; Deleted entries keep their collapsed section and carry no summary. Factories page renders one card per factory (state pill, one-line status, queue depth, attention count, real links to Overview or Definition) and sidebar rows carry a status dot chip with symbol, word and `aria-label`. Both patch in place on a 10 s visibility-aware, non-overlapping `"list"` poll scope reusing `computeNextPollAction`. Nine new labels covered by the marker test (mutation-verified by replacing each with a literal). `style.css`, `index.html` and CSP unchanged.

Contrast (recomputed in test and review, light only): ok 7.00:1, warn 10.66:1, error 5.75:1, info 7.56:1, muted 8.66:1, stale 9.09:1. Dark contrast is N/A.

Tests (integration tip `9ed8fcf`): viewer suites 244 pass, 0 fail (231 before this ticket; +13 new); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic (sandboxed): 2540 tests, 2526 pass, 4 fail, 10 skipped; the 4 failures (`delegate-antigravity-live.test.ts`, `run-tests.test.ts`, two in `test-harness.test.ts`) are descendant/process-group reaping checks and the 6 extra skips are `# requires a user scope` inside the sandbox. Re-running those 3 files outside the sandbox gave 34 pass, 0 fail, 1 skipped (opt-in live Antigravity test).

Documented residuals and notes carried forward (for ticket 09 / follow-ups):
- `docs/factory-web-viewer.md:108` still says "No HTTP response changed" (pre-existing from ticket 02; ticket 09 sweep).
- Starvation past `SUMMARY_MAX_FACTORIES` (64): fixed index-0 iteration leaves factories past index 63 reading "evidence unavailable" (they remain listed in the sidebar; documented in Known limits). Rotating cursor / single-flight coalescing / TTL cache across concurrent tabs are follow-ups.
- Card progress (`safe.js:2106`) has no monotonic memory across polls (documented in Known limits).
- `liveSnapshot` `unreleased` reason (`live.ts:269`) includes `unreleased.attempt_id` when `blocking_kind` is empty (pre-existing in `/live`).
- Harness `fireTimers()` (`bootstrap/factory-web-viewer-dom-harness.ts:454`) leaves fired IDs in its map, inflating `activeTimers()` after firing.
- Builder's r1 report said "two assertions in `factory-web-viewer-assets.test.ts`"; actually three lines changed (`2022`, `2067`, `2238`), all verified strict.

Review files: scratchpad `vox/review-08-r1.md` and `review-08-r2.md`.
