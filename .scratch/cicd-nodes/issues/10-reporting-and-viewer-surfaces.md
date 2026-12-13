# 10: Reporting and viewer surfaces for CI/CD nodes

**What to build:** Reports, the status tool, the widget and the read-only viewer treat a CI/CD node as a normal node and show what is specific to it: provider and operation, Pinned SHA, remote references (run, PR, comments), verdict, error class, and the external-effects flag. No new controls are added. See Reporting and surfaces in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [docs/factory-web-viewer.md](../../../docs/factory-web-viewer.md).

**Blocked by:** 04, 09

**Status:** ready-for-agent

- [ ] The report entry for a cicd node shows provider, operation, Pinned SHA, remote references as links where available, verdict, error class, polling summary and the external-effects flag; unknown fields render as unavailable.
- [ ] A node with external effects is flagged in reports and in the viewer.
- [ ] The widget and status tool show a cicd node as a normal node, including a waiting remote run with its last observed status.
- [ ] The viewer adds no mutating controls; the existing read-only guard and web-viewer tests still pass.
- [ ] Runs without cicd nodes render exactly as before; older manifests load unchanged.
- [ ] Tests: report output for a green, red, failed-infrastructure and publication node; viewer inspect output for a cicd node.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-web-viewer.md` is updated where this ticket changes it, and stale claims are removed.
