# Specify scalable working-tree snapshotting across Git and non-Git checkouts

Type: grilling
Status: closed
Assignee: scarlet_bean
Blocked by: none

## Question

[`bootstrap/verification.ts`](../../../bootstrap/verification.ts) caps filesystem working-tree walks at `MAX_SNAPSHOT_FILES = 5000` and `MAX_SNAPSHOT_BYTES = 64 MiB`, and `prepareLaneSnapshot` in [`bootstrap/lanes.ts`](../../../bootstrap/lanes.ts) calls `snapshotScope(projectCwd)` unscoped across the entire checkout. On repositories larger than 5,000 files or 64 MiB, every unscoped check becomes `scope_kind: "unknown"` (never passing) and **Risk lanes** permanently degrade to `closed` (when `lanes.closed` is non-empty) or `wide` (making `contained` unreachable).

Evaluate [`bootstrap/verification.ts`](../../../bootstrap/verification.ts), [`bootstrap/lanes.ts`](../../../bootstrap/lanes.ts), and [`bootstrap/evidence.ts`](../../../bootstrap/evidence.ts) to decide:

1. How should a Git-backed fast path represent and hash the full working tree (for example combining `git ls-files --stage` index OIDs/modes with `git status --porcelain=v1 -z -uall` and content SHA-256 hashing only for modified, staged-worktree-diverged, or untracked regular files, plus explicit symlink target maps) so snapshots scale to 100k+ file repositories while staying 100% deterministic and content-addressed rather than trusting `HEAD` alone?
2. How must edge cases fail closed: non-Git checkouts (retaining the bounded FS walk), linked git worktrees (`.git` file gitdir pointer, preserving forward compatibility with future worktree runs), submodules/nested `.git` directories, ignored build outputs vs. untracked files, oversized individual untracked blobs, and concurrent index locks (`.git/index.lock`) during active tool execution?
3. Does the `RepoSnapshot` / `LaneSnapshotRecord` JSON format stay backward-compatible at its existing version or require a versioned reader, and what latency/file-count target defines an acceptable snapshot?

## Resolution

- **Coverage:** Use one bounded filesystem inventory and hashing path for Git and non-Git projects, rooted at the actual project directory (including linked worktrees and project subdirectories). Keep declared scope filtering; when scope is omitted, cover the whole project outside the exclusions. Include ignored and untracked files. Keep the root `node_modules` and `.pi/agent-sessions` exclusions, and exclude `.git` administrative entries at the root and in nested checkouts. Capture the checked-out files in submodules and nested repositories, not their commit IDs.
- **Identity:** Compare project-relative path presence, file kind, executable state where supported, and the SHA-256 of actual regular-file bytes or the exact symlink target. Capture symlink targets in the same pass without following links out of the project. Consider both old and new targets in **Risk lane** classification for a retargeted link. Git may assist discovery, but a clean status, an index OID, or `HEAD` is not proof of checkout-byte identity. An index lock by itself does not invalidate an index-independent capture.
- **Incomplete evidence:** Unreadable in-scope paths, detectable concurrent mutation, or file, byte, or time budget exhaustion (including a single oversized untracked file) make the snapshot incomplete, not unchanged. This is a bounded observation of a live checkout, not an atomic view or writer attribution. Preserve the consumer outcomes: a passing check with incomplete evidence is `unverified`; unknown lane scope is `closed` when a closed lane is configured and `wide` otherwise.
- **Compatibility:** Write verification v3 and lane snapshot v2; no SQLite or run-manifest version bump. Keep older records readable as history, but don’t compare legacy and new snapshots to establish current verification or a `contained` lane. Rerun checks for fresh evidence. Let affected runs finish before upgrading where possible; if a run crosses the upgrade with a legacy lane baseline, report unknown change scope rather than taking a replacement baseline after work has started.
- **P0 acceptance:** This supersedes the index-only shortcut and the old `< 200 ms` assumption in the [roadmap](../../../docs/factory-alignment-roadmap.md). Require complete, repeatable capture on a 100,000-file fixture exceeding 64 MiB that includes ignored and untracked inputs. Measure end-to-end capture and comparison on documented hardware, report cold and warm results separately, and set the latency ceiling from the measured baseline before calling P0 done.
