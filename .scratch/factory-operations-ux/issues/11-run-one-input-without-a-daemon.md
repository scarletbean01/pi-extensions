# 11: Run one input without a daemon

**What to build:** `pi-factory run <factory> --file <brief>` runs one **Factory input** on a factory the daemon does not manage, waits until it is final, releases the factory and exits with a code for the outcome. It starts a private manager for that one factory. See `../spec.md`, user stories 37 to 40, 42 and 43, the One-shot runs decisions, and the amendment to ADR 0021.

**Blocked by:** 01 (Show how the last run ended), 05 (Log how each run ended), 06 (Make background running clear).

**Status:** done

- [x] With no daemon running, `run` returns once the input is final: exit `0` when succeeded, `5` when finished but not succeeded, `1` when refused or in error, `2` on wrong usage.
- [x] It waits through automatic **Restarts** and reports each one.
- [x] Progress goes to stderr and one result to stdout; `--json` gives the input ID, run IDs and outcome.
- [x] `--reference` sets the input's reference.
- [x] It refuses, with the reason and no change, a factory that is stopped, held, has other queued inputs or has a live manager. A stop fence is not cleared.
- [x] The private manager takes over no daemon member factory and takes neither the daemon lock nor its socket.
- [x] Launch needs the same trust as in Pi.
- [x] Afterwards the factory is released and no process started by `run` is left.
- [x] It asks for no confirmation to run, and is refused inside Bootstrap worker sessions.
- [x] While `run` manages a factory, `status` does not advise starting a daemon for it.
- [x] Usage text and the operating guide describe it, and the ADR 0021 amendment no longer says "not built yet".

## Evidence

Review 1 CLEAN (Opus, medium effort); final commit `474dc317ec4871a84f4433139b1d94fff622f26f`. Deterministic 3189 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed. The reviewer also ran `run` with a Command node against a real `hc` 0.1.23 in an isolated session.

## Follow-ups

BUG-236 to BUG-240 in `BUGS.md`. A factory last managed from a Pi session that has closed, or a daemon member while the daemon is down, is refused until ticket 13's takeover flag. Until ticket 12, `run` keeps waiting on a failed or impossible launch and on a run that needs a person. Model-backed nodes, Herdr, Ctrl-C in a terminal, and the runtime and live suites were not verified.
