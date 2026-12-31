# 10: Add `pi-factory discard`

**What to build:** `pi-factory discard` removes work from the queue of a daemon-managed factory, so the operator does not have to take the factory back into Pi. With no input ID it shows a numbered list in the terminal, with the same entries and actions as `/factory discard`. See `../spec.md`, user story 55.

**Blocked by:** 09 (Pick what to discard in Pi).

**Status:** ready-for-agent

- [ ] `pi-factory discard <factory> <input-id>` discards a queued input, pending restart or discardable failed launch, and cancels the running input.
- [ ] `pi-factory discard <factory>` and `pi-factory discard` show numbered lists, with the same entries as the Pi command; one entry is chosen per command.
- [ ] Each action asks for confirmation in a terminal and takes `--yes` without one, as other commands do.
- [ ] Without a terminal and without an input ID, it fails with the usage text and changes nothing.
- [ ] Cancelling the list or declining changes nothing.
- [ ] With the daemon down, or for a factory the daemon does not manage, it refuses with the next step.
- [ ] It is refused inside Bootstrap worker sessions.
- [ ] Usage text and the operating guide describe it.
