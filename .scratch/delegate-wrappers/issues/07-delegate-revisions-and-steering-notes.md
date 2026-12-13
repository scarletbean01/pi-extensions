# 07: Delegate revisions (fresh and resume) and Steering notes

**What to build:** A delegate in a revision loop starts each revision from a clean slate carrying rejection feedback and attempt history, or, when the node opts in and the adapter declares session resume, resumes the prior session. A human can submit a **Steering note** between attempts and it is appended to the next prompt; a note against a currently running attempt is rejected with a clear reason. A delegate that tries to ask a clarifying question ends its turn with its best attempt or fails. See Revisions and Governance in the [spec](../../graph-evolution/spec-delegate-wrappers.md) and [ADR 0009](../../../docs/adr/0009-file-backed-steering-notes-in-turn-messages.md).

**Blocked by:** 04, 05

**Status:** ready-for-agent

- [ ] Default `fresh`: each revision is a new invocation whose prompt carries rejection feedback and attempt history in the same shape the Pi worker uses.
- [ ] `resume` is allowed only if the adapter declares session resume (validated at plan time); it reuses the prior session identifier, and a stub-adapter hook lets the adapter pin its recorded system prompt across resumes.
- [ ] An exited, resumable harness carries no resident local `resume_risk` between attempts.
- [ ] A Steering note submitted between attempts is appended to the next attempt's prompt via the existing file-backed steering mechanism.
- [ ] A Steering note submitted against a running delegate attempt is rejected at submission with a clear reason, and nothing is queued silently.
- [ ] A delegate that ends asking a question does not leave the node waiting: it settles with its best attempt or as a failure, per the declared Output contract.
- [ ] Tests via the fake harness: clean-slate versus resume across a loop revision, steering between attempts, steering rejected mid-attempt, clarifying-question handling.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
