# 03: Arrow-key chooser for discard

Spec: `../spec.md` (stories 14, 16-24, 32, 33, 35, 36)

**What to build:** `pi-factory discard` without a factory or input opens an interactive chooser in place of the numbered list: arrows move, typing filters, Enter picks, Esc leaves. It is built into `pi-factory` with no new dependency, and is the chooser later tickets reuse.

**Blocked by:** None (can start immediately)

**Status:** done on feat/factory-command-ids

- [x] Arrow keys move, typing filters on the whole label, Enter picks; long lists scroll within the window
- [x] Esc or Ctrl-C changes nothing, and the terminal is restored however the chooser ends, signals included
- [x] Each input choice shows queue number, reference, brief and state, without terminal control characters
- [x] The factory step is skipped when only one factory qualifies, and the output names it
- [x] A pick is followed by the usual confirmation, and a pick whose state changed is never turned into a different action
- [x] Nothing to act on gives a clear message
- [x] It draws on standard error and needs both standard input and standard error to be terminals; otherwise behaviour is as today
- [x] A wrong explicit argument is an error and does not open the chooser
- [x] The existing numbered-list tests are rewritten for the chooser and still cover what they protected
