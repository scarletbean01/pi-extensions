# 03: Clear the remaining type baseline and include `typecheck` in `all`

**What to build:** The strict typecheck is clean for the rest of the production sources (factory, coms, the subagent widget and its entry points), and `typecheck` becomes part of `all` so one command is the full verification. See the Typecheck gate decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 01, 02.

**Status:** ready-for-agent

- [ ] The `typecheck` suite reports zero diagnostics across all configured roots, with no allowlist and no weakened strictness.
- [ ] `all` runs `deterministic`, `typecheck` and `runtime`; runner tests assert the composition and that `live` stays excluded.
- [ ] Default mode still reports `UNVERIFIED` and `--strict` still fails when the compiler or declarations are missing, now inside `all`.
- [ ] The deterministic and runtime suites stay green; no runtime behavior or persisted format changes.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
