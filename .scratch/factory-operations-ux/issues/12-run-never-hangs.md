# 12: `run` never hangs

**What to build:** `pi-factory run` always comes back with something the operator can act on. A run that needs a person is asked about in a terminal, or left held with the command that answers it. A launch that cannot start, or a timeout, ends `run` with the reason. See `../spec.md`, user stories 38, 44, 45 and 47.

**Blocked by:** 02 (Show runs that need you), 03 (Show why a launch failed), 04 (Show launches that could not start), 11 (Run one input without a daemon).

**Status:** done

- [x] With a terminal, a pending **Direction request** is shown, the answer is sent and `run` carries on waiting.
- [x] Without a terminal, `run` leaves the run held, prints the command that answers it and exits `6`.
- [x] A run that needs a person with no request to answer, including a used-up revision loop after its response, exits `6` and says where to look. `run` never performs **Operator clearance**.
- [x] A launch that fails or cannot start ends `run` with its cause, unless an automatic **Restart** will relaunch it.
- [x] `--timeout` ends a waiting `run` with exit `7` and says what is still running or held.
- [x] Uncertain or still-held results exit `7`.
- [x] On each of these exits the factory is released, and no hold is cleared that the run still needs.
- [x] `--json` carries the reason and any request ID.

## Evidence

Review 4 CLEAN (Opus, medium effort); final ticket commit `1eae8bc`, merged with ticket 13. Deterministic 3236 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

BUG-253 to BUG-261 in `BUGS.md`. `run` gives up only when the records show that nothing can move without help, so a node that is alive but never starts keeps it waiting until Bootstrap's own timeouts or `--timeout`. Real agents, real `hc` or Herdr, a real terminal window, and the runtime and live suites were not verified.
