# Define two-half factory telemetry and post-settlement outcome recording

Type: grilling
Status: open
Blocked by: 02

## Question

Landing cleanly in the projection seams chosen in [Choose module boundaries for decomposing factory operations and run lifecycle](02-choose-module-boundaries-for-operations-and-lifecycle.md), today `/factory inspect` and read-only `bootstrap_report` compute per-node `attempts` and `rollbacks` on demand for a single **Run** ([`docs/factory-guide.md`](../../../docs/factory-guide.md)), while neither `WorkerReady` nor `WorkerCompletion` ([`bootstrap/session-store.ts`](../../../bootstrap/session-store.ts)) persists token/cache usage (which lives in separate prunable Pi transcripts), and factory tracking ends at **Settlement** or **Operator clearance** with no record of whether a settled change merged cleanly, reverted, or escaped defects.

To avoid throughput-only vanity reporting without violating the `24,882`-character / 8-tool dispatcher schema ceiling ([`bootstrap/tools.test.ts`](../../../bootstrap/tools.test.ts)) or the `GET`-only privacy contract of the [Factory Web Viewer](../../../docs/factory-web-viewer.md), decide:

1. Which cross-run metrics belong in **zero-migration read-only projections** computed from existing `factories.sqlite` `v13`, `upstream-index.json`, `.result.json`, `factory_direction_requests`, and `steering/` records (cycle time, queue wait, first-pass approval rate, rollback/revision rate by `bound_version`, deterministic check/command failure rate, human intervention + **Steering note** rate, exhaustion rate, and **Operator clearance** rate), and how should missing/removed session directories (`session_dir_removed`) or uncertain runs be represented (`TypedAbsence` / notices rather than silent omission or zeroing)?
2. Should `WorkerCompletion` record bounded per-attempt token and KV-cache counters (`input`, `cacheRead`, `cacheWrite`, `output`) in a batched manifest/completion version bump, or keep token/cost accounting external?
3. Should the factory support an explicit human-authored post-settlement outcome record (for example `/factory outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect>`) to close the "intended value / defect escape" half of the operating model, and where should telemetry appear across `/factory`, `factory_inspect`, and the read-only web viewer?
