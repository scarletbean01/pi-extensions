# 08: Bounded byte-exact snapshot capture, consumed by verification v3

**What to build:** A verification check on a Git, non-Git, linked-worktree or project-subdirectory checkout passes or reports `unverified` based on a bounded, byte-exact filesystem snapshot, never on Git state alone. See the Snapshots decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] One shared snapshot module serves Git and non-Git projects, rooted at the actual project directory, including linked worktrees and subdirectories; Git may assist discovery but is never proof of identity.
- [ ] Identity covers relative path presence, kind, executable state where supported, and SHA-256 of regular-file bytes or the exact symlink target, captured without following links out of the project.
- [ ] Ignored and untracked files are included; root `node_modules`, root `.pi/agent-sessions`, and `.git` administrative entries (root and nested) are excluded; submodule and nested-repo checked-out files are captured, not commit IDs. Declared scope still filters; omitted scope covers the whole project outside exclusions.
- [ ] Unreadable paths, detected concurrent mutation, and file/byte/time budget exhaustion (including one oversized untracked file) yield an incomplete snapshot, never `unchanged`; a passing check with incomplete evidence is `unverified`. A Git index lock alone does not invalidate a capture.
- [ ] Verification records are written at v3 with no SQLite or manifest bump; older records stay readable as history and are never compared with new snapshots for current verification, so checks must rerun.
- [ ] Tests on real temporary checkouts cover content/mode/symlink identity, exclusions, ignored/untracked inclusion, nested repos, scope filtering, every incompleteness case, and legacy-record handling.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
