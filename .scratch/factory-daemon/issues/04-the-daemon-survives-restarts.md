# 04: The daemon survives restarts

**What to build:** After a crash, a restart or a reboot the daemon takes over the factories it was given and carries on with their queues. See the [spec](../spec.md) (user stories 8, 9; after a restart the daemon takes over) and ADR 0021.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Killing the daemon with work queued and starting it again runs that work, with no operator action.
- [ ] If only the wrapped Pi process exits, the daemon starts a new one and takes its factories back.
- [ ] A second daemon on the same state directory refuses to start.
- [ ] A factory whose takeover is refused is reported in `status` and the log, and does not stop the others.
- [ ] A stopped factory is still stopped after a restart.
