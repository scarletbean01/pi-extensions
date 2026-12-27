# 13: A used-up ladder asks a person instead of restarting

**What to build:** When a factory run ends because a ladder is used up, the operator gets an exhaustion request with the usual choices, instead of a **Restart** that would begin again on the weakest model. An outage is different: Restart still applies. See the spec's *Factories* and ADR 0019.

**Spec:** [spec.md](../spec.md). User stories: 51, 52.

**Blocked by:** [07: Unreachable rungs are skipped](07-unreachable-rungs-are-skipped.md), [12: Factories run ladders](12-factories-run-ladders.md)

**Status:** ready-for-agent

- [ ] A used-up ladder raises an exhaustion request with the existing retry, take over and discard choices, including for a node with no reviewer.
- [ ] The request names the node and summarises what each rung tried.
- [ ] Such a run is not eligible for Restart, and inspect says why.
- [ ] If the ladder ended because every rung, or the last remaining one, was unreachable, Restart applies as normal and no exhaustion request is raised.
- [ ] Unreadable ladder evidence never leads to a Restart.
- [ ] A ladder cut short by the run-wide cap is treated as used up.
- [ ] Queue, inspect, attention items and the viewer show the request like any other exhaustion request.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
