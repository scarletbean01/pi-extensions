# 10: Per-attempt Write scope observation (warning-only)

**What to build:** Each **Attempt** of an **Agent** or **Command node** is observed before and after via shared snapshot code, compared against its **Write scope**, and any definite violation is reported as evidence in warning-only mode without changing attempt outcomes. See the Write scope decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 08.

**Status:** ready-for-agent

- [ ] Capture happens at per-attempt before/after points in both the agent worker and the command runner; a run-wide baseline is not a substitute.
- [ ] Observed project-relative net changes are compared with `write_paths`: renames affect source and destination; a symlink path's permission never authorizes its target; omitted or empty `write_paths` permits no observed change (including Command nodes); `read_paths`, `required_artifact_paths` and output contracts never grant writes; create-then-delete or edit-then-revert with identical endpoints is not a violation.
- [ ] Mode resolves explicit value, then project default, then global default, then built-in (warning-only); a Direct run's mode is resolved at launch and bound to the run, not reread on revisions or recovery.
- [ ] Warning-only reports a definite violation only with attributable evidence, otherwise reports unknown scope; it does not change attempt outcomes and does not demand exclusivity by itself.
- [ ] Tests cover a legitimate in-scope change, an out-of-scope change, omitted scopes on Agents and Command nodes, a required artifact outside scope, a rename across the boundary, and incomplete evidence.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
