# A factory may restart a failed input as a new run

A **Factory definition version** can opt in to **Restart**: when a launch attempt fails before release, or a settled run ends `failed` or `blocked`, the factory launches another **Run** for the **same factory input** on its own, up to a per-input limit (default 1, at most 3). Settlement still ends the previous run and releases its holds. What changes is that a settled input is no longer necessarily finished. The restarted run executes the whole plan again, is told what the previous run reported, keeps the previous run's changes in the checkout, and goes ahead of the other queued inputs.

## Considered options

- **Submit a copy as a new input.** Rejected: it leaves the two runs unlinked, goes to the back of the queue and counts against queue capacity, while the per-input limit needs the link anyway.
- **Resume from the failed node, reusing succeeded results.** Rejected: one run would trust another run's results, which may no longer match the checkout.
- **Reset the checkout before restarting.** Rejected: factories run in the operator's checkout, so a reset can destroy work the factory did not create.
- **Restart exhausted review loops too.** Rejected: an exhaustion request already asks a person, and the same brief has been shown not to converge.

## Consequences

- Uncertain, cancelled, `partial` and `needs_attention` outcomes never restart, nor does anything in a stopped or deleted factory. The rule that uncertain execution is never replayed is unchanged.
- Readers that treat a settled input as final (queue occupancy, receipts, metrics, deletion preconditions, outcome records) must account for a pending or later run.
