# Let a software factory restart a failed input

Status: ready-for-agent. Prepared 2026-12-22 from a grill-with-docs session (every recommendation accepted, plus a seam check). Vocabulary follows `GLOSSARY.md` (**Restart**, **Software factory**, **Factory definition version**, **Factory input**, **Launch attempt**, **Run**, **Capacity hold**, **Settlement**, **Stopped factory**, **Deleted factory**, **Discarded input**, **Write scope**). One term was added, **Restart**, and ADR 0019 records the decision.

## Problem Statement

An operator leaves a **Software factory** to work through its queue. A **Node** reports `partial`, the next one requires success, so it is `blocked` and the whole **Run** ends `blocked`. The factory treats that input as settled and moves on. The operator has to notice, submit the work again by hand, and the new run knows nothing about what the previous one did, although its changes are still sitting in the checkout.

A **Launch attempt** that fails before release has a related problem: nothing ran, yet the input blocks the head of the queue until someone retries it by hand.

## Solution

A **Factory definition version** can turn on **Restart**. The factory then launches another run for the same **Factory input** when a launch attempt is proven never to have released, or when a settled run ends `failed` or `blocked`. It does this on its own, up to a per-input limit. The new run executes the whole plan again, is told what the previous run reported and why it did not succeed, and continues on the checkout as that run left it. The input's receipt shows every run and why each restart happened.

## User Stories

1. As an operator, I want a factory to restart a run that ended `blocked`, so that a `partial` result in the middle of a plan does not need me to notice and resubmit.
2. As an operator, I want a factory to restart a run that ended `failed`, so that a recoverable failure gets a second chance unattended.
3. As an operator, I want a launch that never released to be relaunched automatically, so that the queue does not stall on a fault where nothing ran.
4. As a factory author, I want restarts off unless my definition turns them on, so that existing factories behave exactly as before.
5. As a factory author, I want the limit to default to 1 once restarts are on, so that I get one more try without choosing a number.
6. As a factory author, I want to set the limit up to 3, so that I can allow more tries where runs are cheap.
7. As a factory author, I want publication to reject a limit outside that range with a clear message, so that a mistake cannot spend tokens without bound.
8. As a factory author, I want the limit to be part of the immutable definition version and its digest, so that changing it is a visible, confirmed update.
9. As an operator, I want each input to follow the version it was accepted under, so that an update does not change how already queued work behaves.
10. As an operator, I want launch-failure restarts and failed-run restarts to share one per-input limit, so that the total number of tries is predictable.
11. As an operator, I want the restarted run to have my original brief unchanged, so that the assignment does not drift.
12. As an agent in a restarted run, I want each previous node's state, so that I know what finished and what did not.
13. As an agent in a restarted run, I want each previous node's report summary, warnings and next steps, so that I can act on what was learned.
14. As an agent in a restarted run, I want the reason the previous run blocked or failed, so that I do not repeat it.
15. As an agent in a restarted run, I want to be told that the previous changes are still in the checkout, so that I do not treat them as someone else's work or redo them.
16. As an operator, I want the carried-over report bounded and scrubbed like other attempt output, so that a long or sensitive report cannot bloat prompts or leak paths.
17. As an operator, I want transcripts and logs left out of the restarted run, so that prompts stay small.
18. As an operator, I want the factory never to reset my checkout, so that my own uncommitted work is safe.
19. As an operator, I want the restart to launch before the other queued inputs, so that the next input does not build on a half-finished change.
20. As an operator, I want a `partial` run not to restart, so that usable work is not redone.
21. As an operator, I want a cancelled run never to restart, so that cancelling means stop.
22. As an operator, I want a run that needs attention not to restart, so that unresolved work is not duplicated.
23. As an operator, I want an uncertain run never to restart, so that two sets of agents never edit the same checkout.
24. As an operator, I want a run that raised an exhaustion request to wait for my answer, so that a loop that did not converge is not repeated blindly.
25. As an operator, I want a stopped factory to launch no restart, so that stopping halts token spend.
26. As an operator, I want a deleted factory never to restart anything, so that retirement is final.
27. As an operator, I want the receipt to list every run of an input and why each restart happened, so that I can trace the history.
28. As an operator, I want inspect and the queue view to show a pending restart and how many remain, so that I know why the next input has not started.
29. As an operator, I want an input that used up its restarts to settle as it does today, so that the queue moves on.
30. As an operator, I want to be told when a restart happens and when the limit is used up, so that unattended activity is not silent.
31. As an operator, I want a pending restart to survive a crash, reload or takeover, so that the decision does not depend on one session's memory.
32. As an operator, I want a restart to happen at most once per failed run even if the scheduler runs repeatedly or a session changes mid-way, so that no run is duplicated.
33. As an operator, I want to call off a pending restart, so that I am not forced to spend tokens on work I no longer want.
34. As an operator, I want factory deletion to refuse while a restart is pending, so that deletion never silently drops work.
35. As an operator, I want metrics to count inputs once and runs individually, so that restarts do not distort quality figures.
36. As an operator, I want an **Outcome record** to apply to the input's final result, so that a superseded run is not recorded as what became of the change.
37. As an operator with a factory store from an earlier version, I want it upgraded only by an explicit write, so that read-only commands never migrate it.

