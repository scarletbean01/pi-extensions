# 14: `run` uses a running daemon

**What to build:** when the **Factory daemon** already manages the factory, `pi-factory run` submits the input through it and waits for it to be final, so that one factory never has two managers. See `../spec.md`, user story 41.

**Blocked by:** 11 (Run one input without a daemon).

**Status:** ready-for-agent

- [ ] With the daemon managing the factory, `run` starts no private manager, and the factory stays managed by the daemon afterwards.
- [ ] Other queued inputs do not cause a refusal: the input joins the queue and `run` waits for its own.
- [ ] A stopped factory is refused without submitting.
- [ ] Output, `--json`, `--reference` and exit codes are the same as for a private run.
- [ ] Interrupting `run` never releases the factory from the daemon.
- [ ] Where waiting for a person, timeouts or cancelling on Ctrl-C are already built, they behave the same on this path; whichever ticket lands second covers it.
