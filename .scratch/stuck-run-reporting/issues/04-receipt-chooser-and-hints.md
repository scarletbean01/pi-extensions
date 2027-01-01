# 04: Receipt chooser and hints

Spec: `../spec.md` (stories 21-27)

**What to build:** `pi-factory receipt` with the input left out opens the chooser with every input the factory has had, so nothing has to be looked up. `status` points to `receipt`.

**Blocked by:** 03 (The receipt command); `factory-command-ease` 03 (Arrow-key chooser for discard) and 07 (Readable queue in status and monitor)

**Status:** ready-for-agent

- [ ] Lists all inputs, finished and discarded included, newest first, with queue number, outcome and brief; typing filters by brief or outcome
- [ ] A bare `receipt` asks for the factory when more than one has inputs
- [ ] The chooser works with the daemon down
- [ ] The queue view's count of finished inputs names the command that lists them
- [ ] The "Attention" hint for a failed run names `pi-factory receipt`
