# 02: `delegate` node kind, nested config, capability model and plan validation

**What to build:** A plan author can declare a **Delegate node** with `kind: "delegate"` and one small nested object: `harness` (`claude` | `codex`), `model`, `effort`, `permission_posture` (`scoped` default | `bypass`), `revision` (`fresh` default | `resume`), `inactivity_s` (default 600). Plan validation consults adapter capabilities (not harness names) and rejects capability mismatches before launch, with an error that names the missing capability. Raw arguments and extra flags are never settable by the dispatcher; richer config comes only from a Factory blueprint or plan file. See Node kind and capabilities, Configuration surface and Governance in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] `NodeKind` gains `"delegate"`; a valid delegate plan loads and defaults apply (`scoped`, `fresh`, 600).
- [ ] Validation rejects, each with a named reason: `intervention` on a delegate; a Decision node backed by an adapter without native schema-enforced output; a Steering-note target or revision mode the adapter does not declare; a delegate used as a hierarchical Parent node (leaf-only in revision 1); `bypass` when any additional pass-through environment variable is configured.
- [ ] Adapter capabilities are declared statically and queried by validation, steering, recovery and decisions; none of them switch on harness names. A test adapter with different capabilities proves this.
- [ ] The dispatcher cannot set raw arguments, extra flags, or pass-through variables; those exist only in blueprint/plan-file configuration.
- [ ] Dispatcher tool count stays at eight; the existing schema size and pinned-hash test still passes (any increase needs an ADR-backed hash change).
- [ ] Older plans and manifests load unchanged.
- [ ] Tests cover each rejection above and the valid plan.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
