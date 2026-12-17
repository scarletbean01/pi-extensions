# Factory alignment P2: two-half factory telemetry and post-settlement outcome recording

Status: ready-for-agent. Prepared 2026-12-09 from the resolved decision ticket [Define two-half factory telemetry and post-settlement outcome recording](issues/06-define-two-half-telemetry-and-outcome-recording.md#resolution) of the [Factory alignment map](map.md), using the module seams chosen in [Choose module boundaries for decomposing factory operations and run lifecycle](issues/02-choose-module-boundaries-for-operations-and-lifecycle.md#resolution) and building on [spec-p0.md](spec-p0.md). Vocabulary follows `GLOSSARY.md` (**Software factory**, **Run**, **Attempt**, **Operator clearance**, **Steering note**, **Direction request**, **Outcome record**, **Capacity hold**). Preserve ADRs 0001–0009. The decision ticket holds the detail; this spec collapses it into one buildable plan and does not restate rationale.

**Depends on P0.** The telemetry projection is the read-only seam that P0's module split creates; build it on that split.

## Problem Statement

Operators who run a **Software factory** can see that work is moving but cannot tell whether it is any good:

1. **Speed is measured, if at all, without quality.** Queue wait, cycle time and token use are the numbers that are easy to see. Without defect, rollback and escape rates beside them, a faster factory looks like a better one even when it ships more rework.
2. **Quality evidence is scattered and fragile.** First-pass approval, rollbacks, check failures and human interventions live in run evidence (`upstream-index.json`, result files, steering records). That evidence can be removed or damaged, and nothing tells the operator how many runs a figure actually covers.
3. **Missing data reads as clean data.** A rate computed over only the runs whose evidence survived looks complete. A run whose session directory was removed is silently dropped or counted as zero.
4. **Token use is not recorded.** The worker does not persist per-attempt usage, so cost and cache behavior cannot be reported at all.
5. **Nothing records what a change became.** After an input settles, the factory never learns whether the change was merged, reverted, abandoned or escaped as a defect, so there is no quality denominator.

## Solution

From the operator's perspective, after P2:

- `/factory metrics <factory>` shows a read-only report, also available as JSON, and the web viewer shows a read-only summary card for the same data. Both use one shared projection.
- **Store-only metrics** (queue wait, cycle time, blocked-head time by blocking kind, exhaustion rate, **Operator clearance** rate) are always computable. **Run-evidence metrics** (first-pass approval, rollbacks per bound version, check and command failure rate, human intervention plus **Steering note** rate) report how many runs could and could not contribute.
- Every figure carries its denominator and its unavailable count by reason. Runs that cannot contribute are counted by reason, never zeroed and never dropped. If no run can contribute, the metric shows "evidence unavailable" and no number.
- Each agent **Attempt** records token and cache usage and the model, going forward. Older completions report usage as unavailable, never zero. No currency cost is stored.
- A human can record an **Outcome record** for a settled or cleared input with `/factory outcome` (merged, reverted, abandoned, escaped-defect, plus an optional note). A later record supersedes the earlier one for display and keeps history. Quality rates always show "N settled, M with outcome".
- Speed and cost numbers never appear without the quality numbers beside them.
- The persisted change is exactly one `WorkerCompletion` version bump and one SQLite version bump, introduced together. There is no new dispatcher tool, no new `factory_inspect` action, and no added dispatcher schema bytes.

## User Stories

### Read-only rollups

1. As an operator, I want `/factory metrics <factory>`, so that I can see throughput and quality in one place.
2. As an operator, I want the same data as JSON, so that scripts and dashboards can consume it.
3. As an operator using the web viewer, I want a read-only summary card from the same data, so that I can see the numbers without the command line.
4. As a maintainer, I want one shared read-only projection behind inspect and the viewer, so that the two never disagree.
5. As a maintainer, I want the projection never to call a status path that waits for a state or repairs anything, so that looking at metrics cannot change a run.
6. As a maintainer, I want metrics never to influence admission, routing or settlement, so that reporting cannot become control.
7. As an operator, I want queue wait and cycle time from stored records, so that those numbers are always available.
8. As an operator, I want blocked-head time broken down by blocking kind, so that I can see what actually stalls the queue.
9. As an operator, I want the exhaustion rate and the **Operator clearance** rate, so that I can see how often work stalls or needs a human release.
10. As an operator, I want first-pass approval rate, rollbacks per bound version, and check and command failure rates from run evidence, so that I can see quality, not just speed.
11. As an operator, I want the human-intervention rate including **Steering notes** and **Direction requests**, so that I can see how much human attention the factory needs.

### Typed unavailability

12. As an operator, I want each metric typed with its value, its sample size and an unavailable breakdown by reason, so that I can judge how much to trust it.
13. As an operator, I want a rate never shown without its denominator and its unavailable count, so that a clean-looking number cannot hide missing data.
14. As an operator, I want a run whose session directory was removed counted in the unavailable bucket for that reason, so that it is neither zeroed nor silently omitted.
15. As an operator, I want an uncertain run counted as unavailable for the evidence metrics, so that uncertain state is never read as a clean outcome.
16. As an operator, I want a metric no run can contribute to shown as "evidence unavailable" with no number, so that an empty set never renders as zero.
17. As a maintainer, I want missing or damaged evidence to be report-only, so that bad files never raise an error that blocks the report.

### Token and cache ledger

18. As an operator, I want each agent **Attempt** to record input, cache-read, cache-write and output tokens and the model, so that I can see what a run consumed.
19. As an operator, I want command nodes to record no usage, so that zero-token nodes are not shown as spending tokens.
20. As an operator, I want completions written before the bump to report usage as unavailable and never as zero, so that old runs do not drag cost down.
21. As an operator, I want no currency cost stored, so that stale price tables never produce wrong money figures.
22. As a maintainer, I want the worker to read usage from the same events the existing widget already reads, so that the ledger has one source of truth.

### Outcome record

23. As an operator, I want `/factory outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect> [note]`, so that I can record what a settled change became.
24. As an operator, I want outcomes accepted only for a settled or cleared input, so that I cannot record an outcome for work still in flight.
25. As a maintainer, I want outcome recording to be human-only and never a dispatcher LLM tool, so that an agent cannot grade its own work.
26. As an operator, I want a later outcome for the same input to supersede the earlier one for display while keeping the history, so that a correction does not erase the trail.
27. As an operator, I want outcome recording to be its own workflow, separate from settlement, so that recording an outcome can never change a run's outcome.
28. As an operator, I want every quality rate shown with "N settled, M with outcome", so that missing outcomes are not read as clean.
29. As an operator, I want the **Outcome record** shown apart from the settlement state, so that I never confuse "settled" with "good".

### Surfaces and budgets

30. As an operator, I want speed and cost numbers never rendered without the quality numbers beside them, so that I cannot celebrate throughput that hides rework.
31. As a maintainer, I want the viewer endpoint to accept only `GET` and identifiers only, so that the viewer stays read-only.
32. As a maintainer, I want no new `factory_inspect` action and no added dispatcher schema bytes, so that the tool-schema ceiling is not threatened.
33. As a maintainer, I want exactly one `WorkerCompletion` bump and one SQLite bump, introduced together in the first P2 ticket, so that schema churn is paid once.

## Implementation Decisions

### Read-only projection (Tier A, zero migration)
- Rollups are computed in the separate read-only projection seam chosen by the module-boundaries decision, shared by inspect and the web viewer. The projection never calls a waiting or repair-capable status path and never affects admission, routing or settlement.
- **Store-only metrics** (from the current SQLite store, always computable): queue wait, cycle time, blocked-head time by blocking kind, exhaustion rate, **Operator clearance** rate.
- **Run-evidence metrics** (need `upstream-index.json`, result files or steering records): first-pass approval rate, rollbacks per bound version, deterministic check and command failure rate, human intervention plus **Steering note** rate.
- Each metric is typed with its value, sample size and an unavailable breakdown by reason (session directory removed, uncertain, and so on). A rate never renders without its denominator and unavailable count. Runs that cannot contribute are counted by reason. If no run can contribute, the metric is "evidence unavailable" with no number.

### Persisted extensions (Tier B, batched)
- **Token and cache ledger.** `WorkerCompletion` gains an optional `usage` field in a v10 bump, holding input, cache-read, cache-write and output tokens and the model per attempt. The worker begins reading usage events, as the widget already does. Command nodes record none. No currency cost is stored. v9 and older completions stay valid and report usage as unavailable, never zero.
- **Outcome record.** A human-only `/factory outcome` command writes an append-only outcome table (a v14 SQLite bump) through its own workflow, separate from settlement. Allowed only for an input that has settled or been cleared; never a dispatcher LLM tool. A later record for the same input supersedes the earlier for display and keeps history. Every quality rate shows "N settled, M with outcome".
- **Batching.** P2 takes exactly one `WorkerCompletion` bump and one SQLite bump, both introduced together in the first P2 ticket. Further bumps by any later phase must be justified, or reuse these. If P3 ships before P2, P3 takes the v10 manifest bump instead and P2's completion field rides the next (this ordering is recorded in the P3 spec). **Resolved ordering:** P2 shipped first (`TOKEN_LEDGER_VERSION = 10` on `WorkerCompletion` and `FACTORY_STORAGE_VERSION = 14` on SQLite); P3 shipped second (`KNOWLEDGE_VERSION = 11` on manifest/config/task-input with no SQLite change).

### Surfaces
- Human `/factory metrics <factory>` plus the same data as JSON, and a read-only viewer summary card served by a `GET`-only, identifier-only endpoint.
- No new `factory_inspect` action and no added dispatcher schema bytes, because the serialized ceiling has little headroom. Revisit only with a decision that justifies the budget.
- Speed and cost numbers never appear without the quality numbers beside them.

### Cross-cutting
- Preserve ADRs 0001–0009. No change to settlement, admission or routing. Nothing here may hardcode a single-checkout assumption.
- Update `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` (including the new command and the meaning of each unavailable reason), and the orchestrator skill guides outside the repository.

## Testing Decisions

A good test asserts visible behavior (the numbers and the unavailable accounting, what a command accepts or rejects, whether a read path wrote anything) and not the projection's internals.

1. **Read-only projection seam**, on a fixture factory with a prepared SQLite store and `upstream-index.json` files: rollups match the raw timestamps and index; a run with a removed session directory lands in the unavailable bucket and not in the rate; an uncertain run is unavailable for evidence metrics; a metric with no contributors reports "evidence unavailable" with no number; the projection performs no writes and calls no repair-capable status path.
2. **Worker completion seam** (existing completion and worker tests): a completion carries the usage field going forward; command nodes record none; a v9 completion reads as usage-unavailable and never zero.
3. **Outcome workflow seam** (`/factory outcome` through the factory operations facade): rejected for an unsettled input; rejected for a non-human caller; a superseding record preserves history; recording an outcome never changes settlement; quality rates show "N settled, M with outcome".
4. **Viewer HTTP seam**: the new endpoint serves `GET` and returns `405` for any other method; it accepts identifiers only.
5. **Schema budget**: dispatcher tool schemas gain zero bytes (existing tools test).

Prior art: the existing factory settlement, passive-read, completion, viewer and tool-schema budget tests.

## Out of Scope

- Blueprints and acceptance auditing (P1), institutional memory and held-out checks (P3), worktrees, sandboxing and external adapters (P4).
- Currency cost, price tables, budgets or alerts.
- Any metric that influences admission, routing, scheduling or settlement.
- Automatic outcome inference (for example from a pull-request merge); outcomes are human-recorded.
- A new dispatcher tool or `factory_inspect` action.
- Redesigning runtime **Steering notes** (ADR 0009), which this spec only reads.

## Further Notes

- Suggested ticket seams for `to-tickets`: the batched v10 completion and v14 store bump with the usage field and outcome table (first, together); the read-only projection with Tier A store-only metrics; run-evidence metrics with typed unavailability; `/factory metrics` and JSON; the viewer endpoint and card; `/factory outcome`; documentation.
- The map's open item on whether **Risk lanes** ever skip nodes does not affect this spec.
- This spec was produced from a resolved decision ticket and did not re-open it.
