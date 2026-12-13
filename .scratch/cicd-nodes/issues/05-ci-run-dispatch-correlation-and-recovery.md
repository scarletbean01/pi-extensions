# 05: `ci_run`: dispatch, correlation, idempotency and crash recovery

**What to build:** A `ci_run` node dispatches an allowlisted workflow for an exact commit and waits for its conclusion, reusing the remote run on a retry and starting a new one on a new attempt, so a crash can never produce a duplicate or an orphan. See Operations, Remote waits and Settlement, and Idempotency in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md).

**Blocked by:** 04

**Status:** ready-for-agent

- [ ] Dispatch intent and a correlation token (digest of run id, node id, attempt number and Pinned SHA) are persisted before the request is sent.
- [ ] When the response returns a run id the Execution handle is updated with the remote run reference; when the server returns none, the token embedded in a workflow input and the run name plus head commit and creation time correlate the run (self-hosted fallback).
- [ ] Recovery after a crash between sending and recording finds the run by token and reuses it; no second dispatch occurs (tested with a simulated crash).
- [ ] A retry of the same attempt reuses the remote run; a new attempt in a revision loop dispatches a new run even on the same commit.
- [ ] `ci_run` dispatches only workflows on the frozen allowlist; anything else is refused at validation and at launch.
- [ ] Verdict, error classification and polling behavior from ticket 04 apply to the dispatched run, including the Pinned SHA staleness check.
- [ ] Tests via the fake: dispatch with and without a returned run id, crash recovery, retry versus new attempt, allowlist refusal, a red-then-green loop.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
