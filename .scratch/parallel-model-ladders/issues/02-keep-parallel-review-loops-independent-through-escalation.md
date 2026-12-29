# 02: Keep parallel review loops independent through escalation

**What to build:** Let independent review loops with ladder-backed Nodes overlap in a Direct Run under the same shared observation policy as standalone Nodes. Rejection, replacement, and planned Persona fallback stay local to their Loop body. Ending a safely parked Attempt's shared Checkout observation must not release that Loop body's Write-path ownership. See the [parent spec](../spec.md).

**Blocked by:** 01 — Run independent ladder Nodes in parallel.

**Status:** ready-for-agent

- [ ] In the Direct Run fixture, start two independent builder/reviewer loops with disjoint declared write paths and no active Risk lanes in `warning_only`. Hold one loop active while a rejection in the other advances its builder to a replacement Agent on the next rung. Prove that replacement enters execution during the overlap, each reviewer judges the correct builder Attempt, and the Join waits for both loops to settle.
- [ ] Apply the existing policy to same-rung failures, in-session revisions, reviewer or middle-node replacements, and planned Persona fallback where applicable. Preserve review history, pairing, rung accounting, and the separate Attempt budget rules; do not start a fresh Agent before its predecessor is proven stopped.
- [ ] A safely parked member or a safely stopped Agent awaiting replacement ends its shared observation window. A disjoint peer can enter and its observation is not made `unknown` by that idle time alone. A conflicting writer still waits through parking and replacement, then enters after Loop body Finalization.
- [ ] With blocking Write scope or active Risk lanes, preserve exclusive observation and existing enforcement. With active Risk lanes, demonstrate that an outside peer cannot enter during the protected loop baseline, including a parked or replacement interval, and that existing lane approval requirements still apply.
- [ ] If fencing becomes uncertain on a loop replacement, the Node reports `needs_attention`, no successor is started, ownership is retained, and the checkout refuses new participating admissions until verified settlement. A disjoint peer already running is not cancelled solely for this uncertainty, and overlapping attribution is not reported clean.
- [ ] Extend the operator guide to distinguish shared Attempt observation from Loop body ownership and cumulative Risk-lane observation. Verify with controlled admission and review events, not timing alone.
