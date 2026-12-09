# 02: Clear the `bootstrap/` production type baseline

**What to build:** The strict typecheck is clean for every production source under the Bootstrap directory, so the gate can later become blocking without an allowlist. Existing diagnostics are fixed, not suppressed. See the Typecheck gate decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 01.

**Status:** ready-for-agent

- [ ] Running the `typecheck` suite reports zero diagnostics attributable to production sources under `bootstrap/`.
- [ ] Fixes are real type corrections; no `any`/`@ts-ignore`/`@ts-expect-error` blanket suppressions, no weakened strictness flag, no error allowlist.
- [ ] No runtime behavior change: the deterministic suite stays green and persisted formats are untouched.
- [ ] Any fix that needs a design judgment (not a mechanical type correction) is called out in the ticket's resolution note for review.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
