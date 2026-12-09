# 04: `/factory outcome` and quality coverage in the report

**What to build:** A human can record what a settled change became with `/factory outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect> [note]`, and the metrics report then shows quality with its coverage. Every quality rate reads "N settled, M with outcome", so inputs with no recorded outcome are never read as clean. The report also shows token and cache totals from the ledger with a usage-unavailable count, and speed and cost numbers never appear without the quality numbers beside them. Outcome recording is its own workflow, separate from settlement, so it can never change a run's outcome, and it is never a dispatcher LLM tool, so an agent cannot grade its own work. See the Outcome record and Surfaces decisions in the [P2 spec](../../factory-alignment/spec-p2.md).

**Blocked by:** 01 (Batched v10 completion and v14 store bump with the token ledger), 03 (Run-evidence metrics with typed unavailability).

**Status:** ready-for-agent

- [ ] `/factory outcome` accepts only a settled or cleared input, and is rejected with a clear message for an input still in flight.
- [ ] The command is human-only: it is rejected for a non-human caller and is not registered as a dispatcher tool or `factory_inspect` action.
- [ ] Outcomes are written append-only to the v14 table through their own workflow. A later record for the same input supersedes the earlier one for display and the history is kept.
- [ ] Recording an outcome never changes settlement, admission or routing for any run.
- [ ] The **Outcome record** is shown apart from the settlement state, so "settled" is never confused with "good".
- [ ] Every quality rate in the report and JSON carries "N settled, M with outcome".
- [ ] The report shows token and cache totals from the ledger, with a count of attempts whose usage is unavailable (older completions) and no currency figure.
- [ ] Speed and cost numbers are never rendered without the quality numbers beside them, in both the human report and the JSON.
- [ ] No new dispatcher tool, no new `factory_inspect` action, and zero added dispatcher schema bytes.
- [ ] Tests, through the factory operations facade: rejected for an unsettled input; rejected for a non-human caller; a superseding record preserves history; recording an outcome leaves settlement unchanged; quality rates show "N settled, M with outcome"; speed and cost never render without quality; tools-budget test still passes.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` is updated where this ticket changes it (the new command, outcome semantics), and stale claims are removed.
