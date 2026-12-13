# CI/CD nodes: provider-agnostic in-graph CI and review-publication Node runner (GitHub first)

Status: ready-for-agent. Prepared 2026-12-13 from the resolved decision tickets of the [Graph evolution map](map.md): [Research GitHub CLI and API surfaces for CI/CD nodes and factory intake/export](issues/02-research-github-cicd-automation-surfaces.md#answer), [Define the shared Node runner abstraction, schema budget, and settlement seam](issues/03-decide-node-runner-abstraction-and-budget-seam.md#answer), and [Define in-graph CI/CD node capabilities, idempotency, and decision-loop integration](issues/07-define-cicd-node-contract-and-decision-integration.md#answer), recorded in [ADR 0010](../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md) and [ADR 0016](../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md).

**Prerequisite:** the factory-alignment `P0` build (module split, bounded snapshots, mechanical **Write scope**) must be merged first, and `P2` must have landed its `v10` completion bump and `v14` store bump. This spec's persisted extension (`v12`) sits on top of that numbering. It shares one foundation with the [Delegate nodes spec](spec-delegate-wrappers.md): the minimal generic Node runner host extraction, the generic **Execution handle**, and the `v12` envelope. Whichever track builds first lands that foundation; the other reuses it. It is independent of the hierarchy track and of factory intake and export (ADR 0017).

## Problem Statement

Operators who run Bootstrap **Run graphs** can verify local work with a **Command node**, but anything that needs a remote CI system or a code-hosting review surface happens by hand, outside the graph. That costs the operator in five ways:

1. **No first-class remote verification.** A graph cannot wait on a GitHub Actions run or on a commit's checks, so a CI result cannot feed a **Decision node** and a review loop cannot revise code when CI fails.
2. **Wrapping `gh` in a Command node fails.** `gh` overloads exit code `1` for failed checks and for auth, network, and API errors, so a broken token looks like a red build and burns a revision. Remote run ids, `ETag` polling, rate limits, and asynchronous cancellation do not fit `command_evidence`.
3. **No publication step.** Even when local work is approved, a person must push the branch, open a draft PR, and post the review evidence, and a re-run of the loop risks duplicate PRs and duplicate comments.
4. **No safe external-mutation story.** Any automation that pushes or comments needs a mechanical answer to "what is this allowed to touch", and today there is none: no merge guard, no branch policy, no credential isolation.
5. **No settlement for remote work.** A cancelled run can leave a remote workflow still running, and the factory could then start the next input against the same branch or checkout while remote work may still act.

## Solution

From the operator's perspective, after this work:

- A plan can contain a **CI/CD node**, `kind: "cicd"`, whose `operation` is one of four: `ci_run` (dispatch a workflow for a **Pinned SHA** and wait for its conclusion), `ci_checks` (wait on checks already present on a Pinned SHA), `draft_pr` (push the committed `HEAD` and upsert one draft pull request), and `review_bundle` (post or update one summary comment and the inline review comments). A small nested configuration holds `provider` and the few operation-local fields; richer configuration comes only from a **Factory blueprint** or plan file.
- `ci_run` and `ci_checks` can be **Decision nodes**: a green conclusion approves, a failing test or lint conclusion rejects with a bounded log excerpt and spends a revision, and any authentication, network, rate-limit, permission, or infrastructure problem is a `failure` that spends no revision.
- Everything a CI/CD node does remotely is idempotent: retrying one attempt after a crash reuses the same remote run, a revision dispatches a new run, a re-run updates the same draft PR and the same summary comment, and a node never evaluates checks for a commit other than its Pinned SHA.
- Remote waits are bounded and settle honestly: an attempt deadline, polling that honors rate limits, remote cancel only for runs the node started, and a **Capacity hold** that stays held while a remote run's terminal state is unconfirmed, until an **Operator clearance** explicitly detaches it.
- External mutations are gated mechanically. The provider, repository, base branch, branch pattern, and workflow allowlist are frozen into the **Factory definition version** a human approves; the adapter has no operation for merging, force-pushing, pushing to a protected branch, approving reviews, deploying, or triggering autofix; and publication nodes must sit downstream of an approving Decision node.
- Credentials are operator-supplied GitHub App installation tokens, in separate read-only and write variants, injected only into the nodes that declare the matching scope and never visible to Pi agents or **Delegate nodes**.
- Each attempt records a small, versioned `cicd_evidence` summary so a report can show what ran, which commit it judged, and which remote objects it created.

## User Stories

### Declaring and validating CI/CD nodes

1. As a plan author, I want to declare a CI/CD node with a provider and an operation, so that remote CI and review publication become first-class graph participants.
2. As a plan author, I want only a small nested configuration object in the dispatcher schema, so that the tool schema stays within its size budget.
3. As a plan author, I want richer settings (required check names, workflow allowlist, branch pattern) only through a **Factory blueprint** or plan file, so that an LLM cannot widen what a CI/CD node may touch.
4. As an operator, I want plan validation to reject a CI/CD node that declares `intervention`, so that I never wait on a human request a remote operation cannot make.
5. As an operator, I want plan validation to reject a **Decision node** on an operation that cannot produce a verdict (`draft_pr`, `review_bundle`), so that routing is never guessed.
6. As an operator, I want plan validation to reject `draft_pr` or `review_bundle` without an approving Decision node upstream, so that unreviewed work is never published.
7. As an operator, I want plan validation to reject an unknown operation or provider, with an error naming what is missing, so that I can fix the plan before launch.
8. As an operator, I want a **Steering note** aimed at a CI/CD node rejected at submission, so that no one believes a remote operation was steered.
9. As an operator, I want CI/CD nodes to be leaf-only in revision 1, so that composition rules stay simple until the hierarchy track ships.
10. As a maintainer, I want older plans and manifests to load unchanged, so that adding the kind breaks no existing run.

### Remote CI runs and checks

11. As an operator, I want a `ci_run` node to dispatch a workflow for an exact commit and wait for its conclusion, so that CI verifies the commit I mean.
12. As an operator, I want a `ci_checks` node to wait on the checks already running for a commit, so that I can verify without starting new work.
13. As an operator, I want every CI/CD node to pin an explicit commit recorded in its **Execution handle** and evidence, so that "latest" never changes what a verdict means.
14. As an operator, I want a node to settle `failure` (`stale_head`) when the branch head has moved since pinning, so that I never judge or publish the wrong commit.
15. As an operator, I want `ci_checks` to accept a list of required check names, with a default of every check on the commit and at least one existing, so that "no checks ran" is never a pass.
16. As an operator, I want a `neutral` or `skipped` required check to fail closed, so that a check that did not really run cannot approve.
17. As an operator, I want a run correlated reliably even when the provider returns no run id on dispatch, so that I never lose track of a remote run.

### Verdicts and error classification

18. As an operator, I want a successful conclusion to be an `approve` verdict, so that green CI approves a loop.
19. As an operator, I want a failing or timed-out conclusion to be a `reject` verdict with the failed job names and a bounded log excerpt, so that the revising node gets actionable feedback.
20. As a security-conscious operator, I want CI log excerpts marked as untrusted data when they reach a model, so that a hostile log cannot instruct the next attempt.
21. As an operator, I want `cancelled`, `startup_failure`, `action_required`, and stale conclusions to settle `failure` with no revision spent, so that infrastructure trouble never consumes a revision budget.
22. As an operator, I want authentication, permission, network, rate-limit, and server errors to settle `failure` with an error class and no revision spent, so that a broken token never looks like a red build.
23. As an operator, I want the outcome derived only from parsed status and conclusion payloads, never from a process exit code, so that protocol health is never mistaken for task success.
24. As an operator, I want a `closed` **Risk lane** on an approving CI decision to settle `blocked`, so that nothing proceeds without a human choice a CI node cannot request.

### Waiting, cancellation, and Settlement

25. As an operator, I want polling to use conditional requests and honor retry and rate-limit headers with exponential backoff, so that long waits do not exhaust the API quota.
26. As an operator, I want backoff time never to spend a revision, so that rate limiting cannot fail a loop.
27. As an operator, I want an attempt deadline (default thirty minutes, configurable per node) that settles `failure` and cancels any run the node started, so that a stuck remote run cannot block a graph.
28. As an operator, I want a dispatch intent and a correlation token persisted before the request is sent, so that a crash between sending and recording cannot lead to a second dispatch.
29. As an operator, I want recovery after a crash to find an unrecorded remote run by its token and reuse it, so that retries are safe.
30. As an operator, I want **Cancellation intent** to cancel only remote runs the node itself dispatched, so that a read-only or publication node never cancels work it did not create.
31. As an operator, I want cancellation to poll until the remote run reports completion within a bounded window, so that I know whether the remote side really stopped.
32. As a factory operator, I want an unconfirmed remote terminal state to keep the external **Settlement** axis and **Capacity hold** unsettled, so that the next input cannot collide with a still-running workflow.
33. As an operator, I want **Operator clearance** to be able to detach an uncertain remote run once local `resume_risk` is clear, recording `external_settlement: "detached"` and **Outstanding attention**, so that a hung remote job cannot block the factory forever.
34. As a maintainer, I want the **Execution handle** persisted before work starts, so that recovery and settlement work after a crash of Bootstrap itself.

### Idempotency across revisions and retries

35. As an operator, I want a retry of one attempt to reuse its remote run, and a new attempt in a revision loop to dispatch a new run, so that retries are safe and revisions test the new code.
36. As an operator, I want a deterministic branch name per run or submission, so that every revision pushes to the same place.
37. As an operator, I want pushes to be fast-forward only with no force and no tags, so that publication can never rewrite history.
38. As an operator, I want exactly one draft PR per branch, upserted by lookup, create, and re-query on a race, so that retries never open duplicates.
39. As an operator, I want one summary comment, found by a hidden marker and updated in place, so that revisions never stack duplicate comments.
40. As an operator, I want inline review comments pre-filtered against the PR's diff hunks, with out-of-hunk findings folded into the summary, so that one bad line never aborts the whole review.
41. As an operator, I want an unchanged inline comment skipped on re-run, so that re-publishing is quiet.
42. As an operator, I want a node never to delete comments it did not create, so that human discussion is never lost.
43. As an operator, I want review submissions to use the comment-only event type, so that automation never approves or requests changes on its own.

### Publication and commits

44. As an operator, I want `draft_pr` never to create commits, so that an upstream node with its own **Write scope** stays accountable for the diff.
45. As an operator, I want `draft_pr` to fail with `dirty_checkout` and spend no revision when the working tree is not clean, so that I never publish a half-committed state.
46. As an operator, I want the push to target the frozen repository URL rather than whatever `origin` points at, so that a tampered remote cannot redirect publication.
47. As an operator, I want the push credential supplied for one invocation and never written to git config or a transcript, so that tokens do not persist on disk.
48. As an operator, I want the pushed commit to become the Pinned SHA that downstream CI/CD nodes evaluate, so that publication and verification refer to the same commit.

### Governance and credentials

49. As an approver of a **Factory definition version**, I want the provider, repository, base branch, branch pattern, and workflow allowlist frozen into the definition I approve, so that a human consented to every external effect.
50. As an operator running a Direct run, I want the same fields pre-declared in the plan or blueprint and one operator confirmation at launch, so that mutations are never implicit.
51. As a reviewer, I want reports and the viewer to flag every node with external effects, so that the risk is visible after the fact.
52. As an operator, I want `ci_run` to dispatch only workflows on the frozen allowlist, so that a plan cannot trigger an arbitrary workflow such as a deploy.
53. As an operator, I want the adapter to have no operation for merging, force-pushing, pushing to the base or a protected branch, deleting branches, approving reviews, deploying, or triggering autofix, so that these cannot be requested at all.
54. As a security-conscious operator, I want read-only and write tokens kept in separate variables and each node given only the scope it declares, so that `ci_checks` never holds a write token.
55. As a security-conscious operator, I want Pi agents and **Delegate nodes** never to receive these variables, so that a model-driven process cannot publish.
56. As an operator, I want preflight to verify the token and its permissions before the first attempt, so that a missing permission is a clear configuration failure and not a mid-run surprise.
57. As an operator, I want tokens scrubbed from transcripts and evidence, so that reports never leak credentials.
58. As an operator, I want ambient `gh` credentials never to be an input, so that behavior does not depend on whoever is logged in on this machine.

### Evidence and observability

59. As a reviewer, I want each attempt to record a `cicd_evidence` summary (provider, operation, repository id, Pinned SHA, idempotency token, remote references, last observed status and conclusion, poll count, total backoff, error class, external-effects flag), so that a run is auditable.
60. As a reviewer, I want evidence fields the provider did not give recorded as unknown and never guessed, so that numbers and references are honest.
61. As a viewer user, I want a CI/CD node, its remote references, verdict, and external-effects flag shown in the existing read-only viewer, widget, status, and report as a normal node, so that no special-purpose screen is needed.
62. As a maintainer, I want the new persisted payload sub-versioned and feature-triggered, so that older runs stay readable and this track can ship before or after the others.

### Providers and testing

63. As a maintainer, I want the provider-specific logic in a pure adapter that never polls, spawns, or cancels by itself, so that lifecycle invariants live once in the shared runner.
64. As a maintainer, I want adapter capabilities declared statically, so that validation and recovery query capabilities and never switch on provider names.
65. As a future contributor, I want a second provider to be addable without changing the runner, so that the contract is proven provider-agnostic.
66. As an operator on a self-hosted GitHub server, I want dispatch to fall back to token correlation when the server returns no run id, so that the node works on older servers.
67. As a developer, I want adapter tests to run against a scripted fake of the provider's REST API and a local bare git remote, so that CI never needs network or credentials.
68. As a developer with a test repository and token, I want an opt-in live smoke test that skips otherwise, so that real behavior is checked where possible.

## Implementation Decisions

**Foundation.** This spec depends on the minimal generic Node runner host extraction, the generic **Execution handle**, and the feature-triggered `v12` envelope also required by the Delegate nodes spec. It does not merge the Pi worker's lifecycle loop into a shared engine. If the delegate track has not landed the foundation, the first CI/CD ticket does so, with the command node migrating onto the host with no behavior or format change.

**Node kind and capabilities.** The closed `NodeKind` set gains `"cicd"`. Capabilities per operation: `decision_verdicts` true for `ci_run` and `ci_checks` and false otherwise; `direction_requests` false; `steering_notes` false; `external_effects` true for `draft_pr` and `review_bundle` and for `ci_run` dispatch; `loop_revision_mode` `clean_slate`; `local_checkout_access` `none` for `ci_run`, `ci_checks`, and `review_bundle`, and read-only for `draft_pr`. Validation, steering, recovery, decisions, and reporting consult capabilities, not provider or operation names. Capability mismatches follow ADR 0010: `intervention` or `decision` on an operation lacking the capability is a plan validation error; a `closed` **Risk lane** hit settles `blocked`; a **Steering note** is rejected at submission.

**Launch mode.** CI/CD nodes use `headless_process`; no Host pane is opened. Liveness is decided from durable records, never from Host state. The runner process is the long-lived poller; it holds no model session.

**Operations.** `ci_run` dispatches a workflow from the frozen allowlist for the Pinned SHA and waits for a terminal conclusion. `ci_checks` is read-only and waits on check runs for the Pinned SHA. `draft_pr` pushes the checkout's committed `HEAD` to a deterministic branch and upserts one draft PR. `review_bundle` upserts one summary comment and posts pre-filtered inline comments with comment-only submissions. Artifact build stays a **Command node**; artifact publication and deploy are not nodes in revision 1 and can occur only inside a workflow that `ci_run` dispatches from the frozen allowlist.

**Provider adapter contract.** A **Provider adapter** is a pure module: static capabilities; a preflight that checks reachability, token validity, and required permissions; request construction; response parsing; and final classification producing outcome, error class, remote references, and any suggested wait. It never polls, spawns, signals, or cancels. The shared runner owns the polling loop, cadence, deadline, **Execution handle**, signals, and **Settlement**. The GitHub adapter talks to the REST API directly: `gh` is not the transport, so its overloaded exit code is never read, and `return_run_details` is used on dispatch with the unique-input correlation fallback (`run-name`, head commit, creation time) where the server answers `204`. The API base URL is configurable for tests and self-hosted servers.

**Configuration surface.** `kind: "cicd"` plus one small nested object with `provider` and `operation` and the few operation-local fields the dispatcher may set. The dispatcher never sets raw arguments, workflow names outside the frozen allowlist, branch names outside the frozen pattern, or credentials. Required check names, the workflow allowlist, and the branch pattern come only from a blueprint or plan file. The dispatcher tool count stays at eight; the serialized schema budget is checked by the existing test, and any increase above the current ceiling requires a deliberate, ADR-backed change to the pinned hash.

**Pinned SHA and staleness.** Each node pins its commit explicitly, from an upstream `draft_pr` output or the local `HEAD` at attempt start, records it in the **Execution handle** and evidence, and evaluates only check runs whose head commit equals it. A moved branch or PR head settles `failure` with error class `stale_head` and no revision spent.

**Remote waits and Settlement.** Dispatch intent and a correlation token are persisted before the request; the remote run reference is added to the **Execution handle** when known; recovery finds an unrecorded run by token and never dispatches twice. Polling uses conditional requests, a ten-second floor, and backoff honoring retry and rate-limit headers; backoff never spends a revision. The attempt deadline defaults to thirty minutes, settles `failure`, and cancels runs the node itself dispatched. **Cancellation intent** cancels only owned runs and then polls to completion within a bounded window (about two minutes). An unconfirmed terminal state keeps the external **Settlement** axis and **Capacity hold** unsettled; **Operator clearance** may detach it once local `resume_risk` is clear, recording `external_settlement: "detached"` and **Outstanding attention**. The generic **Execution handle** carries the remote run reference and is read by recovery and by the settlement module's external axis.

**Idempotency.** The `ci_run` token is a digest of run id, node id, attempt number, and Pinned SHA: a crash retry of one attempt reuses the remote run, a new attempt dispatches a new one. The deterministic branch is `bootstrap/<run-or-submission-reference>`; the push is fast-forward only with no force and no tags. The draft PR is upserted by lookup of the open PR for the branch and base, then create, then re-query and update on a race, with a hidden marker in the body. The summary comment is found by hidden marker and updated in place; inline comments are pre-filtered against the PR's diff hunks, skipped when an identical marker exists, and out-of-hunk findings are folded into the summary. A node never deletes comments it did not create.

**Verdict mapping.** Extending ADR 0007, outcomes derive from parsed status and conclusion payloads only. `success` → `approve`. `failure` and `timed_out` → `reject` with failed job names and a size-capped log tail marked untrusted, spending a revision. `cancelled`, `startup_failure`, `action_required`, stale, and `neutral` or `skipped` on a required check → `failure` with no verdict. No required checks within a grace window → `failure` (`no_checks`). Authentication, permission, not-found-masking, rate-limit, server, GraphQL-error, and network problems → `failure` with an error class and zero revisions. A `closed` **Risk lane** on an approving CI decision settles `blocked`.

**External mutation governance.** Consent is frozen in the **Factory definition version** (provider, repository, base branch, branch pattern, workflow allowlist), so a human approves it with the definition and reports and the viewer flag external effects. A Direct run may use mutating operations only when the plan or blueprint pre-declares the same fields and the operator confirms once at launch. The adapter has no operation for merging, force-pushing, pushing to the base or a protected branch, deleting branches, approving reviews, deploying, or triggering autofix. Validation requires an approving **Decision node** upstream of `draft_pr` and `review_bundle`. `review_bundle` also runs a comment-trigger preflight (see [ADR 0017](../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md)): it refuses to post any comment unless the default branch's workflow files declare no `issue_comment` or review-comment triggers, and an unreadable workflow set fails closed.

**Commits and push.** `draft_pr` never commits and requires a clean working tree (`dirty_checkout` otherwise, zero revisions). The push is an adapter-built `git push` of `HEAD` to the deterministic branch on the frozen repository URL, spawned by the shared runner, with the credential supplied through a one-shot header or askpass mechanism and never written to git config, evidence, or a transcript. An upstream **Command node** or agent does any committing under its own **Write scope**.

**Credentials.** Revision 1 does not mint tokens. The operator supplies a GitHub App installation token through named environment variables: one read-only variant (checks, actions, and statuses read) and one write variant (adding contents, pull requests, issues, and actions write). Each node declares the scope it needs and the runner injects only that variant. Pi agents and **Delegate nodes** never receive these variables, consistent with the Delegate rule that a node carrying push or PR credentials cannot run in `bypass`. Preflight verifies the token and permissions, failing as a configuration `failure` with zero revisions. Tokens are scrubbed from transcripts and evidence. Ambient `gh` authentication is never an input.

**Evidence and persisted schema.** A feature-triggered `v12` manifest and completion envelope lists active runner kinds and extension sub-versions and carries a `cicd_evidence` payload at sub-version 1: provider, operation, repository id, Pinned SHA, idempotency token, remote references (run id, PR number, comment ids), last observed status and conclusion, poll count and total backoff time, error class, and the external-effects flag, with unknown fields null. Readers fail closed on unknown extension sub-versions. Runs at older versions stay unchanged and passively readable. The factory store takes no bump in this spec.

**Reporting and surfaces.** Reports, the status tool, the widget, and the read-only viewer treat a CI/CD node as a normal node and add: provider and operation, Pinned SHA, remote references, verdict, error class, and the external-effects flag. They add no new controls.

## Testing Decisions

A good test exercises externally observable behavior (the attempt directory, `WorkerCompletion`, **Execution handle**, the remote objects held by the fake provider, exit behavior, and report output) and never the adapter's internal parsing steps, so that adapters can be refactored freely.

**Primary seam: the Node runner CLI host.** Tests give the runner a worker configuration, a scripted fake of the provider's REST API served on a local port (honoring configurable base URL), and a local bare git repository as the push remote. The fake models dispatch with and without a run id, run and check-run state progression, `ETag` and not-modified responses, rate-limit and retry headers, asynchronous cancellation, pull request lookup and create with a simulated race, comment create and update, and the diff-hunk file listing. Scenarios: green and red `ci_checks`; `ci_run` with `return_run_details` and with the `204` correlation fallback; a crash between dispatch and recording (token recovery, no second dispatch); a retry of one attempt versus a new attempt after a revision; stale head; no checks; `neutral`, `skipped`, `cancelled`, and `timed_out` conclusions; auth, permission, rate-limit, and server errors (zero revisions); deadline and remote cancel of an owned run; cancel of a node that owns no run; unconfirmed terminal state keeping the external axis unsettled; `draft_pr` first create, second update, a race on create, dirty checkout, fast-forward-only push, push to the frozen URL and not `origin`; `review_bundle` first post, re-post (no duplicates), out-of-hunk fold, comment-only event; token scrubbing in transcripts and evidence; preflight permission failure; and **Write scope** and **Risk lane** behavior. Prior art: the existing command-node, cancellation, and settlement tests, and the scripted fake harness planned for the Delegate nodes spec.

**Secondary seam: plan and manifest validation.** Tests assert that valid CI/CD plans load and that `intervention`, `decision` on `draft_pr` or `review_bundle`, publication without an upstream approving decision, unknown provider or operation, `ci_run` of a workflow outside the allowlist, a branch outside the frozen pattern, and non-leaf use are rejected with named reasons. Older manifest versions load unchanged, unknown `v12` extension sub-versions fail closed, and the existing tool-budget test enforces the eight-tool ceiling and the schema size and hash.

**Secondary seam: factory settlement.** Tests assert that a CI/CD node's **Execution handle** drives the external axis: an unconfirmed remote run keeps the **Capacity hold** held, **Operator clearance** can detach it only once local `resume_risk` is clear, and a confirmed terminal state settles. Prior art: the existing settlement tests.

**Provider adapter parsing** is covered by pure fixture tests of recorded REST responses, including conclusion classification, the correlation fallback, pagination, and null handling. A **live smoke test** is opt-in, gated on a test repository and token being present, and skips otherwise; it checks one minimal check wait and one draft PR upsert end to end. Neither the default suite nor CI requires network or credentials. The extension's type-check suite from `P0` must pass.

## Out of Scope

- Factory-boundary intake of issues, PRs, and CI failures and factory-boundary export of settled evidence (decided in [ADR 0017](../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md); this spec covers in-graph nodes only and leaves any SQLite state to that spec).
- Merging, force-pushing, pushing to the base or a protected branch, deleting branches, approving reviews, unattended deploys, autonomous remediation, and unattended PR-comment autofix triggers.
- Artifact publication or deploy as first-class nodes (possible only inside an allowlisted workflow dispatched by `ci_run`).
- Token minting from an App private key, webhooks or event ingestion, and any provider other than GitHub (the contract is kept general enough to add one).
- CI/CD nodes as hierarchical **Parent nodes** and cross-track composition rules with hierarchy (leaf-only in revision 1), including remote waits against parent deadlines.
- Per-run git worktrees and operating-system sandboxing (`P4`); the runner only avoids single-checkout assumptions that would block them.
- A new dispatcher tool, an MCP bridge, or a custom CLI shim.
- Curated **Factory blueprints** showcasing CI/CD workflows (a follow-up once the contract stabilizes).

## Further Notes

- **Known limit:** the write token is a real publishing credential; its scope is whatever the operator installed the App for. Mechanical guards (frozen allowlists, absent operations, no force push) bound what Bootstrap asks for, not what a leaked token could do elsewhere. Without an operating-system sandbox, nothing prevents other local processes running as the operator from reading the environment of the runner.
- **Untrusted log text:** CI logs are attacker-influenced. They reach a model only as marked-untrusted feedback, capped in size.
- **GitHub specifics** (verified in the research ticket): fine-grained personal tokens cannot read checks, which is why an App installation token is standard; cancel returns `202` and settles asynchronously; pull request listing must use the `owner:branch` head form through the REST API; secondary rate limits constrain concurrent writes, so mutations are spaced at least one second apart.
- **Build order suggestion:** first a tracer slice that lands the generic runner foundation (if the delegate track has not) and runs a stub provider adapter end to end against the fake provider through the primary seam; then the `cicd` kind with validation and the `v12` envelope; then `ci_checks` with verdict mapping and error classification; then `ci_run` with dispatch correlation and recovery; then cancellation and external **Settlement** wiring; then `draft_pr` and its push; then `review_bundle`; then credentials and the governance gates; then reporting and viewer surfaces; then the docs and README sweep.
- Vocabulary: **CI/CD node**, **Provider adapter**, **Pinned SHA**, **Node runner**, **Execution handle**, **Settlement**, **Capacity hold**, **Operator clearance**, **Cancellation intent**, **Outstanding attention**, **Write scope**, **Risk lane**, **Decision node**, and **Factory knowledge** as defined in `GLOSSARY.md`.
