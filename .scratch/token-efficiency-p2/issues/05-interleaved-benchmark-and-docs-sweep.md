# 05: Interleaved token benchmark verification and docs sweep

**What to build:** Run an interleaved `BEFORE` vs. updated `HEAD` read-only token benchmark against `/home/deplague/Projects/log-rotator` (covering both immediate/wait-in-generate and existing matched workloads), record the measured uncached input + output, turn count, schema size, and per-turn `cacheRead` results in `docs/token-benchmark/README.md`, synchronize `bootstrap` documentation with the new `bootstrap_generate` `wait_ms` and lazy-activation behaviors, and pass the full verification sweep.

Spec: `../spec.md` (User Story 21; Testing Decisions: Seam 4).

**Blocked by:** 01 (`01: Clean dispatcher status, report, and dry-run plan formatting`), 02 (`02: Cache-safe lazy tool activation and blocking bootstrap_generate (wait_ms)`), 03 (`03: Stat-only snapshot pre-check for oversized write-scope snapshots`), 04 (`04: Agent context deduplication and <model> prompt stripping`)

**Status:** ready-for-agent

- [ ] Interleaved 3-trial `BEFORE` vs. updated `HEAD` benchmark runs complete on `/home/deplague/Projects/log-rotator` across all five graph workloads (`noop`, `parallel-reads`, `reads-plus-join`, `model-dispatched`, `review-loop`), verifying improvements via uncached input + output, parent turn count, active schema sizes, and per-turn `cacheRead` (confirming `dry_run` run-tool activation preserves parent cache reuse).
- [ ] `docs/token-benchmark/README.md` records the updated benchmark section with exact methodology, interleaved results, schema measurements, and limitations.
- [ ] `bootstrap` documentation (`README.md` / `HOST.md` / `docs.test.ts`) accurately documents optional `wait_ms` / `auto_report` on `bootstrap_generate`, `cleaned`-filtered local run discovery, and `dry_run` activation behavior.
- [ ] Deterministic and runtime `bootstrap` test suites pass cleanly after all changes.
