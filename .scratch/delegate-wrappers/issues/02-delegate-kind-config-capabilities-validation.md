# 02: `delegate` node kind, nested config, capability model and plan validation

**What to build:** A plan author can declare a **Delegate node** with `kind: "delegate"` and one small nested object: `harness` (`claude` | `codex`), `model`, `effort`, `permission_posture` (`scoped` default | `bypass`), `revision` (`fresh` default | `resume`), `inactivity_s` (default 600). Plan validation consults adapter capabilities (not harness names) and rejects capability mismatches before launch, with an error that names the missing capability. Raw arguments and extra flags are never settable by the dispatcher; richer config comes only from a Factory blueprint or plan file. See Node kind and capabilities, Configuration surface and Governance in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 01

**Status:** blocked — plan validation is implemented, but dispatcher authoring and lifecycle integration are outside the assigned write paths.

- [x] `NodeKind` gains `"delegate"`; `normalizeAgents` loads a valid delegate declaration and applies `scoped`, `fresh`, and 600 (`delegate-plan.test.ts`).
- [x] Plan normalization tests verify each named rejection: `intervention` on a delegate; a Decision node backed by an adapter without native schema-enforced output; a Steering-note target or revision mode the adapter does not declare; a delegate used as a hierarchical Parent node (leaf-only in revision 1); `bypass` when any additional pass-through environment variable is configured.
- [ ] Static declarations and the limited adapter prove capability-based plan checks for steering, resume, and decisions. Live steering and recovery wiring is not implemented.
- [x] Dispatcher planning rejects nested args, extra flags, and pass-through variable names; only the plan-authoring normalizer accepts them (`delegate-plan.test.ts`).
- [x] `tools.test.ts` passes with eight tools, unchanged schema bytes, pinned hash, and ceiling.
- [x] Existing deterministic compatibility tests pass without changes to persisted formats or manifest readers.
- [x] `delegate-plan.test.ts` covers every named rejection and successful normalization.
- [x] `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md`, and ADR 0015 describe the planning/runtime boundary.
