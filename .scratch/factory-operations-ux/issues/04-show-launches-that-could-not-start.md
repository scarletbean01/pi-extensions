# 04: Show launches that could not start

**What to build:** when the daemon cannot even begin a launch, for example because the **Host backend** preflight fails, `status` and `monitor` show the factory's latest advance error instead of leaving only the previous run's result on screen. The running daemon reports it, as it already reports takeover refusals. Nothing new is persisted. See `../spec.md`, user stories 22 and 23.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] With the fake `hc` made to fail preflight, a submitted input leaves `status` and `status <factory>` showing that the launch could not start, with the cause, bounded and scrubbed.
- [ ] `monitor` shows the same.
- [ ] The message disappears once a later advance succeeds.
- [ ] It is shown only for the factory that had the error.
- [ ] With the daemon down, no stale error is shown.
- [ ] `status --json` carries the same facts.
