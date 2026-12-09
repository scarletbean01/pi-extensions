# 03: Run-evidence metrics with typed unavailability

**What to build:** `/factory metrics` also reports quality from run evidence: first-pass approval rate, rollbacks per bound version, deterministic check and command failure rate, and the human-intervention rate including **Steering notes** and **Direction requests**. This evidence lives in `upstream-index.json`, result files and steering records, which can be removed or damaged, so every figure reports how many runs could and could not contribute. A run that cannot contribute is counted by reason, never zeroed and never silently dropped. See the Read-only projection and Typed unavailability stories in the [P2 spec](../../factory-alignment/spec-p2.md).

**Blocked by:** 02 (Read-only projection, store-only metrics and `/factory metrics`).

**Status:** ready-for-agent

- [ ] The four run-evidence metrics are computed in the read-only projection from `upstream-index.json`, result files and steering records, and appear in both the human report and the JSON.
- [ ] A run whose session directory was removed lands in the unavailable bucket for that reason, and is neither counted in the rate nor omitted from the unavailable count.
- [ ] A run in an uncertain state is counted unavailable for the evidence metrics, never read as a clean outcome.
- [ ] Missing or damaged evidence files are report-only: they never raise an error that blocks the report, and are counted under a named reason.
- [ ] Each metric shows its denominator and unavailable count by reason; a metric with no contributing run shows "evidence unavailable" and no number.
- [ ] The human-intervention rate counts **Steering notes** and **Direction requests** by reading them only; runtime steering behavior (ADR 0009) is unchanged.
- [ ] The projection still performs no writes and calls no repair-capable status path.
- [ ] Tests, on a fixture with prepared `upstream-index.json` files: rollups match the raw index; a removed-session run lands in the unavailable bucket and not in the rate; an uncertain run is unavailable; damaged evidence does not raise; an all-unavailable metric reports "evidence unavailable".
- [ ] `docs/factory-guide.md` explains the meaning of each unavailable reason, and `bootstrap/README.md` and `bootstrap/HOST.md` are updated where this ticket changes them; stale claims are removed.