## Implementation Decisions

- **Eligibility** is decided from durable records only, never from a session's memory or from what the **Host** reports. A launch failure qualifies only when non-release is proven; a finished run qualifies only when **Settlement** is proven and its outcome is `failed` or `blocked`.
- **Exclusions** take precedence over eligibility: cancellation intent on the run, an exhaustion request, any uncertainty, a stopped or deleted factory, an **Operator clearance**, or a used-up limit.
- Settlement is unchanged in what it proves and releases. A restart takes new **Capacity holds** through the normal reservation path, with a new attempt, task and request identity under the same input, bound version and queue position.
- A settled input is no longer necessarily final. A pending restart must be recorded durably in the same transaction that settles the run (or records non-release), so that no window exists where the next queued input can launch first.
- Every reader of input finality must account for this: head selection, queue occupancy and capacity, receipts, inspect and attention items, metrics, outcome records and deletion preconditions.
- The queue scheduler performs the restart through the same settle-then-launch cycle it already runs. It needs no new timer and no separate process.
- The limit is a definition-level setting. Its absence means off, so frozen versions keep their digests and behaviour.
- The previous run's report reaches the new run as part of the shared brief, clearly separated from the operator's brief, which stays unchanged. It is built from saved **Attempt output** and cause records, scrubbed and size-bounded with visible truncation. If that evidence cannot be read, do not restart: show why instead.
- Storage moves past version 14. Read-only commands do not migrate, and older builds refuse the newer store, as with earlier upgrades.
- A restarted run is an ordinary **Run**. Node behaviour, **Write scope**, risk lanes, verification and review loops are unchanged.

## Testing Decisions

- A good test asserts what an operator or a launched run can observe: what launches next, what brief it receives, what receipt, inspect, queue and metrics views show, and what never launches. It does not assert table layout or internal calls.
- **One seam**, confirmed with the user: the factory operations together with the queue scheduler, against a fake Herdr and real temporary databases. Prior art is the existing factory clearance and factory deletion tests, which already drive the scheduler this way.
- Cases: publish validation and digest; default off; restart after `blocked` (the `partial` into require-success case) and after `failed`; restart after proven non-release; brief contents, bounds and unreadable evidence; ordering ahead of queued inputs; limit shared across both kinds; every exclusion; repeated and concurrent scheduler advances; takeover with a pending restart; calling off; deletion refusal; upgrade from version 14 and older-build refusal.
- Update the factory guide and the related factory documents in the same change.
- No new test seams are introduced.

## Out of Scope

- Resuming from the failed node or reusing earlier node results.
- Resetting, stashing or branching the checkout, and worktrees.
- A manual `/factory restart` command.
- Restarting `partial`, cancelled, uncertain or exhausted runs.
- Restarting a single node inside a running run.
- Restarting direct runs.
- Recovering a dead managing session automatically.
- Turning restarts on in bundled **Factory blueprints**.
- Delays or backoff between tries.

## Further Notes

Points not discussed in the grill, confirmed by the user after the spec was written:

1. **Calling off** (story 33): `/factory discard` is extended to cover a pending restart, keeping the earlier runs' records. Nothing else removes one.
2. **Stopped then resumed:** a restart that was pending when the factory stopped launches after resume, like other queued work.
3. **Manual `/factory retry`** of an unreleased attempt stays as it is and does not use up the limit.
4. **Evidence that cannot be read** means no restart, rather than a restart without the history.

The decision is recorded in ADR 0019.
