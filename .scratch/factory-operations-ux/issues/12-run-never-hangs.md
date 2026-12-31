# 12: `run` never hangs

**What to build:** `pi-factory run` always comes back with something the operator can act on. A run that needs a person is asked about in a terminal, or left held with the command that answers it. A launch that cannot start, or a timeout, ends `run` with the reason. See `../spec.md`, user stories 38, 44, 45 and 47.

**Blocked by:** 02 (Show runs that need you), 03 (Show why a launch failed), 04 (Show launches that could not start), 11 (Run one input without a daemon).

**Status:** ready-for-agent

- [ ] With a terminal, a pending **Direction request** is shown, the answer is sent and `run` carries on waiting.
- [ ] Without a terminal, `run` leaves the run held, prints the command that answers it and exits `6`.
- [ ] A run that needs a person with no request to answer, including a used-up revision loop after its response, exits `6` and says where to look. `run` never performs **Operator clearance**.
- [ ] A launch that fails or cannot start ends `run` with its cause, unless an automatic **Restart** will relaunch it.
- [ ] `--timeout` ends a waiting `run` with exit `7` and says what is still running or held.
- [ ] Uncertain or still-held results exit `7`.
- [ ] On each of these exits the factory is released, and no hold is cleared that the run still needs.
- [ ] `--json` carries the reason and any request ID.
