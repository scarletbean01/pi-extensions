# 06: Remote cancellation, attempt deadline and external Settlement

**What to build:** A remote CI wait is bounded and settles honestly. The attempt deadline cancels runs the node started, **Cancellation intent** cancels only owned runs and waits for confirmation, and an unconfirmed remote terminal state keeps the external **Settlement** axis and **Capacity hold** unsettled until **Operator clearance** detaches it. See Remote waits and Settlement in the [spec](../../graph-evolution/spec-cicd-nodes.md), [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md), [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md) and [docs/factory-settlement.md](../../../docs/factory-settlement.md).

**Blocked by:** 05

**Status:** ready-for-agent

- [ ] The attempt deadline (default thirty minutes, per-node configurable) settles `failure` and sends a remote cancel for runs the node itself dispatched.
- [ ] Cancellation intent cancels only owned runs; a `ci_checks` node and any node that owns no run cancel nothing remote.
- [ ] After a cancel the runner polls until the run reports completion within a bounded window (about two minutes).
- [ ] If the terminal state cannot be confirmed, the external Settlement axis and the Capacity hold stay unsettled; the next factory input does not start.
- [ ] Operator clearance can detach an uncertain remote run only once local `resume_risk` is clear, recording `external_settlement: "detached"` and Outstanding attention; it never overrides local resume risk.
- [ ] The Execution handle carries the remote run reference and is read by recovery and by the settlement module's external axis; recovery after a Bootstrap crash settles correctly.
- [ ] Tests via the fake: deadline cancel, owned versus unowned cancel, cancel confirmed, cancel unconfirmed (hold stays), clearance detach, crash recovery. Prior art: existing cancellation and settlement tests.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-settlement.md` is updated where this ticket changes it, and stale claims are removed.
