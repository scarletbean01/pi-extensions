# 02: CI/CD config surface, capabilities and plan validation

**What to build:** A plan author declares a CI/CD node with `kind: "cicd"` and one small nested object (`provider`, `operation`, a few operation-local fields). Plan validation rejects capability mismatches and unsafe plans before launch, with errors that name the missing capability or rule. Rich settings (required check names, workflow allowlist, branch pattern) come only from a **Factory blueprint** or plan file. See Node kind and capabilities, Configuration surface, and External mutation governance in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md).

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] A valid plan with each of the four operations (`ci_run`, `ci_checks`, `draft_pr`, `review_bundle`) loads.
- [ ] Validation rejects, each with a named reason: `intervention` on a cicd node; `decision` on `draft_pr` or `review_bundle`; `draft_pr` or `review_bundle` without an approving Decision node upstream; an unknown operation or provider; a non-leaf use (leaf-only in revision 1); a Steering-note target.
- [ ] The dispatcher cannot set raw arguments, workflow names outside the frozen allowlist, branch names outside the frozen pattern, or credentials; those fields exist only in blueprint or plan-file configuration, and a violating plan is rejected.
- [ ] Capabilities per operation are static (`decision_verdicts` only for `ci_run`/`ci_checks`, `local_checkout_access` per operation, `external_effects`, `loop_revision_mode: clean_slate`) and validation queries capabilities, not names; a test adapter with different capabilities proves this.
- [ ] Dispatcher tool count stays at eight; the existing schema size and pinned-hash test passes (any increase needs an ADR-backed hash change).
- [ ] Older plans and manifests load unchanged.
- [ ] Tests cover each rejection and each valid operation.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
