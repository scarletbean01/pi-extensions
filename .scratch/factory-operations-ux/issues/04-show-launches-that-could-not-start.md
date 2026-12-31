# 04: Show launches that could not start

**What to build:** when the daemon cannot even begin a launch, for example because the **Host backend** preflight fails, `status` and `monitor` show the factory's latest advance error instead of leaving only the previous run's result on screen. The running daemon reports it, as it already reports takeover refusals. Nothing new is persisted. See `../spec.md`, user stories 22 and 23.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] With the fake `hc` made to fail preflight, a submitted input leaves `status` and `status <factory>` showing that the launch could not start, with the cause, bounded and scrubbed.
- [x] `monitor` shows the same.
- [x] The message disappears once a later advance succeeds.
- [x] It is shown only for the factory that had the error.
- [x] With the daemon down, no stale error is shown.
- [x] `status --json` carries the same facts.

## Evidence

Review 2 CLEAN; final commit `338aa4dfa884cb38b89a8fe2677be06c344a16dd`. Default deterministic suite: 3161 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

Record minor findings in `BUGS.md` later. Real `hc`/Herdr host, systemd service, and real terminal window were not verified; opt-in live tests were skipped.
