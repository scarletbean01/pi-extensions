# 10: Cancellation, process scope and Settlement for delegates

**What to build:** Cancelling or recovering a delegate terminates its whole process tree and **Settlement** fails closed when a descendant may survive. Cancel sends a terminate signal, waits a four-second grace period, then force-kills. Where the system supports it the delegate launches under a user-level system scope so the control group can be verified empty; otherwise the runner kills the process group and scans for surviving descendants. The generic **Execution handle** replaces the command node's process-group-only record and is read by recovery and by the factory settlement module's local-execution axis. See Cancellation and process settlement in the [spec](../../graph-evolution/spec-delegate-wrappers.md), [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md) and [docs/factory-settlement.md](../../../docs/factory-settlement.md).

**Blocked by:** 03

**Status:** done

- [x] Execution handles persist the process group, launch mode and scope when used; a previous-format command handle still permits Factory settlement.
- [x] The runner sends TERM, allows the four-second default grace, and force-kills remaining processes; the nested-scope fixture observes the harness flush.
- [x] Real user-scope and forced procfs fallback tests cover a TERM-resistant detached child; no subreaper is used.
- [x] Observation projects live or unverifiable local execution as unknown Settlement plus non-clearable `resume_risk`; the verified-empty scope passes the local check.
- [x] A successful event and zero exit cannot hide a surviving fallback descendant; cancellation during watchdog grace cannot publish success.
- [x] The crash test kills the runner, restarts it with the original config and checks the persisted scope is emptied before recording cancellation.
- [x] Delegate and Factory tests cover both nested paths, cancel during grace, crash recovery, live/unknown versus empty execution, and Operator clearance refusal (including unreadable status).
- [x] `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-settlement.md` document grace, handle recovery, scope/fallback behavior and clearance limits.
