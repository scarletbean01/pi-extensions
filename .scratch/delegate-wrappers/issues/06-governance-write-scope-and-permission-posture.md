# 06: Governance: mechanical Write scope, permission posture and Risk lanes

**What to build:** Delegates are governed exactly like other nodes. Mechanical post-attempt **Write scope** observation is the only authority, harness sandbox flags are defense in depth, delegates default to a `scoped` posture, and `bypass` is an explicit, human-approved opt-in that is recorded and flagged. A `closed` **Risk lane** hit settles `blocked` because a delegate cannot request direction. See Permission posture, Environment and credentials, and Governance in the [spec](../../graph-evolution/spec-delegate-wrappers.md) and [ADR 0015](../../../docs/adr/0015-headless-harness-adapters-for-delegate-nodes.md).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Per-attempt snapshots and Write-scope observation run for delegates identically to other nodes; a violation is reported even if the harness's own sandbox flags allowed the write, and a flag mistake can never weaken enforcement.
- [ ] The runner passes the node's posture and Write scope to the adapter so it can map scoped to read-only (read-only scopes) or workspace-write/equivalent allowlist (otherwise), external tools and network off where supported; the stub adapter proves the wiring.
- [ ] `bypass` is frozen into the Factory definition version at publication, so the approver consents to it with the definition; changing posture produces a different definition version.
- [ ] `bypass` is recorded in `delegate_evidence` and carries an unbounded-external-effects flag available to reports and the viewer.
- [ ] `bypass` is refused at validation when any additional pass-through variable (push, pull-request, deploy credentials) is configured, and refused at launch if that changes after publication.
- [ ] A `closed` Risk lane hit on a delegate settles `blocked`; no direction request is attempted.
- [ ] Tests: Write-scope violation, scoped default, bypass recorded and definition-versioned, bypass-with-credentials refused, closed lane blocked.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-versions.md` is updated where this ticket changes it, and stale claims are removed.
