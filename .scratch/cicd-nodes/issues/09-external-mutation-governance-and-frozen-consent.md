# 09: External-mutation governance: frozen consent and Direct-run confirmation

**What to build:** A human consents to every external effect, once, in the right place. For a **Software factory** the provider, repository, base branch, branch pattern and workflow allowlist are frozen into the **Factory definition version** the human approves; for a Direct run the same fields must be pre-declared and the operator confirms once at launch. Anything that mutates the outside world is flagged wherever the run is reported. See External mutation governance in the [spec](../../graph-evolution/spec-cicd-nodes.md), [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md), [docs/factory-publication.md](../../../docs/factory-publication.md) and [docs/factory-versions.md](../../../docs/factory-versions.md).

**Blocked by:** 05, 07

**Status:** ready-for-agent

- [ ] The Factory definition version freezes provider, repository, base branch, branch pattern and workflow allowlist for cicd nodes; changing any of them yields a different definition version that needs fresh approval.
- [ ] Publishing a definition with a mutating cicd node shows the operator the frozen external effects at approval time.
- [ ] A Direct run with a mutating node is refused unless the plan or blueprint pre-declares the same fields; the operator confirms once at launch, and an unattended or automatic launch without that confirmation is refused.
- [ ] The runtime enforces the frozen values: a workflow outside the allowlist, a branch outside the pattern, or a repository other than the frozen one is refused even if the plan drifts.
- [ ] Every node with `external_effects` is flagged in the definition, the report and the viewer data.
- [ ] The adapter exposes no operation for merging, force-pushing, pushing to the base or a protected branch, deleting branches, approving reviews, deploying, or triggering autofix; a test enumerates the adapter's node operations and asserts the set is exactly the four, and asserts that no operation, node or boundary (see the [intake and export spec](../../graph-evolution/spec-factory-intake-export.md)), can merge, push to a protected branch, approve a review, deploy, or trigger autofix.
- [ ] The comment-trigger preflight from ticket 08 is part of the frozen external-effects review: reports and the viewer flag a refusal as `comment_trigger_risk`.
- [ ] Tests: definition versioning on change, Direct-run confirmation and refusal, runtime enforcement under drift, the operation-set assertion.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md`, `docs/factory-publication.md` and `docs/factory-versions.md` is updated where this ticket changes it, and stale claims are removed.
