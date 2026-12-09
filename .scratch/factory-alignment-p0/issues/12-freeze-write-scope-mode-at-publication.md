# 12: Freeze Write scope mode at factory publication

**What to build:** A published **Factory definition version** carries its selected Write scope mode, so an input queued against that version behaves the same regardless of later config changes, while live operator policy can only make it stricter. See the Write scope decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 04, 10.

**Status:** ready-for-agent

- [x] The mode is resolved and frozen at publication using the same precedence as a Direct run; no SQLite or manifest version bump.
- [x] At launch, live operator policy is rechecked and may require stricter behavior but never weakens a published requirement; the effective mode is bound to the run and not reread on revisions or recovery.
- [x] A queued input keeps its bound version; live policy cannot rewrite it.
- [x] Tests cover publication freezing, launch-time strengthening, an attempted weakening being ignored, and a queued input launched after a config change.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
