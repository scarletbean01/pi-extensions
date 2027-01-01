# 13: `run` survives interruption

**What to build:** an operator can stop a `pi-factory run`, and can pick up after one that died, without leaving a factory stuck or doing the work twice. See `../spec.md`, user stories 46, 48 and 49.

**Blocked by:** 11 (Run one input without a daemon).

**Status:** done

- [x] The first Ctrl-C cancels the run, waits for settlement and releases the factory.
- [x] A second Ctrl-C releases management, exits at once and says what is still running.
- [x] Termination and hang-up signals leave no private manager process and release the factory.
- [x] After a hard kill, rerunning with the same `--reference` and brief reaches the same input and does not create a second one.
- [x] A factory left managed by a dead process is taken over only with an explicit flag; without it `run` refuses and names the flag.
- [x] A live manager is never replaced, with or without the flag.
- [x] Usage text and the operating guide describe the flag and Ctrl-C.

## Evidence

Review 2 CLEAN (Opus, medium effort); final commit `bd919a0e4f5bbbcd4ac73ee16402abab9ef41498`. Deterministic 3210 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

BUG-248 to BUG-252 in `BUGS.md`. Ctrl-C and hang-up in a real terminal, real `hc` or Herdr, cancelling agent or delegate nodes, and the runtime and live suites were not verified.
