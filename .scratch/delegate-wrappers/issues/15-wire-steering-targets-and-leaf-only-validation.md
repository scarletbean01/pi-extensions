# 15: Wire steeringTargets and leaf-only delegation validation in production planning (Retro A7)

**What to build:** Connect the existing `normalizeAgents` capability checks for `steeringTargets` and `delegation` (leaf-only delegates) to production planning when the hierarchy track introduces those fields.

**Gap:** Retro review finding **A7** (and [traceability-matrix.md](../traceability-matrix.md) rows 6 and 8):
- `bootstrap/delegate-config.ts` consumes `steeringTargets` and checks leaf-only `delegation`, and `bootstrap/delegate-plan.test.ts` unit-tests both via `normalizeAgents`.
- No production caller currently passes `steeringTargets` to `normalizeAgents`, and production planning does not yet expose a `delegation` field on plans. (Both production adapters declare `steering_notes: true`, and runtime steering submission is capability-checked.)

**Related graph-evolution decisions:** [04-decide-hierarchical-graph-execution-model.md](../../graph-evolution/issues/04-decide-hierarchical-graph-execution-model.md), [05-define-parent-child-handoff-reporting-and-failure-semantics.md](../../graph-evolution/issues/05-define-parent-child-handoff-reporting-and-failure-semantics.md).

**Blocked by:** Hierarchy-track plan schema introducing `delegation` / plan-time `steeringTargets`.

**Status:** ready-for-agent

## Acceptance criteria

- [ ] Production planning passes real `steeringTargets` (when introduced) into `normalizeAgents` and rejects delegates whose adapter declares `steering_notes: false` with a named capability error.
- [ ] Production planning passes any hierarchy `delegation` field into `normalizeAgents` and rejects `kind: "delegate"` as a Parent node with a named `leaf-only` error until delegate composition is explicitly designed.
- [ ] Plan-level tests (not just direct `normalizeAgents` unit tests) assert both rejections.
- [ ] Update [traceability-matrix.md](../traceability-matrix.md) rows 6 and 8 from `PARTIAL` to `PASS`.
