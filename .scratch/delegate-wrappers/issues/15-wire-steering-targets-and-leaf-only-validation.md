# 15: Wire steeringTargets and leaf-only delegation validation in production planning (Retro A7)

**What to build:** Connect the existing `normalizeAgents` capability checks for `steeringTargets` and `delegation` (leaf-only delegates) to production planning when the hierarchy track introduces those fields.

**Gap:** Retro review finding **A7** (and [traceability-matrix.md](../traceability-matrix.md) rows 6 and 8):
- `bootstrap/delegate-config.ts` consumes `steeringTargets` and checks leaf-only `delegation`, and `bootstrap/delegate-plan.test.ts` unit-tests both via `normalizeAgents`.
- No production caller currently passes `steeringTargets` to `normalizeAgents`, and (stale, corrected 2026-12-22) production planning already passes `delegation` through `parent: raw.delegation !== undefined`; only plan-time `steeringTargets` has no source. (Both production adapters declare `steering_notes: true`, and runtime steering submission is capability-checked.)

**Related graph-evolution decisions:** [04-decide-hierarchical-graph-execution-model.md](../../graph-evolution/issues/04-decide-hierarchical-graph-execution-model.md), [05-define-parent-child-handoff-reporting-and-failure-semantics.md](../../graph-evolution/issues/05-define-parent-child-handoff-reporting-and-failure-semantics.md).

**Blocked by:** Hierarchy-track plan schema introducing `delegation` / plan-time `steeringTargets`.

**Status:** closed by owner decision 2026-12-22 with exceptions: the leaf-only half is proven (plan-level test, matrix row 8 PASS). Plan-time `steeringTargets` was NOT wired because no production source exists until the hierarchy track adds one; matrix row 6 stays PARTIAL.

## Acceptance criteria

- [ ] (BLOCKED, see Verification) Production planning passes real `steeringTargets` (when introduced) into `normalizeAgents` and rejects delegates whose adapter declares `steering_notes: false` with a named capability error.
- [x] Production planning passes any hierarchy `delegation` field into `normalizeAgents` and rejects `kind: "delegate"` as a Parent node with a named `leaf-only` error until delegate composition is explicitly designed.
- [x] (leaf-only half) Plan-level tests (not just direct `normalizeAgents` unit tests) assert the `[leaf-only]` rejection; the steering half stays blocked with the first criterion.
- [ ] Update [traceability-matrix.md](../traceability-matrix.md) rows 6 and 8 from `PARTIAL` to `PASS`. Row 8 is PASS; row 6 stays PARTIAL until `steeringTargets` has a plan-time source.

## Verification (2026-12-22)

- Wiring audit: every production planning entry reaches `normalizeAgents` via `preparePlan` (dispatcher, `plan_file` publication via `prepareFactoryDefinition`, preview/stage/direct launch), which passes `parent: raw.delegation !== undefined`. The retained-definition path (`prepareFromRetainedDefinition`, real and stub runtimes) passes `parent` from the retained node's `delegation`. No code change was needed; the gap text for `delegation` was stale.
- New test in `bootstrap/delegate-plan.test.ts` ("every production planning path rejects a delegate declaring delegation with the named [leaf-only] error") asserts `[leaf-only]` through `preparePlan` (dispatcher and publication), `prepareFactoryDefinition`, and `prepareFromRetainedDefinition` (real and stub runtime).
- `steeringTargets`: NOT wired. No plan-time field and no production source exists. Steering notes are submitted at runtime (`bootstrap/steering.ts`, capability-checked via `runtime_steering_notes` / `steering_notes`) and are not known at planning. Inventing a plan field would pre-empt the hierarchy track, so this stays blocked on it. Evidence kept: `normalizeAgents` unit test for `[steering_notes]` and runtime steering capability-check tests.

## Remaining

- Wire plan-time `steeringTargets` into `normalizeAgents` once the hierarchy track introduces a source (matrix row 6 stays PARTIAL).
