# 04: The daemon survives restarts

**What to build:** After a crash, a restart or a reboot the daemon takes over the factories it was given and carries on with their queues. See the [spec](../spec.md) (user stories 8, 9; after a restart the daemon takes over) and ADR 0021.

**Blocked by:** 03

**Status:** done

- [x] Killing the daemon with work queued and starting it again runs that work, with no operator action.
- [x] If only the wrapped Pi process exits, the daemon starts a new one and takes its factories back.
- [x] A second daemon on the same state directory refuses to start.
- [x] A factory whose takeover is refused is reported in `status` and the log, and does not stop the others.
- [x] A stopped factory is still stopped after a restart.

Verification: reviewer delta-1 CLEAN at b2bb2b0761d4e8274c87554929747ff4ab6b5f99; 48 focused tests passed; strict typecheck clean; deterministic 3109 passed/5 skipped with only known baseline/compiler and command-node flake failures (flake passed isolated); diff checks passed.
