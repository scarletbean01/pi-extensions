# Define mechanical write-scope enforcement and shared-checkout writer attribution

Type: grilling
Status: closed
Assignee: scarlet_bean
Blocked by: 03

## Question

Building on the snapshot representation and failure boundaries settled in [Specify scalable working-tree snapshotting across Git and non-Git checkouts](03-specify-scalable-working-tree-snapshotting.md), frozen Ticket 16 ([`.scratch/software-factory-implementation/issues/16-enforce-write-scope-mechanically.md`](../../software-factory-implementation/issues/16-enforce-write-scope-mechanically.md)) specifies an opt-in check (`enforce_write_scope`) that fails a **Node** **Attempt** whose modified paths fall outside its declared `write_paths` (**Write scope**), closing the loophole where an implementing **Agent** passes deterministic tests by editing or weakening `test/**`. However, on `shared_cwd`, [`bootstrap/ownership.ts`](../../../bootstrap/ownership.ts) only serializes *overlapping* `write_paths`: two parallel branches or review **Loop bodies** with *disjoint* `write_paths` run concurrently in the same physical directory, so whole-tree before/after diffs cross-contaminate both **Write scope** checks and [`bootstrap/lanes.ts`](../../../bootstrap/lanes.ts) **Risk lane** assessments.

Decide:

1. How are changed paths attributed when parallel nodes or **Loop bodies** execute on `shared_cwd` (for example: serializing writers whenever mechanical **Write scope** or **Risk lanes** are active on `shared_cwd`, vs. attributing diffs against concurrently admitted writers' `write_paths` and failing all active writers closed if any changed path falls outside their union, vs. per-node scoped baselines), while keeping the model clean for future per-run or per-branch worktrees?
2. What exact path classes count toward a **Node**'s **Write scope** (handling `read_paths`-only nodes with empty/omitted `write_paths`, Command nodes, declared `required_artifact_paths`, untracked/temporary files created and deleted within the attempt, and excluded `.git` / `node_modules` / `.pi/agent-sessions` trees)?
3. How should configuration precedence, operator ceilings (`bootstrap.json`), published **Factory definition version** freezing vs. launch-time reading, warning-only vs. fail-closed defaults, and **Loop body** revision feedback work without creating a second feedback routing path?

## Resolution

The operator confirmed both decision rounds. This resolution supersedes the deferred implementation ticket where the two differ.

### Checkout isolation and attribution

- Key coordination to the physical checkout, not a run ID, path spelling, Git repository, or declared path glob. With blocking **Write scope** or active **Risk lanes**, exclude other work on that checkout from each **Attempt**'s observation window. Agents and Command nodes are potential writers even when they have no `write_paths`. Within the owning review loop, keep per-attempt observation windows non-overlapping; allow the loop's own members to proceed in dependency order without reacquiring a conflicting loop hold.
- For **Risk lanes**, exclude outside work from the cumulative loop baseline through finalization, including parked periods, revisions, and Human waits. Keep the per-attempt scope check separate from that cumulative comparison. Preserve the existing unknown-scope floor (`closed` when a `closed` lane is configured, otherwise `wide`). Do not infer the writer from which declared glob a change happened to match.
- Both Direct runs and Software factory launches running the updated harness must participate, even in warning-only mode, so a non-enforcing run cannot overlap an exclusive observation. Preserve existing concurrency when neither run needs exclusivity; this does not loosen existing factory Capacity holds or ordinary overlapping-path ownership. Use the existing admission and recovery mechanisms rather than introducing a dispatcher scheduler. A different physical checkout can have its own guard; this does not deliver worktree provisioning.
- This is cooperation among participating runs, not a filesystem sandbox. Manual editors, older harnesses, and untracked background processes are outside the guarantee. If interference or loss of valid observation is detected, report unknown scope rather than attributing the change to a node. Keep the hold when a writer may still be active; report `needs_attention` and use existing recovery and settlement rather than guessing from Host liveness.

### What counts

- Compare complete before/after attempt snapshots using the inventory and path identity from [Specify scalable working-tree snapshotting across Git and non-Git checkouts](03-specify-scalable-working-tree-snapshotting.md#resolution). Include ignored and untracked entries that persist at an endpoint and honor the settled exclusions for Git administration, root `node_modules`, and root `.pi/agent-sessions`. Compare observed project-relative paths to `write_paths`; a rename affects both source and destination, and permission for a symlink path does not authorize changes to its target.
- Omitted or empty `write_paths` means no permitted observed change, including for Command nodes. `read_paths`, `required_artifact_paths`, and output contracts never grant writes. Declare an in-checkout build output in `write_paths` if it must persist. The check concerns net changes, not create/delete or edit/revert activity that leaves identical endpoints.

### Configuration and outcomes

- P0 defaults to warning-only; blocking enforcement is opt-in. Resolve explicit values before project defaults, then global defaults, then the built-in default. Resolve and freeze a factory version's selected mode at publication. Resolve a Direct run's mode at launch. Recheck live operator policy at launch: it may require stricter behavior, never weaken a published requirement. Bind the effective mode to the run; do not reread it on revisions or recovery, or rewrite a queued input's bound version.
- Warning-only reports a definite violation only with attributable evidence; otherwise report unknown scope. It does not change attempt outcomes on scope evidence alone and does not demand exclusivity by itself. Blocking mode does not credit a passing test, artifact, or prior check in place of passing Write scope evidence. Incomplete evidence is `unverified` and cannot authorize success. Once execution is known to have stopped, incomplete snapshots alone do not keep a checkout held.
- On a proven violation in blocking mode, record the node, attempt, offending paths, and allowed scope in durable evidence; fail the attempt, block its dependants and settle its review loop under the existing failure rules. Do not fabricate a Decision node's reject verdict, reserve a revision, or roll back files automatically. The findings are available for operator review. Ordinary actionable test failures still use the existing verdict, reservation, and handoff path. Preserve [the Command decision-routing contract](../../../docs/adr/0007-command-decision-node-verdicts.md).

### What the P0 spec must test

Cover a legitimate in-scope change and an out-of-scope change; omitted scopes on Agents and Command nodes; a required artifact outside scope; rename across the scope boundary; warning-only and incomplete evidence; and a surviving writer holding the checkout. Show that disjoint branches or a Direct run and a factory run cannot overlap an exclusive window on the same physical checkout, that an unrelated checkout can continue, and that parked revisions cannot pick up a sibling's changes in the Risk lane. Show that a scope violation cannot create a successor handoff or consume revision budget, while an expected test rejection still can. Verify that a queued Factory input uses its bound version and that live policy cannot weaken its enforcement.

This closes the design decision only; no runtime behavior or schema has changed.
