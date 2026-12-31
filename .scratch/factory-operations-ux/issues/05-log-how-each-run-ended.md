# 05: Log how each run ended

**What to build:** the **Factory daemon** writes one log line when a **Run** ends, naming the factory, the run, its input and its **Run outcome**, so that the journal says what happened. A run waiting for a person is logged as needing them, not as failed. See `../spec.md`, user stories 24 to 26.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] A run that succeeds produces one line in the daemon's log saying so.
- [x] A run that fails produces one line saying so.
- [x] A run that needs a person is logged as needing them, and no line calls it a failed run.
- [x] The line appears once per run, across repeated watcher passes and a daemon restart.
- [x] A successful run is not logged as a warning or an error.

## Evidence

Review 3 CLEAN; final commit `b7c48af1c0356113a085e116a8c361c72aa72bfa`. Default deterministic suite: 3164 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

Record minor findings in `BUGS.md` later. Real `hc`, systemd, and journalctl were not verified; opt-in live tests were skipped.
