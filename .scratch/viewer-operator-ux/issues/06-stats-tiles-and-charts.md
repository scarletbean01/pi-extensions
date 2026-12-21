# 06: Stats: headline tiles, three charts and an Evidence section

**What to build:** The **Stats** tab opens with four headline tiles (runs settled, first-pass approval, typical cycle time, outcomes) and three small inline-SVG charts: cycle time per input over time, outcomes (merged, reverted, abandoned, escaped-defect, unrecorded), and the token split (input, cache, output). A metric with no usable sample reads "No data yet", never zero; withheld speed or token figures are explained plainly. The existing tables (store-only speed, quality, token ledger, outcome records), the unavailable-reason table and the "matches `/factory metrics --json`" note move under a collapsed "Evidence" section, which also holds a data table for each chart. Charts are drawn by the page's own script (no library, no inline script, strict CSP unchanged), follow the `dataviz` skill's palette and rules, carry text alternatives, and never rely on colour alone. If the existing metrics payload lacks the per-input series the charts need, the endpoint gains additive fields inside its existing privacy projection and stays the shared source with `/factory metrics --json`.

Spec: `../spec.md` (user stories 33–40, 50–55; Implementation Decisions: Stats, Fixed constraints; Testing Decisions: Seams 1 and 2, leak tests).

**Blocked by:** 05.

**Status:** done — merged to feature/viewer-operator-ux (`1e119b9`). Browser checks (layout at 1280px and 390px, real colour contrast, screen reader, CSP console errors) are NOT YET RUN: no browser on the dev machine. The light-and-dark contrast wording of criterion 2 is met for light mode only; dark mode is N/A because the viewer has no dark mode.

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [x] Four tiles render from seeded metrics; each shows a value with its denominator, or "No data yet" with no zero shown for an unavailable metric.
- [x] Each chart renders as inline SVG from the page's own script, has a text alternative and a visible title, uses a palette that passes light and dark contrast, and is distinguishable without colour.
- [x] A chart with no data shows an explicit empty state instead of an empty axis; withheld speed and token figures show the plain explanation.
- [x] The Evidence section is native, collapsed by default (opening itself for evidence-unavailable states), and contains the previous tables, the 17 unavailable reasons, the ledger, outcome records and a data table per chart; all previously asserted strings still appear there.
- [x] Any additive metrics field passes the existing privacy projection (no `recorded_by`, digests, outcome ids or full history bodies); the endpoint stays `GET`-only and identifier-only, and viewer and `/factory metrics --json` still agree on shared figures.
- [x] At 390px the tiles and charts fit with no horizontal page scroll; the layout is verified as far as a headless check allows and the rest recorded as "not yet run".
- [x] No new custom CSS selector outside the guard's allowlist categories; no external request; strict CSP unchanged.
- [x] The viewer guide's Metrics section is rewritten for Stats; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-06` (builder commits `e327f8c`, `c0dee3a`, `d8090bf`; merge `1e119b9`). Three builder rounds and three Opus reviews (medium effort): rounds 1 and 2 CHANGES REQUESTED, round 3 CLEAN.

Round 1 should-fix: bar value labels clipped for token totals of 10M or more; bars spent colour on identity (slots 1 to 4) against the dataviz rule for one series over nominal categories; chart empty states disagreed with the tiles when evidence was counted unavailable; `cycle_time_series` unbounded on the page. Round 2 should-fix: the label-table marker test had no state rendering the truncation note or the compact K/M/B units (replacing them with literals still passed). All fixed and each fix proven against a scratch-copy mutation: compact labels (`12.3K`, `12.3M`, `1.0B`) with a wider right margin and a test with 12.3M, 123M and 999,999,999; every Outcomes and Token split bar uses the slot-1 blue with neutral grey only for Unrecorded; the cycle and token charts use the tiles' unavailable-count rule ("Can't confirm this chart" versus "No data yet"); the page draws and lists the latest 100 cycle-time points and says "Showing the latest 100 of N inputs." in the chart text and above the Evidence table; marker states "metrics large" and "metrics unconfirmed charts" plus an explicit one-letter-unit assertion.

Done here: the Stats tab opens with four tiles (Runs settled "k of N cleared by an operator", First-pass approval, Typical cycle time, Outcomes recorded), each a value with its denominator or "No data yet" (never zero), "Can't confirm" or "Withheld"; three inline-SVG charts drawn by the page's own script with createElementNS and textContent only (cycle time per input, outcomes, token split), each with a visible heading, `role="img"` with an aria-label, `<title>` and `<desc>`, direct labels, an adjacent text list, an explicit empty or withheld state, and a data table in Evidence; one collapsed native "Evidence" section (opens itself for counted-unavailable metrics or unavailable outcomes) holding every previous table and string, the 17 unavailable reasons, the ledger, outcome records, the `/factory metrics --json` note and the three chart data tables. The only payload addition is `cycle_time_series` (`{input_id, settled_at, duration_ms}`) from the shared projection in `factory/telemetry.ts`: identifier-only, omitted when speed figures are withheld, deep-equal between the viewer and `/factory metrics --json`, covered by an exact key-set check and a whole-body leak scan (a leaked `recorded_by` fails it). `style.css`, `index.html` and the CSP are unchanged; the page's own `SAFE_SVG_ATTRS` whitelist gained only stroke-linecap, stroke-linejoin, font-size, font-weight and text-anchor (no `href`, `style` or event handlers). Stats does not poll (it did not before either); it redraws on navigation.

Colour check: `#257de0` is 4.13:1 on the white card and 3.95:1 on the #fafafa page; `#757575` is 4.61:1 and 4.41:1 (recomputed by the reviewer); the dataviz validator passes slot 1 on every gate.

Tests (integration tip `1e119b9`): viewer suites 215 pass (201 before this ticket); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic: 2511 tests, 2507 pass, 0 fail, 4 skipped.

Documented residuals and notes carried forward:
- `stats_of_runs` ("N of M runs", the First-pass tile's denominator) has no marker state because every guard Stats state has `first_pass_approval_rate` unavailable; Stats test 1 asserts the English. Give one guard Stats state an available first-pass rate (one-line fixture).
- Out of scope, raised upstream: a shared size limit for the metrics payload and `/factory metrics --json` (`cycle_time_series` and `outcomes.records` are both unbounded; the page caps only what it draws).
- The tie-break compares ids by code units on the page versus `localeCompare` on the server (non-ASCII ids settling in the same millisecond only); fractional token totals under 10,000 show as integers (totals are integers).
- Charts have no hover or tooltip layer by design (values come from direct labels, the text list and the Evidence tables).

Review files: scratchpad `vox/review-06-r1.md` to `review-06-r3.md`.
