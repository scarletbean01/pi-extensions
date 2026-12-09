# 01: Publish from a bundled template, starting with `review-droid`

**What to build:** An operator can run `/factory publish --template review-droid` and get the existing publish editor pre-filled with a complete, valid **Factory blueprint** draft, which still goes through the existing validation and human confirmation before it becomes a **Factory definition version**. This ticket builds the whole template mechanism, with `review-droid` as its first and only catalog entry: a parallel read-only fan-out (context mapping, correctness, security boundary, mutation probe) ending in an all-success `review-synthesizer` whose structured result is advisory. See the Blueprint catalog, Model aliases, Protected tests and audit, and Write scope decisions in the [P1 spec](../../factory-alignment/spec-p1.md).

**Blocked by:** The P0 build (mechanical blocking **Write scope** and shared snapshot evidence must be merged).

**Status:** ready-for-agent

- [ ] `/factory publish --template <name>` pre-fills the existing editor from a static bundled catalog in the extension; plain `/factory publish` behaves as before. The existing validation and confirmation remain the only commit path, and no command writes anything before confirmation.
- [ ] An unknown template name fails and lists the bundled names.
- [ ] A template carries its **Persona** definitions inline in the draft; the publish path resolves them from the draft and freezes them in the retained definition. Nothing is written to any agents directory, and a template persona never collides with an operator persona of the same name. The inline-persona field is optional on the draft and needs no SQLite or manifest version bump.
- [ ] Templates reference only the model aliases `fast`, `build` and `reason`. Publication with a missing alias fails with a message naming that alias, and there is no fallback to the session model.
- [ ] The template publishes with blocking **Write scope** frozen into the version (operator policy may only strengthen it). Every read-only node declares an empty write scope, so any write by it fails mechanically.
- [ ] `review-droid` fans out read-only `context-mapper` (`fast`), `correctness-reviewer`, `security-boundary-reviewer` and `mutation-probe-reviewer` (`reason`) into `review-synthesizer` with an all-success join: a failed reviewer blocks the synthesizer with a named cause. The synthesizer's structured result carries a summary, risk class, inline findings (path, line, severity, finding, suggested fix) and uncovered acceptance gaps, and no verdict.
- [ ] The scratchpad mutation probe exists only on the mutation-probe reviewer, with shell access limited to a scratch copy. Its safety rests on the snapshot check of the real checkout plus a persona instruction; no sandbox is claimed.
- [ ] No ambient skills in any template persona, and the serialized dispatcher tool schemas gain zero bytes against the existing ceiling.
- [ ] Tests: the template runs through the launch planner as a dry run and validates; its frozen draft has blocking **Write scope**; publishing fails naming a missing alias; an unknown name lists the catalog; a read-only node that writes fails; a template persona does not collide with an operator persona; the tools-budget test still passes.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
