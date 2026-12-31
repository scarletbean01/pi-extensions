# 12: Docs

**What to build:** The operator documentation covers the daemon, the CLI and Factory files. See the [spec](../spec.md) (the whole spec) and ADR 0021.

**Blocked by:** 01, 02, 03, 04, 05, 06, 07, 08, 09, 10, 11

**Status:** ready-for-review

- [x] An operator can install the daemon, apply a Factory file and submit work by following the guide.
- [x] Each subcommand, its confirmations and its exit behaviour are described.
- [x] The guide states that any agent with `bash` can run the CLI and that refusing worker sessions is only a guard.
- [x] What still needs a Pi session is listed.
- [x] Existing statements that factory operations need an interactive Pi session are corrected.
