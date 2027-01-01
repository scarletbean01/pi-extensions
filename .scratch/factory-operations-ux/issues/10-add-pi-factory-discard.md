# 10: Add `pi-factory discard`

**What to build:** `pi-factory discard` removes work from the queue of a daemon-managed factory, so the operator does not have to take the factory back into Pi. With no input ID it shows a numbered list in the terminal, with the same entries and actions as `/factory discard`. See `../spec.md`, user story 55.

**Blocked by:** 09 (Pick what to discard in Pi).

**Status:** done

- [x] `pi-factory discard <factory> <input-id>` discards a queued input, pending restart or discardable failed launch, and cancels the running input.
- [x] `pi-factory discard <factory>` and `pi-factory discard` show numbered lists, with the same entries as the Pi command; one entry is chosen per command.
- [x] Each action asks for confirmation in a terminal and takes `--yes` without one, as other commands do.
- [x] Without a terminal and without an input ID, it fails with the usage text and changes nothing.
- [x] Cancelling the list or declining changes nothing.
- [x] With the daemon down, or for a factory the daemon does not manage, it refuses with the next step.
- [x] It is refused inside Bootstrap worker sessions.
- [x] Usage text and the operating guide describe it.

## Evidence

Review 1 CLEAN (Opus, medium effort); ticket commit `49bf933`, merged as `58020a6`. Combined with ticket 11: deterministic 3199 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

BUG-241 to BUG-247 in `BUGS.md`. A real terminal window, real `hc` or Herdr, systemd, and the runtime and live suites were not verified.
