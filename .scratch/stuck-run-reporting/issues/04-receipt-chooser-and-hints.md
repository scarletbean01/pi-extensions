# 04: Receipt chooser and hints

Spec: `../spec.md` (stories 21-27)

**What to build:** `pi-factory receipt` with the input left out opens the chooser with every input the factory has had, so nothing has to be looked up. `status` points to `receipt`.

**Blocked by:** 03 (The receipt command); `factory-command-ease` 03 (Arrow-key chooser for discard) and 07 (Readable queue in status and monitor)

**Status:** done on `main` in `f21a351`

- [x] Lists all inputs, finished and discarded included, newest first, with queue number, outcome and brief; typing filters by brief or outcome
- [x] A bare `receipt` asks for the factory when more than one has inputs
- [x] The chooser works with the daemon down
- [x] The queue view's count of finished inputs names the command that lists them
- [x] The "Attention" hint for a failed run names `pi-factory receipt`

Verified with the real CLI in a PTY against a stopped daemon, explicit selector and non-TTY regressions, and the status, monitor and queue output tests.
