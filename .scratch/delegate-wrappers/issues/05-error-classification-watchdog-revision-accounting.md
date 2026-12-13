# 05: Error classification, inactivity watchdog and revision accounting

**What to build:** Infrastructure trouble never burns a revision, and a hung harness never blocks a run. Authentication, network, rate-limit, configuration and stall problems settle as `failure` and spend zero revisions. A schema-valid result that rejects the work is a `reject` and spends a revision, like a Pi reviewer. An inactivity watchdog and the attempt deadline bound every delegate. See Hangs and classification in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] A terminal event with a success subtype but an error flag (e.g. missing or invalid credential) settles as `failure`, never `success`.
- [ ] A terminal event reporting a failed turn settles as `failure` even when the process exits with code zero.
- [ ] Auth, network, rate-limit and config errors settle as `failure`, record an error class in `delegate_evidence`, and spend zero revisions.
- [ ] A schema-valid rejecting result settles as `reject` and spends one revision; a schema-invalid result is a failure, not a reject.
- [ ] The inactivity watchdog (default 600s, per-node `inactivity_s`) settles a silent delegate as `failure`; the attempt deadline applies and stops a looping harness.
- [ ] A stalled or prompt-blocked delegate records stall evidence in the existing shape, readable by existing tooling.
- [ ] The exit code is only a corroborating signal; tests cover disagreement in both directions.
- [ ] Tests via the fake harness: success, success-with-error-flag, clean-exit-failed-turn, auth failure, rate-limit failure, hang (watchdog), schema-invalid, schema-valid reject.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
