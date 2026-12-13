# 02: Provider adapter read boundary operations

**What to build:** The shared **Provider adapter** can answer the questions the factory boundary asks about the code host, read-only: fetch an issue, a pull request, or a failed CI run; read a pull request's provider state; look up the pull request a node recorded; and read the default branch's workflow files. These are boundary operations, separate from the four node operations, and they obey the same absent-operations rule. See Provider adapter boundary operations in the [spec](../../graph-evolution/spec-factory-intake-export.md), [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md) and [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Blocked by:** cicd-nodes [03: Credentials, preflight and per-node scope injection](../../cicd-nodes/issues/03-credentials-preflight-and-scoped-injection.md) and [04: `ci_checks` and the GitHub adapter](../../cicd-nodes/issues/04-ci-checks-pinned-sha-verdicts-and-error-classification.md) (the adapter, the read token and the fake provider).

**Status:** ready-for-agent

- [ ] Read operations return canonical, bounded records: issue (id, number, title, body, label names), pull request (id, number, head commit, title, body), failed run (run id, attempt, conclusion, failed job names), plus pull request provider state and the default branch's workflow file contents.
- [ ] They use the read-only token only and parse payloads, never an exit code; pagination, ETag handling and rate-limit backoff follow the CI/CD track's polling rules.
- [ ] Authentication, permission, not-found, rate-limit and network errors classify with an error class and are surfaced distinctly (a not-found is not a permission problem).
- [ ] Workflow-trigger detection reports whether any default-branch workflow declares an `issue_comment` or review-comment trigger and reports "unreadable" distinctly, so callers can fail closed.
- [ ] The adapter still exposes no operation that merges, pushes, approves a review, deploys or triggers autofix; the operation-set assertion in the CI/CD track still passes with these additions.
- [ ] Pure fixture tests of recorded REST responses cover each operation, pagination and null handling; the scripted fake provider gains the matching endpoints.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
