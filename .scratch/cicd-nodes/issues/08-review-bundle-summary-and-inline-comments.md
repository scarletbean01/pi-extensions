# 08: `review_bundle`: one summary comment and filtered inline review comments

**What to build:** A `review_bundle` node publishes review evidence on a pull request without ever stacking duplicates. One summary comment is found by marker and updated in place; inline comments are pre-filtered against the PR's diff hunks so a bad line cannot abort the batch; unchanged comments are skipped on re-run; and automation can only comment, never approve or request changes. See Operations and Idempotency in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md).

**Blocked by:** 07

**Status:** ready-for-agent

- [ ] One summary comment per PR and node is found by a hidden marker and updated in place; a revision never adds a second summary.
- [ ] Inline comments are pre-filtered against the PR's current diff hunks; out-of-hunk findings are folded into the summary and the rest are posted (one bad line never aborts the batch; tested with a 422-on-bad-line fake).
- [ ] Each inline comment carries a marker with a digest of path, line and body; an identical comment is skipped on re-run.
- [ ] The node never deletes or edits comments it did not create.
- [ ] Reviews are submitted with the comment-only event type; the adapter has no approve or request-changes operation.
- [ ] The comment evidence content comes from upstream artifacts of the run (report, diff summary, command evidence), size-capped, and is not interpreted by the node.
- [ ] Before posting any comment the node runs a comment-trigger preflight: it refuses (error class `comment_trigger_risk`, zero revisions) when the default branch's workflow files declare `issue_comment` or review-comment triggers, and fails closed when the workflow set cannot be read ([ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md)); tested with the fake.
- [ ] The node requires an upstream approving Decision node (enforced by ticket 02 validation) and the write credential scope.
- [ ] Tests via the fake: first post, re-post with no change, re-post with one changed comment, out-of-hunk fold, foreign comment untouched.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
