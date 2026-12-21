# 07: Cancellation and process scope

**What to build:** Cancelling a **Run** (or hitting a deadline) stops an Antigravity delegate and everything it started, and **Settlement** claims a clean stop only when the process state proves it. See the [spec](../spec.md) (Implementation Decisions: Cancellation, No shared server; User Stories 15-16, 50-52).

**Blocked by:** 01

**Status:** done — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22 against code, docs and tests

- [x] Cancellation sends SIGTERM, waits a 4-second grace period, then SIGKILL, under a verified cgroup scope when one is available.
- [x] Without a cgroup scope, the process group is killed and a post-exit descendant scan runs; a surviving descendant fails the node closed with `resume_risk: unknown`.
- [x] Cancellation never infers clean settlement from an exit code.
- [x] A fake `agy` that spawns a descendant and ignores SIGTERM is covered by end-to-end tests for each of the three paths above.
- [x] A real-CLI check confirms that with the shared server disabled, no `agy` process or server survives after a cancelled attempt, and the observation is recorded in this ticket's evidence.
- [x] No setting or flag can re-enable the shared server, and tests assert that the argument is always present.
