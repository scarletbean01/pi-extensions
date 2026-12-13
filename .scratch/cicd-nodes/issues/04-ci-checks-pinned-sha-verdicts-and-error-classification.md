# 04: `ci_checks`: Pinned SHA, verdicts, polling and error classification

**What to build:** A `ci_checks` node waits on the checks already running for an exact commit and routes a review loop on the result: green approves, a failing or timed-out check rejects with bounded feedback and spends a revision, and any infrastructure problem fails without spending one. This is the first real GitHub adapter: REST with conditional polling, never `gh`. See Operations, Pinned SHA and staleness, Verdict mapping, and Remote waits in the [spec](../../graph-evolution/spec-cicd-nodes.md), [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md) and [ADR 0007](../../../docs/adr/0007-command-decision-node-verdicts.md).

**Blocked by:** 02, 03

**Status:** ready-for-agent

- [ ] The node pins a commit (upstream output or local `HEAD` at attempt start), records it in the Execution handle and evidence, and evaluates only check runs whose head commit equals it.
- [ ] A moved branch or PR head settles `failure` with error class `stale_head` and spends no revision.
- [ ] `success` approves; `failure` and `timed_out` reject with failed job names and a size-capped log tail marked as untrusted data; a revision is spent.
- [ ] `cancelled`, `startup_failure`, `action_required`, stale, and `neutral` or `skipped` on a required check settle `failure` with no verdict and zero revisions.
- [ ] Optional `required` check names; the default is every check on the commit with at least one existing; no checks within a grace window is `failure` (`no_checks`).
- [ ] Authentication, permission, not-found-masking, rate-limit, server, GraphQL-error and network problems settle `failure` with an error class and zero revisions.
- [ ] Polling uses conditional requests (not-modified responses), a ten-second floor, and backoff honoring retry and rate-limit headers; backoff never spends a revision.
- [ ] A `closed` Risk lane on an approving ci decision settles `blocked`.
- [ ] No exit code is read anywhere; the adapter is a pure module and the runner owns the polling loop.
- [ ] Pure fixture tests of recorded REST responses cover conclusion classification, pagination and null handling; runner tests via the fake cover the scenarios above, including a loop that rejects then approves.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
