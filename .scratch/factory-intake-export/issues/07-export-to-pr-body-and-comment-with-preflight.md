# 07: Export to the pull request: body section, summary comment, and the comment-trigger preflight

**What to build:** On explicit confirmation, export attaches the bundle to the pull request the run recorded: one marker-delimited evidence section in the body and one marker-identified summary comment, both idempotent, and the comment is posted only when the repository's workflows cannot be triggered by a comment. Each successful export writes an append-only export record. See Export target and writes and Comment-trigger preflight in the [spec](../../graph-evolution/spec-factory-intake-export.md) and [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Blocked by:** 02, 06, and cicd-nodes [03: Credentials](../../cicd-nodes/issues/03-credentials-preflight-and-scoped-injection.md). If cicd-nodes [08: `review_bundle`](../../cicd-nodes/issues/08-review-bundle-summary-and-inline-comments.md) has landed the comment-trigger preflight, reuse it; otherwise land it here and have ticket 08 there reuse it.

**Status:** ready-for-agent

- [ ] Export uses the write token only, scoped to this command and never exposed to agents or delegates; it never pushes, creates a branch or pull request, merges, approves a review, deploys or triggers autofix.
- [ ] The pull request body gains or updates exactly one marker-delimited evidence section keyed by factory id and input reference; content outside the markers is never modified.
- [ ] One summary comment is found by marker and updated in place; a second export never adds a second comment; foreign comments are never edited or deleted.
- [ ] An unchanged bundle digest makes export a no-op (no write requests are sent).
- [ ] The comment-trigger preflight reads the default branch's workflow files and refuses to post any comment when one declares an `issue_comment` or review-comment trigger (error class `comment_trigger_risk`); an unreadable workflow set fails closed; the body-section update is still allowed in either case.
- [ ] Nothing is sent without explicit confirmation of the previewed content; declining records nothing.
- [ ] Each successful export appends one record (provider, pull request number and URL, comment id, bundle digest, `recorded_by`) with the next sequence number; a repeated export that changes nothing appends no record.
- [ ] Two inputs exported to the same pull request do not collide (markers are per input reference).
- [ ] Tests via the fake provider: first export, repeat (no-op), changed bundle (update), comment-triggered workflow (comment refused, body updated), unreadable workflows (comment refused), foreign content untouched, decline, token scrubbing.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-publication.md` is updated where this ticket changes it, and stale claims are removed.
