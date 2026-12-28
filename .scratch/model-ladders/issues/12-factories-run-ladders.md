# 12: Factories run ladders

**What to build:** A published factory can use ladder personas, inside and outside review loops. The managing Pi session starts each new **Agent**, and the checkout is released only when every one of them has settled. No factories exist yet, so formats can change without migration. See the spec's *Starting the next agent* and *Factories*.

**Spec:** [spec.md](../spec.md). User stories: 8, 45, 49, 50, 53.

**Blocked by:** [06: A ladder stops safely](06-a-ladder-stops-safely.md), [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** ready-for-agent

- [ ] Persona files and inline draft personas can both declare ladders, with the same validation.
- [ ] Publication freezes the resolved ladder into the **Factory definition version**. Later alias or persona edits don't change what that version runs.
- [ ] The managing session drives each succession within its management cycle, under its authority checks. A session that has lost authority can't start an agent.
- [ ] With no managing session, the climb waits. It continues after a resume or takeover.
- [ ] A stopped factory doesn't cut short a run that is already going.
- [ ] **Settlement** covers every agent the ladder started or may have started. **Capacity holds** stay while any of them could still act.
- [ ] Cancelling a factory run stops the ladder as it does in a Direct run.
- [ ] Bundled templates keep single models and their published output is unchanged.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- From ticket 05 review r4: human waits (`bootstrap_request_direction`) are only reachable in factory runs. When factories run ladders, verify human waits in a **chain** are read from the ladder's current agent (now handled via the shared `evaluateDependentWait` / `readInstanceProgress` path in `bootstrap/node-admission.ts` rather than the old root-only chain check).
