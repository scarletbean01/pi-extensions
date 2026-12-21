# 09: Docs, acceptance checklist and stale-claims sweep

**What to build:** The viewer guide reads as one coherent document for the redesigned viewer: starting and stopping, the five tabs and Definition link, Overview and Attention items, Stats, the Graph panel, factory cards, redirects, polling, Stale vs Uncertain vs reconciliation, the read-only and privacy contract, known limits, and the verification section. The manual acceptance checklist covers the Overview, Work, Needs you, Stats and Graph at 1280px and 390px, keyboard-only use, contrast in light and dark, CSP and external requests, and a run progressing during a poll, with each item recorded only as what was actually run (no browser is installed on the development machine, so unrun items stay "not yet run"). Documentation, `GLOSSARY.md` and ADR cross-references are checked against the shipped wording, and `bootstrap/README.md`, `bootstrap/HOST.md` and the factory docs are swept for stale claims about the old eight-tab viewer.

Spec: `../spec.md` (user story 59; Implementation Decisions: Documentation; Testing Decisions: Manual acceptance).

**Blocked by:** 02, 03, 04, 05, 06, 07, 08.

**Status:** done — merged to feature/viewer-operator-ux (`d5f7f5c`). Browser checks remain NOT YET RUN (no browser on the dev machine); typecheck remains UNVERIFIED (no Pi declarations at `/usr/lib/pi`). Merging `feature/viewer-operator-ux` into `main` awaits owner approval.

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only reviewer in Antigravity (on the session's model, per owner direction on 2026-12-21).

- [x] No part of the viewer guide, `bootstrap/README.md`, `bootstrap/HOST.md` or the factory docs still describes eight tabs, the Live Graph as the default landing, or the old Metrics layout as current.
- [x] The viewer guide's views table, API contract (including the additive `summary` and any additive metrics fields), redirects table and privacy contract match what ships; the docs test is updated with it and passes.
- [x] The manual acceptance checklist lists each browser check with its status as actually run or "not yet run"; no item claims a result that was not run.
- [x] `GLOSSARY.md` still defines **Attention item** and **Outstanding attention** consistently with the shipped wording, and no UI-only wording has leaked into it.
- [x] A full-suite run (`node bootstrap/run-tests.ts deterministic`, plus the viewer and docs suites) is recorded with its real result; failures that predate this work are named, not hidden.
- [x] Status is set to done and verified criteria are ticked on every ticket in this spec when the integration branch merges. (All tickets 01–09 are marked done on `feature/viewer-operator-ux`; unrun browser items on 01 and synthetic-only child-expansion rollup on 03 remain unticked honestly; merge to `main` awaits owner decision.)

## Verification note

Merged via `ticket/vox-09` (builder commit `85e0258`; merge `d5f7f5c`). Independent read-only review round 1: `VERDICT: CLEAN` (0 blocking, 0 should-fix, 4 minor nits).

Done here: replaced stale `"No HTTP response changed"` in `docs/factory-web-viewer.md` with the exact additive read-only API fields (`summary`, `run.started_at`, `attention`, `run_outcome`, `finished_at`, `request_state`, `cycle_time_series`) and client-side rewriting of `detail_view`/`receipt_url`; fixed backwards Attention notice order to match `safe.js:2079` (uncertain/saved-answer requests first, unconfirmable evidence notice last) and documented `ATTENTION_SCAN_CAP = 5000`; added the missing `GET /api/factories/:id/metrics` contract row and updated `live`, `inspect`, and `queue` rows; swept remaining current-tense `"Live Graph"` / `"Metrics"` / `"nine views"` wording across `docs/factory-web-viewer.md`, `docs/factory-guide.md:287`, and `safe.js:361` (`T.live_graph_is_stale_last_check` → `"Snapshot is stale: ..."`); aligned `bootstrap/docs.test.ts` (including verifying `LIST_POLL_INTERVAL_MS` directly from `safe.js`); updated `bootstrap/test-support/factory-viewer-manual-fixture.ts` URLs to five-tab destinations (keeping one legacy `?view=receipts` redirect step) and updated `bootstrap/factory-web-viewer.test.ts:1081`; expanded Known limits and the manual acceptance checklist (all unrun browser checks `NOT YET RUN`; dark mode `N/A`); closed ticket 06's `stats_of_runs` marker-test gap (`bootstrap/factory-web-viewer-materialize-guard.test.ts:2165`, mutation-verified by reviewer to fail with `text "1 of 2 runs"`). Verified `GLOSSARY.md` (**Attention item**, **Outstanding attention**, **Run graph**) matches shipped wording with no UI-only wording leaked.

Tests (integration tip `d5f7f5c`):
- Viewer suites: 244 pass, 0 fail, 0 skipped.
- Docs suite: 17 pass, 0 fail, 0 skipped.
- Typecheck: `UNVERIFIED: typecheck not run: Pi package at /usr/lib/pi has no valid TypeScript declarations; set PI_BOOTSTRAP_TYPECHECK_PI_ROOT to an npm-installed @earendil-works/pi-coding-agent package root`.
- Deterministic (`node bootstrap/run-tests.ts deterministic`, unsandboxed): 2540 tests, 2535 pass, 1 fail, 4 skipped (opt-in live CLI tests). The single failure is the known load-dependent flake `pane-wake.test.ts` "tryPaneWake claim is cross-process atomic across spawned Node contenders with fake herdr on PATH (B2)"; re-running `bootstrap/pane-wake.test.ts` alone gave 19 pass, 0 fail.
- `git diff --check`: clean.

Minor nits carried forward from review (non-blocking):
- `docs/factory-web-viewer.md:322` omits the `200 { evidence: "unavailable", absence: "evidence unavailable" }` fallback on damaged/hot-journal/WAL store for `/metrics`.
- `docs/factory-web-viewer.md:55,322,380` does not distinguish top-level `factory_id` (kept) from `outcomes.records[].current.factory_id` (dropped).
- `docs/factory-web-viewer.md:68,127` keeps a couple of old view names in prose (`Queue/Requests/Proposals`, `Receipts`).
- `factory/viewer/assets/safe.js:472` pre-existing copy reads `"Select a factory from the sidebar or list to inspect its live graph and records."`
- Pre-existing out-of-scope: `GLOSSARY.md:303-305` names **Direction request** without exhaustion requests; `factory/viewer/live.ts:302-303` internal explanations say `"not mounted as a live graph"`.

Review files: scratchpad `vox/review-09-r1.md`.
