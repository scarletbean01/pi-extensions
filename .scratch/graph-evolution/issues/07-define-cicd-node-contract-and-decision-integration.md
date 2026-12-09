# Define in-graph CI/CD node capabilities, idempotency, and decision-loop integration

Type: grilling
Status: open
Assignee: unassigned
Blocked by: 02, 03

## Question

Using [Research GitHub CLI and API surfaces for CI/CD nodes and factory intake/export](02-research-github-cicd-automation-surfaces.md) and [Define the shared Node runner abstraction, schema budget, and settlement seam](03-decide-node-runner-abstraction-and-budget-seam.md), define how in-graph CI/CD **Nodes** participate in Bootstrap **Run graphs** and **Software factories**:

1. **Provider-agnostic seam & node taxonomy:** Which concrete CI/CD operations belong as first-class in-graph **Nodes** (e.g., remote CI trigger + check wait, artifact build/package/publish, draft PR creation/update, review-bundle posting), how is the provider-agnostic interface separated from the GitHub (`gh` / Actions) adapter, and what distinguishes a CI/CD node from a generic **Command node**?
2. **Long-running remote waits, cancellation, and Settlement:** Remote CI workflows can run for tens of minutes and outlive local processes. How do polling cadence, rate-limit backoff, attempt deadlines, local **Cancellation intent** (attempting remote cancel vs. detaching), and **Settlement** behave when a remote run's terminal state cannot be confirmed?
3. **Idempotency across revisions & retries:** When a review or CI loop revises code and re-executes a CI/CD node (e.g. pushing a branch, triggering CI, updating a draft PR or review comments), what deterministic keys and state records prevent duplicate PRs, duplicate comments, or stale-SHA check evaluations?
4. **Decision-loop verdicts & Risk lanes:** How do remote CI conclusions map onto **Decision node** verdicts (extending [ADR 0007](../../../docs/adr/0007-command-decision-node-verdicts.md): green → `approve`, test/lint CI failure with logs → `reject` spending a revision, auth/network/rate-limit/infra error → `failure` spending zero revisions), and what **Risk lane** / human-approval gates bound external mutations (branch push, PR creation, comment posting, artifact publication)?
