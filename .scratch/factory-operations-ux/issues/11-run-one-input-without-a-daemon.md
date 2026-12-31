# 11: Run one input without a daemon

**What to build:** `pi-factory run <factory> --file <brief>` runs one **Factory input** on a factory the daemon does not manage, waits until it is final, releases the factory and exits with a code for the outcome. It starts a private manager for that one factory. See `../spec.md`, user stories 37 to 40, 42 and 43, the One-shot runs decisions, and the amendment to ADR 0021.

**Blocked by:** 01 (Show how the last run ended), 05 (Log how each run ended), 06 (Make background running clear).

**Status:** ready-for-agent

- [ ] With no daemon running, `run` returns once the input is final: exit `0` when succeeded, `5` when finished but not succeeded, `1` when refused or in error, `2` on wrong usage.
- [ ] It waits through automatic **Restarts** and reports each one.
- [ ] Progress goes to stderr and one result to stdout; `--json` gives the input ID, run IDs and outcome.
- [ ] `--reference` sets the input's reference.
- [ ] It refuses, with the reason and no change, a factory that is stopped, held, has other queued inputs or has a live manager. A stop fence is not cleared.
- [ ] The private manager takes over no daemon member factory and takes neither the daemon lock nor its socket.
- [ ] Launch needs the same trust as in Pi.
- [ ] Afterwards the factory is released and no process started by `run` is left.
- [ ] It asks for no confirmation to run, and is refused inside Bootstrap worker sessions.
- [ ] While `run` manages a factory, `status` does not advise starting a daemon for it.
- [ ] Usage text and the operating guide describe it, and the ADR 0021 amendment no longer says "not built yet".
