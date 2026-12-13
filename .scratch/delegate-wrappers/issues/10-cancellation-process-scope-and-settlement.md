# 10: Cancellation, process scope and Settlement for delegates

**What to build:** Cancelling or recovering a delegate terminates its whole process tree and **Settlement** fails closed when a descendant may survive. Cancel sends a terminate signal, waits a four-second grace period, then force-kills. Where the system supports it the delegate launches under a user-level system scope so the control group can be verified empty; otherwise the runner kills the process group and scans for surviving descendants. The generic **Execution handle** replaces the command node's process-group-only record and is read by recovery and by the factory settlement module's local-execution axis. See Cancellation and process settlement in the [spec](../../graph-evolution/spec-delegate-wrappers.md), [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md) and [docs/factory-settlement.md](../../../docs/factory-settlement.md).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] The generic Execution handle records enough (process group, scope identity where used, launch mode) for recovery after a crash of Bootstrap itself; command nodes keep working through the same record, and older command-node handles remain readable.
- [ ] Cancellation: terminate, four-second grace, force-kill; the harness gets the chance to flush session state.
- [ ] Where a user-level system scope is available, a verified-empty control group is required for clean settlement; otherwise the process group is killed and descendants are scanned after exit. The subreaper approach is not used.
- [ ] A surviving or unverifiable descendant sets `resume_risk` to unknown and fails Settlement closed; Operator clearance cannot override it; a verified-empty scope allows settlement.
- [ ] Clean settlement is never inferred from an exit code alone; a cancelled run cannot masquerade as safe.
- [ ] Recovery after a simulated Bootstrap crash finds the persisted handle and settles correctly.
- [ ] Tests: nested children that survive terminate (both scope and descendant-scan paths), cancel during grace period, crash recovery, local-execution settlement axis (live or unknown descendant versus verified-empty scope). Prior art: existing cancellation and settlement tests.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-settlement.md` is updated where this ticket changes it, and stale claims are removed.
