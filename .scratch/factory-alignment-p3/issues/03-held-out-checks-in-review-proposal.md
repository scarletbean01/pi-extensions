# 03: Held-out checks in `/factory review-proposal`

**What to build:** During the interactive `/factory review-proposal`, a reviewer can explicitly run a **Held-out check**: a named, human-declared verification command. Its result is shown beside the candidate rule as advisory mechanical evidence, never decides or blocks confirmation, and is not stored. Commands come only from a project-config allow-list of named argument vectors with no shell; the reviewer picks the check in the dialog and a **Constraint proposal** never names or carries one, so agent-authored text can never choose what runs on the operator's machine. The checkout is snapshotted before and after with P0's bounded snapshot primitive, and a check that changed anything is flagged invalid. This is detection, not isolation. See the Held-out checks decisions in the [P3 spec](../../factory-alignment/spec-p3.md).

**Blocked by:** The P0 build must be merged (specifically the bounded snapshot primitive). Independent of tickets 01 and 02.

**Status:** done

- [x] Project config can declare named checks as argument vectors, with no shell. The reviewer picks a declared name in the review dialog; with none declared, no "Run check" is offered. A proposal never names or carries a check, and its text is never parsed for one or executed. The proposal tool and proposal store are unchanged.
- [x] A check runs only inside the interactive `/factory review-proposal` after the reviewer explicitly chooses "Run check", in the proposal's canonical checkout. It never runs from the proposal listing, inspection or the viewer.
- [x] Every check has a timeout, an output cap and a scrubbed environment; a runaway or leaky command cannot hang the session or expose its environment.
- [x] The dialog shows the check name, exit status, duration and a bounded output tail beside the candidate rule, and states that a pass shows only what the check printed and does not prove the rule correct.
- [x] The result is advisory and non-blocking: it never blocks or auto-decides Confirm, including when the check fails. It is not persisted, and the check runs fresh on each review.
- [x] Before the first snapshot, the check takes an exclusive checkout lease from `checkout-observation.ts` without waiting. If the checkout is held, nothing runs, the refusal names the holding run and node, and Confirm and Reject stay available.
- [x] The lease is held until the after snapshot is taken, is released after a pass, failure or timeout, and is kept while a check process may still be running. A node starting meanwhile waits for it.
- [x] The checkout is snapshotted before and after the run with the P0 primitive. Any change marks the result invalid and is flagged prominently. The primitive makes no single-checkout assumption.
- [x] The **Constraint proposal** lifecycle and the constraints file are otherwise unchanged. No new dispatcher tool, no SQLite change, no manifest bump, and zero added dispatcher schema bytes.
- [x] Tests, in the existing proposal review tests: a check never runs from the listing, inspection or the viewer; it runs only after an explicit choice; only declared names can be picked; command-like proposal text never runs; with no declared checks there is no "Run check"; a check that modifies the checkout is flagged invalid; a busy checkout refuses the check and names the holder; a node starting during a check waits, and the lease is released after failure and timeout; the result is not persisted; a failing check does not block confirmation; timeout and output cap are enforced; the environment is scrubbed; the tools-budget test passes.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` is updated where this ticket changes it, including the explicit statement that this is detection, not isolation and not a sandbox, and stale claims are removed.

## Notes

Retaining the lease for a check process that cannot be stopped is implemented but has no test.
