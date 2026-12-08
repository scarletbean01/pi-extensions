# Define mechanical write-scope enforcement and shared-checkout writer attribution

Type: grilling
Status: open
Blocked by: 03

## Question

Building on the snapshot representation and failure boundaries settled in [Specify scalable working-tree snapshotting across Git and non-Git checkouts](03-specify-scalable-working-tree-snapshotting.md), frozen Ticket 16 ([`.scratch/software-factory-implementation/issues/16-enforce-write-scope-mechanically.md`](../../software-factory-implementation/issues/16-enforce-write-scope-mechanically.md)) specifies an opt-in check (`enforce_write_scope`) that fails a **Node** **Attempt** whose modified paths fall outside its declared `write_paths` (**Write scope**), closing the loophole where an implementing **Agent** passes deterministic tests by editing or weakening `test/**`. However, on `shared_cwd`, [`bootstrap/ownership.ts`](../../../bootstrap/ownership.ts) only serializes *overlapping* `write_paths`: two parallel branches or review **Loop bodies** with *disjoint* `write_paths` run concurrently in the same physical directory, so whole-tree before/after diffs cross-contaminate both **Write scope** checks and [`bootstrap/lanes.ts`](../../../bootstrap/lanes.ts) **Risk lane** assessments.

Decide:

1. How are changed paths attributed when parallel nodes or **Loop bodies** execute on `shared_cwd` (for example: serializing writers whenever mechanical **Write scope** or **Risk lanes** are active on `shared_cwd`, vs. attributing diffs against concurrently admitted writers' `write_paths` and failing all active writers closed if any changed path falls outside their union, vs. per-node scoped baselines), while keeping the model clean for future per-run or per-branch worktrees?
2. What exact path classes count toward a **Node**'s **Write scope** (handling `read_paths`-only nodes with empty/omitted `write_paths`, Command nodes, declared `required_artifact_paths`, untracked/temporary files created and deleted within the attempt, and excluded `.git` / `node_modules` / `.pi/agent-sessions` trees)?
3. How should configuration precedence, operator ceilings (`bootstrap.json`), published **Factory definition version** freezing vs. launch-time reading, warning-only vs. fail-closed defaults, and **Loop body** revision feedback work without creating a second feedback routing path?
