# 03: Clear the remaining type baseline and include `typecheck` in `all`

**What to build:** The strict typecheck is clean for the rest of the production sources (factory, coms, the subagent widget and its entry points), and `typecheck` becomes part of `all` so one command is the full verification. See the Typecheck gate decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 01, 02.

**Status:** done

- [x] The `typecheck` suite reports zero diagnostics across all configured roots, with no allowlist and no weakened strictness.
- [x] `all` runs `deterministic`, `typecheck` and `runtime`; runner tests assert the composition and that `live` stays excluded.
- [x] Default mode still reports `UNVERIFIED` and `--strict` still fails when the compiler or declarations are missing, now inside `all`.
- [x] The deterministic and runtime suites stay green; no persisted format changes. Runtime smoke tests retain the existing raw-editor and tool behavior; Pi 1.8's required tool labels mirror their existing names, and its notification API has no `success` level, so clear notices use the supported `info` level.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.

## Resolution note

Verified strict production typechecking against genuine Pi 1.8.0 declarations from `/tmp/factory-alignment-pi-typecheck-actual-1.8.0` via `PI_BOOTSTRAP_TYPECHECK_PI_ROOT`; all configured production roots pass with zero diagnostics. No allowlist, suppression or strictness change was introduced. Factory database rows are decoded from the SQLite boundary, the passive-read and operation dispatch unions are typed, Pi editor internals use typed reflective access, and tool result details and thinking overrides have explicit safe types. Projection types now reflect intentionally omitted optional fields; no persisted format changed.

`node bootstrap/run-tests.ts all` passes deterministic (1,935 tests), the typecheck gate, and runtime (64 tests), in that order; live remains excluded. Runner tests exercise default and strict missing-compiler and missing-declarations behavior through `all`. One initial full run hit an existing cross-process wake-claim race (2 sends observed in one round); the deterministic suite passed on immediate rerun and a subsequent full `all` run passed. This runtime issue was not modified.
