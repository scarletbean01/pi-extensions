# 07: `draft_pr`: push committed `HEAD` and upsert one draft pull request

**What to build:** After an upstream approving decision, a `draft_pr` node publishes the committed work: a fast-forward push of `HEAD` to a deterministic branch on the frozen repository, and exactly one draft PR for that branch, updated in place on every revision. The pushed commit becomes the Pinned SHA downstream nodes judge. See Commits and push, Idempotency, and External mutation governance in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md).

**Blocked by:** 03, 04

**Status:** ready-for-agent

- [ ] The node never creates commits; a dirty working tree settles `failure` with error class `dirty_checkout` and spends no revision.
- [ ] The branch name is deterministic (`bootstrap/<run-or-submission-reference>`) and must match the frozen pattern.
- [ ] The push is an adapter-built `git push` of `HEAD` spawned by the shared runner: fast-forward only, no force, no tags, to the frozen repository URL and not whatever `origin` points at (tested with a decoy `origin`).
- [ ] The write credential is supplied through a one-shot header or askpass mechanism and never written to git config, evidence or transcripts.
- [ ] The draft PR is upserted by lookup of the open PR for the branch and base, then create, then re-query and update on a race (tested with a simulated 422); a hidden marker with run id and node id is in the body.
- [ ] A second run or revision updates the same PR; no duplicate is ever created.
- [ ] The pushed commit is recorded as the Pinned SHA and is readable by downstream cicd nodes through the upstream output.
- [ ] The node is refused for the base branch, any protected branch, and force-style operations (those operations do not exist in the adapter).
- [ ] `local_checkout_access` is read-only: Write-scope observation shows no working-tree change.
- [ ] Tests via the fake provider and a local bare remote: first create, second update, create race, dirty checkout, decoy origin, non-fast-forward refusal.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
