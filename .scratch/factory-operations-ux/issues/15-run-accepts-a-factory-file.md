# 15: `run` accepts a factory file

**What to build:** `pi-factory run` also accepts a **Factory file**: it publishes it into the persistent store, as `apply` does, then runs the input. This gives a way to publish and run with no daemon. See `../spec.md`, user story 50.

**Blocked by:** 11 (Run one input without a daemon).

**Status:** ready-for-agent

- [ ] Given a file for a new factory or a changed definition, `run` shows `apply`'s confirmation, publishes on approval and runs the input on that version.
- [ ] Without a terminal it needs `--yes`, and otherwise changes nothing.
- [ ] An unchanged file publishes nothing and asks nothing.
- [ ] A change that `apply` would refuse without `--force` is refused by `run`.
- [ ] Publishing this way does not make the factory a daemon member.
- [ ] No temporary store is used.
- [ ] Usage text and the operating guide describe it.
