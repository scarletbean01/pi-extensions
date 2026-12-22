# 05: Interleaved token benchmark verification and docs sweep

**What to build:** Run an interleaved `BEFORE` vs. updated `HEAD` read-only token benchmark against `/home/deplague/Projects/log-rotator` (covering both immediate/wait-in-generate and existing matched workloads), record the measured uncached input + output, turn count, schema size, and per-turn `cacheRead` results in `docs/token-benchmark/README.md`, synchronize `bootstrap` documentation with the new `bootstrap_generate` `wait_ms` and lazy-activation behaviors, and pass the full verification sweep.

Spec: `../spec.md` (User Story 21; Testing Decisions: Seam 4).

**Blocked by:** 01 (`01: Clean dispatcher status, report, and dry-run plan formatting`), 02 (`02: Cache-safe lazy tool activation and blocking bootstrap_generate (wait_ms)`), 03 (`03: Stat-only snapshot pre-check for oversized write-scope snapshots`), 04 (`04: Agent context deduplication and <model> prompt stripping`)

**Status:** done (accepted by owner with recorded exceptions) — criterion 1 is not met as written (see below)

- [ ] Interleaved 3-trial `BEFORE` vs. updated `HEAD` benchmark runs complete on `/home/deplague/Projects/log-rotator` across all five graph workloads (`noop`, `parallel-reads`, `reads-plus-join`, `model-dispatched`, `review-loop`), verifying improvements via uncached input + output, parent turn count, active schema sizes, and per-turn `cacheRead` (confirming `dry_run` run-tool activation preserves parent cache reuse).
- [x] `docs/token-benchmark/README.md` records the updated benchmark section with exact methodology, interleaved results, schema measurements, and limitations.
- [x] `bootstrap` documentation (`README.md` / `HOST.md` / `docs.test.ts`) accurately documents optional `wait_ms` / `auto_report` on `bootstrap_generate`, `cleaned`-filtered local run discovery, and `dry_run` activation behavior.
- [x] Deterministic and runtime `bootstrap` test suites pass cleanly after all changes.

## Verification (2026-12-22)

No live benchmark was run for this check; criterion 1 and 2 were verified from the existing README section and `docs/token-benchmark/evidence/token-efficiency-p2/`, which were not modified.

1. **Not met as written:**
   - The benchmark ran on a substitute repository (a clone of the extensions repository at `87c42bd`), not `/home/deplague/Projects/log-rotator`. The README records that this was approved by the user because the original was unavailable then.
   - 29 of 30 scheduled trials succeeded: `after/reads-plus-join/trial-2` is incomplete (the lost-handoff race, ticket 06). A supplementary pair succeeded and does not replace it.
   - Not every listed metric improved. Active schema size grew by 439 characters, median parent turns did not change (better in 1 of 3 trials) and median parent total tokens rose 6.1%.
   - The runs used Pi 1.10.0 and code at `fff60de`; nothing was re-measured after later changes, including ticket 06's `coms.ts` change.
   - The six `model-dispatched` entries in `metadata.json` lack `task_id`, `outcome` and `results`.
2. Met: the "Token efficiency P2 interleaved benchmark (substitute repository)" section records methodology, results, schema sizes and limitations. Its lost-handoff note was updated to say the race is now closed; no recorded number changed.
3. Met: `bootstrap/README.md` and `bootstrap/HOST.md` describe `wait_ms` / `auto_report`, the `cleaned` filter and `dry_run` activation; `bootstrap/docs.test.ts` pins that wording.
4. Met: `node --test bootstrap/*.test.ts` on Pi 1.11.0 ran 2668 tests: 2656 passed, 10 skipped, 2 failed under load and passed when their files were rerun alone (`pane-wake.test.ts` cross-process claim B2; `delegate-runner.test.ts` "a command review can reject a delegate...", a missing result file). Typecheck passed against Pi 1.8.0 declarations, not 1.11.0.
   - This first needed a fix. Two `runtime-smoke.test.ts` TUI tests also failed on the untouched base commit: Pi 1.11 lays out editor text in `getVisualLayout`, so `factory/editor.ts` no longer sanitized anything and the factory brief editor drew pasted escape and control characters raw. It now wraps `render` and `getVisualLayout` (the older method names are kept), with an added assertion for cursor movement.
