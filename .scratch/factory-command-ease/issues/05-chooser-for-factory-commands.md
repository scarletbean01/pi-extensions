# 05: Chooser for factory commands

Spec: `../spec.md` (stories 29-36)

**What to build:** `cancel`, `stop`, `resume`, `add` and `remove` without a factory name open the chooser, listing only the factories the command would change.

**Blocked by:** 03 (Arrow-key chooser for discard)

**Status:** done on feat/factory-command-ids

- [x] `cancel` offers factories with a running input; `stop` managed ones not stopped; `resume` stopped ones; `add` unmanaged ones; `remove` managed ones
- [x] One candidate skips the chooser and is named, and the usual confirmation follows
- [x] A bare `resume` shows the chooser even with one candidate, since it asks no confirmation
- [x] No candidate gives a clear message
- [x] With a factory given, or without a terminal, each command behaves as today
- [x] Help text is updated
