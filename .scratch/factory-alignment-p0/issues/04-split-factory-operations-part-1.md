# 04: Split factory operations, part 1: storage, passive inspection, publication

**What to build:** The factory operations facade keeps every existing callable and behavior, while one internal storage module owns SQLite connection policy, attachment, migrations and row integrity, and passive inspection and version publication/restore move into their own workflow modules. This is a behavior-preserving refactor; see the Module boundaries decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The existing facade and exports keep working unchanged; existing imports and sync/async contracts are preserved.
- [ ] One internal storage module owns connection policy, attachment, migrations and row integrity, reusing the existing record codecs (no second authority).
- [ ] Passive opens stay separate from writer recovery and launch preflight: passive inspection does not recover a hot journal or upgrade a database, and receipt lookup does not require the coordination database.
- [ ] Version publication/restore owns its complete transaction and keeps the manager authority, deletion guards and shared release-evidence validation as single sources of truth.
- [ ] No schema change, no hook framework, no dispatcher tool change, lock order unchanged.
- [ ] The existing crash-window, hot-journal and passive-read regressions pass unmodified in behavior; source-layout checks are adapted to preserve their coverage rather than pin bodies to the facade.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
