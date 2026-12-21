# 06: Stats: headline tiles, three charts and an Evidence section

**What to build:** The **Stats** tab opens with four headline tiles (runs settled, first-pass approval, typical cycle time, outcomes) and three small inline-SVG charts: cycle time per input over time, outcomes (merged, reverted, abandoned, escaped-defect, unrecorded), and the token split (input, cache, output). A metric with no usable sample reads "No data yet", never zero; withheld speed or token figures are explained plainly. The existing tables (store-only speed, quality, token ledger, outcome records), the unavailable-reason table and the "matches `/factory metrics --json`" note move under a collapsed "Evidence" section, which also holds a data table for each chart. Charts are drawn by the page's own script (no library, no inline script, strict CSP unchanged), follow the `dataviz` skill's palette and rules, carry text alternatives, and never rely on colour alone. If the existing metrics payload lacks the per-input series the charts need, the endpoint gains additive fields inside its existing privacy projection and stays the shared source with `/factory metrics --json`.

Spec: `../spec.md` (user stories 33–40, 50–55; Implementation Decisions: Stats, Fixed constraints; Testing Decisions: Seams 1 and 2, leak tests).

**Blocked by:** 05.

**Status:** ready-for-agent

**Delegation tier:** complex (charts in plain SVG under CSP, accessibility, additive projection with shared-source constraint) → agy `gemini-4-hydrogen` at high; Opus review at medium effort.

- [ ] Four tiles render from seeded metrics; each shows a value with its denominator, or "No data yet" with no zero shown for an unavailable metric.
- [ ] Each chart renders as inline SVG from the page's own script, has a text alternative and a visible title, uses a palette that passes light and dark contrast, and is distinguishable without colour.
- [ ] A chart with no data shows an explicit empty state instead of an empty axis; withheld speed and token figures show the plain explanation.
- [ ] The Evidence section is native, collapsed by default (opening itself for evidence-unavailable states), and contains the previous tables, the 17 unavailable reasons, the ledger, outcome records and a data table per chart; all previously asserted strings still appear there.
- [ ] Any additive metrics field passes the existing privacy projection (no `recorded_by`, digests, outcome ids or full history bodies); the endpoint stays `GET`-only and identifier-only, and viewer and `/factory metrics --json` still agree on shared figures.
- [ ] At 390px the tiles and charts fit with no horizontal page scroll; the layout is verified as far as a headless check allows and the rest recorded as "not yet run".
- [ ] No new custom CSS selector outside the guard's allowlist categories; no external request; strict CSP unchanged.
- [ ] The viewer guide's Metrics section is rewritten for Stats; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
