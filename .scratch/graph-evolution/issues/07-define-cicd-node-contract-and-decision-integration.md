# Define in-graph CI/CD node capabilities, idempotency, and decision-loop integration

Type: grilling
Status: resolved
Assignee: scarlet_bean
Blocked by: 02, 03

## Question

Using [Research GitHub CLI and API surfaces for CI/CD nodes and factory intake/export](02-research-github-cicd-automation-surfaces.md) and [Define the shared Node runner abstraction, schema budget, and settlement seam](03-decide-node-runner-abstraction-and-budget-seam.md), define how in-graph CI/CD **Nodes** participate in Bootstrap **Run graphs** and **Software factories**:

1. **Provider-agnostic seam & node taxonomy:** Which concrete CI/CD operations belong as first-class in-graph **Nodes** (e.g., remote CI trigger + check wait, artifact build/package/publish, draft PR creation/update, review-bundle posting), how is the provider-agnostic interface separated from the GitHub (`gh` / Actions) adapter, and what distinguishes a CI/CD node from a generic **Command node**?
2. **Long-running remote waits, cancellation, and Settlement:** Remote CI workflows can run for tens of minutes and outlive local processes. How do polling cadence, rate-limit backoff, attempt deadlines, local **Cancellation intent** (attempting remote cancel vs. detaching), and **Settlement** behave when a remote run's terminal state cannot be confirmed?
3. **Idempotency across revisions & retries:** When a review or CI loop revises code and re-executes a CI/CD node (e.g. pushing a branch, triggering CI, updating a draft PR or review comments), what deterministic keys and state records prevent duplicate PRs, duplicate comments, or stale-SHA check evaluations?
4. **Decision-loop verdicts & Risk lanes:** How do remote CI conclusions map onto **Decision node** verdicts (extending [ADR 0007](../../../docs/adr/0007-command-decision-node-verdicts.md): green → `approve`, test/lint CI failure with logs → `reject` spending a revision, auth/network/rate-limit/infra error → `failure` spending zero revisions), and what **Risk lane** / human-approval gates bound external mutations (branch push, PR creation, comment posting, artifact publication)?

## Answer

Recorded in [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md) and hardened in [`GLOSSARY.md`](../../../GLOSSARY.md) (**Provider adapter**, **Pinned SHA**):

1. **Taxonomy and seam:** one `kind: "cicd"` with a closed `operation` enum: `ci_run`, `ci_checks` (both can be Decision nodes), `draft_pr`, and `review_bundle`. Artifact build stays a Command node; publish and deploy are not nodes in revision 1. A pure **Provider adapter** (GitHub first, REST rather than `gh` as the transport, App-token auth through the environment allowlist) holds the provider logic while the shared runner owns polling, deadlines, **Execution handle**, and **Settlement**. No `argv`; richer fields come from blueprints or `plan_file`.
2. **Remote waits, cancellation, Settlement:** dispatch intent and a correlation token are persisted before the request, so recovery reuses an unrecorded run. The runner owns `ETag` polling and backoff (zero revisions), a 30-minute default deadline, and cancels only runs the node dispatched. Unconfirmed terminal state keeps the external Settlement axis and **Capacity hold** unsettled until **Operator clearance** detaches it.
3. **Idempotency:** per-attempt `ci_run` token, an explicit **Pinned SHA** with `stale_head` as a zero-revision failure, a deterministic `bootstrap/<ref>` branch with fast-forward-only push, marker-based upserts for the draft PR and the summary comment, and diff-hunk pre-filtering of inline comments. Evidence lands in a `v12` `cicd_evidence` sub-payload with no SQLite bump.
4. **Verdicts and gates:** `success` → `approve`; `failure`/`timed_out` → `reject` with capped, untrusted-marked log feedback; non-run conclusions, missing checks, and auth/network/rate-limit/5xx errors → `failure` with zero revisions; a `closed` Risk lane settles `blocked`. External-mutation consent is frozen in the Factory definition version, the adapter has no merge, force-push, protected-branch, approve-review, or deploy operations, and `draft_pr`/`review_bundle` require an approving Decision node upstream. `draft_pr` never commits and requires a clean tree. Credentials are operator-supplied read and write installation tokens injected per node scope and never exposed to agents or delegates.
