# Specify scalable working-tree snapshotting across Git and non-Git checkouts

Type: grilling
Status: open
Blocked by: none

## Question

[`bootstrap/verification.ts`](../../../bootstrap/verification.ts) caps filesystem working-tree walks at `MAX_SNAPSHOT_FILES = 5000` and `MAX_SNAPSHOT_BYTES = 64 MiB`, and `prepareLaneSnapshot` in [`bootstrap/lanes.ts`](../../../bootstrap/lanes.ts) calls `snapshotScope(projectCwd)` unscoped across the entire checkout. On repositories larger than 5,000 files or 64 MiB, every unscoped check becomes `scope_kind: "unknown"` (never passing) and **Risk lanes** permanently degrade to `closed` (when `lanes.closed` is non-empty) or `wide` (making `contained` unreachable).

Evaluate [`bootstrap/verification.ts`](../../../bootstrap/verification.ts), [`bootstrap/lanes.ts`](../../../bootstrap/lanes.ts), and [`bootstrap/evidence.ts`](../../../bootstrap/evidence.ts) to decide:

1. How should a Git-backed fast path represent and hash the full working tree (for example combining `git ls-files --stage` index OIDs/modes with `git status --porcelain=v1 -z -uall` and content SHA-256 hashing only for modified, staged-worktree-diverged, or untracked regular files, plus explicit symlink target maps) so snapshots scale to 100k+ file repositories while staying 100% deterministic and content-addressed rather than trusting `HEAD` alone?
2. How must edge cases fail closed: non-Git checkouts (retaining the bounded FS walk), linked git worktrees (`.git` file gitdir pointer, preserving forward compatibility with future worktree runs), submodules/nested `.git` directories, ignored build outputs vs. untracked files, oversized individual untracked blobs, and concurrent index locks (`.git/index.lock`) during active tool execution?
3. Does the `RepoSnapshot` / `LaneSnapshotRecord` JSON format stay backward-compatible at its existing version or require a versioned reader, and what latency/file-count target defines an acceptable snapshot?
