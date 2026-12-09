# Define two-half factory telemetry and post-settlement outcome recording

Type: grilling
Status: closed
Assignee: scarlet_bean
Blocked by: 02

## Question

Landing cleanly in the projection seams chosen in [Choose module boundaries for decomposing factory operations and run lifecycle](02-choose-module-boundaries-for-operations-and-lifecycle.md), today `/factory inspect` and read-only `bootstrap_report` compute per-node `attempts` and `rollbacks` on demand for a single **Run** ([`docs/factory-guide.md`](../../../docs/factory-guide.md)), while neither `WorkerReady` nor `WorkerCompletion` ([`bootstrap/session-store.ts`](../../../bootstrap/session-store.ts)) persists token/cache usage (which lives in separate prunable Pi transcripts), and factory tracking ends at **Settlement** or **Operator clearance** with no record of whether a settled change merged cleanly, reverted, or escaped defects.

To avoid throughput-only vanity reporting without violating the `24,882`-character / 8-tool dispatcher schema ceiling ([`bootstrap/tools.test.ts`](../../../bootstrap/tools.test.ts)) or the `GET`-only privacy contract of the [Factory Web Viewer](../../../docs/factory-web-viewer.md), decide:

1. Which cross-run metrics belong in **zero-migration read-only projections** computed from existing `factories.sqlite` `v13`, `upstream-index.json`, `.result.json`, `factory_direction_requests`, and `steering/` records (cycle time, queue wait, first-pass approval rate, rollback/revision rate by `bound_version`, deterministic check/command failure rate, human intervention + **Steering note** rate, exhaustion rate, and **Operator clearance** rate), and how should missing/removed session directories (`session_dir_removed`) or uncertain runs be represented (`TypedAbsence` / notices rather than silent omission or zeroing)?
2. Should `WorkerCompletion` record bounded per-attempt token and KV-cache counters (`input`, `cacheRead`, `cacheWrite`, `output`) in a batched manifest/completion version bump, or keep token/cost accounting external?
3. Should the factory support an explicit human-authored post-settlement outcome record (for example `/factory outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect>`) to close the "intended value / defect escape" half of the operating model, and where should telemetry appear across `/factory`, `factory_inspect`, and the read-only web viewer?

## Resolution

The operator confirmed all five decisions. This closes the design decision only; no runtime behavior, schema, or command exists yet.

### Tier A: read-only rollups (zero migration)

- Compute rollups in the separate read-only projection seam chosen in [Choose module boundaries for decomposing factory operations and run lifecycle](02-choose-module-boundaries-for-operations-and-lifecycle.md), shared by inspect and the web viewer. They never call `waitForStatus` or a repair-capable status path, and never affect admission, routing, or settlement.
- **Store-only** metrics (from `factories.sqlite` v13, always computable): queue wait, cycle time, blocked-head time by `blocking_kind`, exhaustion rate, **Operator clearance** rate.
- **Run-evidence** metrics (need `upstream-index.json`, `.result.json`, or `steering/`): first-pass approval rate, rollbacks per `bound_version`, deterministic check and command failure rate, human intervention plus **Steering note** rate.
- Each metric is typed `{ value, n, unavailable: { session_dir_removed, uncertain, ... } }`. A rate never renders without its denominator `n` and its unavailable count. Runs that cannot contribute are counted by reason, never zeroed or silently omitted. If no run can contribute, the metric returns `absence: "evidence unavailable"` with no number.

### Tier B: batched persisted extensions

- **Token and cache ledger:** `WorkerCompletion` gains an optional `usage` field in a v10 bump, holding `input`, `cacheRead`, `cacheWrite`, `output`, and `model` per attempt. The worker starts reading usage events, as `subagent-widget.ts` already does. Command nodes record none. No currency cost is stored. v9 and older completions stay valid and report usage as unavailable, never zero.
- **Outcome record:** human-only `/factory outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect> [note]`, writing an append-only `factory_input_outcomes` table (SQLite v14) through its own workflow, separate from settlement. Allowed only for an input that has settled or been cleared; never a dispatcher LLM tool. A later record for the same input supersedes the earlier one for display and keeps the history. Every quality rate shows "N settled, M with outcome" beside it so missing outcomes are not read as clean.
- **Batching:** P2 takes exactly one `WorkerCompletion` bump and one SQLite bump, both introduced together in the first P2 implementation ticket. P3 must justify any further bump or reuse these.

### Surfaces

- Human `/factory metrics <factory>` plus the same data as JSON, and a read-only viewer summary card with `GET /api/factories/:id/metrics`, which stays `GET`-only and identifier-only.
- No new `factory_inspect` action and no added dispatcher schema bytes in P2, because the `24,882`-character ceiling in [`bootstrap/tools.test.ts`](../../../bootstrap/tools.test.ts) has only 300 characters of headroom. Revisit only with a decision that justifies the budget.
- Speed and cost numbers never appear without the quality numbers beside them.

### What the P2 spec must test

Rollups match raw SQLite timestamps and `upstream-index.json` on a fixture, including a run with `session_dir_removed` that lands in the unavailable bucket and not in the rate. A v9 completion reads as usage-unavailable. `/factory outcome` is rejected for an unsettled input and for non-human callers, and a superseding record preserves history. Dispatcher schemas gain zero bytes. Viewer `405`s non-`GET` requests on the new endpoint, and the projection performs no writes.
