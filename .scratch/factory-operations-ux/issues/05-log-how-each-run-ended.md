# 05: Log how each run ended

**What to build:** the **Factory daemon** writes one log line when a **Run** ends, naming the factory, the run, its input and its **Run outcome**, so that the journal says what happened. A run waiting for a person is logged as needing them, not as failed. See `../spec.md`, user stories 24 to 26.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] A run that succeeds produces one line in the daemon's log saying so.
- [ ] A run that fails produces one line saying so.
- [ ] A run that needs a person is logged as needing them, and no line calls it a failed run.
- [ ] The line appears once per run, across repeated watcher passes and a daemon restart.
- [ ] A successful run is not logged as a warning or an error.
