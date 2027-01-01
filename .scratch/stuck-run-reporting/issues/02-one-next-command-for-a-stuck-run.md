# 02: One next command for a stuck run

Spec: `../spec.md` (stories 8-17)

**What to build:** A run that cannot finish on its own appears under "Action needed" with one command to type, or a statement of what is awaited. The daemon reports, per held run, why it has not settled, any cancel request and whether clearance is allowed.

**Blocked by:** None (can start immediately)

**Status:** done on `feat/factory-command-ids`

- [x] Order: answer a pending Direction request; retry a launch that never started; cancel a stuck run not yet cancelled; clear an eligible hold; otherwise say what is awaited
- [x] A requested cancel is shown first, with its time
- [x] `clear` is printed only when eligible, without flag values, beside a reminder to check nothing is still running
- [x] A healthy running run suggests nothing
- [x] With the daemon down, `status` says the next step cannot be judged and how to start the daemon
- [x] Hints shown by `pi-factory` name `pi-factory` commands where one exists
- [x] `status --json` only gains fields; help text and the operating guide are updated
