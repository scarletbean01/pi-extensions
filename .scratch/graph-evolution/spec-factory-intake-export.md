# Factory intake and export: interactive, human-confirmed boundary commands over the Provider adapter

Status: ready-for-agent. Prepared 2026-12-13 from the resolved decision tickets of the [Graph evolution map](map.md): [Research GitHub CLI and API surfaces for CI/CD nodes and factory intake/export](issues/02-research-github-cicd-automation-surfaces.md#answer), [Define in-graph CI/CD node capabilities, idempotency, and decision-loop integration](issues/07-define-cicd-node-contract-and-decision-integration.md#answer), and [Define the provider-agnostic factory intake and export boundary](issues/08-define-factory-intake-and-export-boundary.md#answer), recorded in [ADR 0016](../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md) and [ADR 0017](../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Prerequisites:** the factory-alignment `P0` build and `P2` (its `v10` completion bump, `v14` store bump, and `/factory outcome`) must be merged first, because this spec's SQLite bump (`v15`) and the outcome linkage sit on top of them. It also depends on the [CI/CD nodes spec](spec-cicd-nodes.md) for the shared **Provider adapter**, the read and write token handling, the fake provider test support, and the `draft_pr` node whose recorded pull request export attaches to. It is independent of the Delegate nodes and hierarchy tracks.

## Problem Statement

Operators of a **Software factory** receive work from, and send evidence to, a code host, but the factory has no way to cross that boundary except by hand:

1. **Intake is copy and paste.** Turning a GitHub issue, a pull request, or a failed CI run into a **Factory input** means copying text into `/factory submit`, choosing a **Submission reference** by hand, and remembering whether this item was already taken in. An edited issue and an unchanged one look the same, so duplicates and stale briefs are easy.
2. **Provenance is lost.** Nothing in the queue says where a brief came from, whether it is the latest revision of its source, or whether an older version is still waiting.
3. **Export is manual.** After a run settles, the operator reassembles the report, diff, command evidence, **Risk lane** summary, and reviewer outputs by hand and pastes them onto the pull request, with no protection against posting twice or posting onto a repository where a comment can trigger a deployment.
4. **Telemetry cannot see the outcome.** The pull request a run produced is not linked to the run, so recording whether it merged or was reverted (`/factory outcome`) requires hunting for the link.
5. **The obvious automation is unsafe.** Admission is human-only by design, models have no mutating factory tool, and unattended comment-triggered automation is a stated guardrail. An external script or webhook would need a new mutation channel and would defeat those guarantees.

## Solution

From the operator's perspective, after this work:

- `/factory intake <factory-id> <provider-ref>` fetches an issue, a pull request, or a failed CI run, builds a normalized brief and a content-addressed reference, and opens the familiar plain-text editor prefilled with them. The human trims, edits, and submits; cancelling records nothing. Submission goes through the same atomic admission as `/factory submit`.
- Re-running intake on unchanged content returns the original receipt. An edited item produces a new reference and a new input; if an older input for the same item is still waiting, intake says so and offers `/factory discard` for it, never discarding on its own.
- `/factory export <factory-id> <reference>`, after the input has settled or been cleared, assembles the settled run's evidence, shows exactly what will be written and where, and on confirmation updates one marker-delimited evidence section in the pull request the run's `draft_pr` node recorded, plus one summary comment when the repository passes a comment-trigger check. A local `--out` mode writes the same bundle as a file with no network call.
- Each export is recorded in an append-only table, visible in `/factory receipt` and `/factory inspect`, and `/factory outcome` shows the exported pull request and, as a read-only hint, its current provider state. Outcomes stay a human statement; nothing is recorded automatically.
- Everything is explicit pull and human-confirmed: no polling, no webhooks, no external scripts, no model-facing tool, and no ability to merge, push, deploy, or trigger an autofix.

## User Stories

### Intake: fetching and normalizing

1. As a factory operator, I want to give `/factory intake` a GitHub issue, so that I do not copy its text by hand.
2. As a factory operator, I want to give it a pull request, so that review work can enter the queue with its commit pinned in the reference.
3. As a factory operator, I want to give it a failed CI run, so that a red build becomes a brief with the run and attempt identified.
4. As a factory operator, I want the brief to start with a provenance header (provider, repository, item kind and number, URL, content digest, fetch time), so that I always know where it came from.
5. As a factory operator, I want the item's title, body, and label names copied verbatim, so that acceptance criteria are preserved exactly as written.
6. As a security-conscious operator, I want the external body marked as untrusted text inside the brief, so that a hostile issue cannot pose as a trusted instruction.
7. As a factory operator, I want intake never to extract, rewrite, or summarize acceptance criteria, so that no model or heuristic changes what was asked.
8. As a factory operator, I want an item too large for the 16 KiB brief limit shown in the editor for me to trim, so that nothing is silently truncated.
9. As a factory operator, I want to edit the prefilled brief before confirming, so that I stay the author of what the factory is asked to do.
10. As a factory operator, I want cancelling the editor to record nothing, so that an aborted intake leaves no trace.
11. As a factory operator, I want intake to fail with a clear error when the item cannot be fetched, so that I never submit an empty or partial brief.
12. As a factory operator, I want mentions inside the fetched body to stay literal text, so that nothing in the item can change the graph, checkout, or permissions.

### Intake: references, duplicates, and stale revisions

13. As a factory operator, I want the reference derived from the item's identity and content, so that I never invent one by hand.
14. As a factory operator, I want an issue reference to include the repository id, the item id, and a digest of its title, body, and labels, so that an edit is visible in the reference.
15. As a factory operator, I want a pull request reference to include the head commit and a content digest, so that a new push produces a new input.
16. As a factory operator, I want a failed CI run reference to include the run id and run attempt, so that a re-run is a distinct input.
17. As a factory operator, I want re-running intake on unchanged content to return the original receipt without consuming queue capacity, so that retries are safe.
18. As a factory operator, I want an edited item to produce a new reference and a new queued input, so that the factory works from the latest text.
19. As a factory operator, I want intake to tell me when an older input for the same item is still waiting, so that I can avoid running a stale brief.
20. As a factory operator, I want intake to offer `/factory discard` for that older input and never discard it automatically, so that every removal is a human decision.
21. As a factory operator, I want an older input that is already running or settled left untouched, with the new input queued behind it, so that in-flight work is never disturbed.
22. As a factory operator, I want to find whether an item has already been taken in by its reference prefix in the queue and inspect views, so that I need no separate index.
23. As a maintainer, I want provenance kept only in the brief header and the reference prefix, so that the existing input record gains no column.

### Export: eligibility and contents

24. As a factory operator, I want export available only after an input has settled or been cleared, so that the evidence reflects a finished run.
25. As a factory operator, I want export refused while the run's remote **Settlement** is unsettled, so that I never publish evidence for work that may still act.
26. As a factory operator, I want a failed or blocked run to export its evidence clearly labelled with that outcome, so that failures are as visible as successes.
27. As a reviewer, I want the bundle to contain the dynamic read-only report, a diff summary, command evidence summaries, the **Risk lane** summary, and the structured outputs of the reviewer and acceptance auditor, so that a person can judge the change from the pull request.
28. As a reviewer, I want the bundle to reference the settlement receipt, so that I can verify the run is settled.
29. As a factory operator, I want each part of the bundle size-capped, so that a large run cannot overflow the pull request.
30. As a factory operator, I want to see the exact pull request body, comment text, and target before anything is sent, so that I confirm precisely what is published.

### Export: target, idempotency, and safety

31. As a factory operator, I want export to attach to the pull request already recorded by the run's `draft_pr` node, so that one node remains accountable for publication.
32. As a factory operator, I want export to refuse with a clear message when the run recorded no pull request, so that it never creates or pushes a branch.
33. As a factory operator, I want export to update one marker-delimited evidence section in the pull request body, so that re-exporting never duplicates or clobbers human edits outside it.
34. As a factory operator, I want export to find and update one summary comment by marker, so that a second export never adds a second comment.
35. As a factory operator, I want an unchanged bundle digest to make export a no-op, so that re-running is quiet.
36. As a factory operator, I want markers keyed by factory id and input reference, so that two inputs on one pull request never collide.
37. As a factory operator, I want export never to delete or edit content it did not create, so that human discussion is preserved.
38. As a security-conscious operator, I want comment posting refused when the repository's default-branch workflows declare issue-comment or review-comment triggers, so that a comment can never trigger an unattended deployment.
39. As a security-conscious operator, I want an unreadable workflow set to fail closed, so that uncertainty never permits posting.
40. As an operator, I want body-section updates, which post no comment, to remain possible on such repositories, so that evidence can still be attached safely.
41. As an operator, I want `--out <file>` or `--dry-run` to write the bundle as a file with no network call, so that I can review or post it by hand and so that providers without an adapter still work.
42. As a security-conscious operator, I want export never to merge, push, create branches, approve reviews, deploy, or trigger autofix, so that its authority stays minimal.

### Telemetry and outcomes

43. As an operator, I want every export recorded in an append-only table with input id, sequence, provider, remote references, bundle digest, who recorded it, and a record digest, so that exports are auditable.
44. As an operator, I want `/factory receipt` and `/factory inspect` to show export records, so that I can find the pull request for a settled input.
45. As an operator recording an outcome, I want `/factory outcome` to show the exported pull request and, when a read token is available, its provider state as a hint, so that I can record merged or reverted accurately.
46. As an operator, I want outcome records to remain human statements that nothing records automatically, so that telemetry never claims what no person confirmed.
47. As an operator, I want `/factory metrics` to be able to count exports without changing any existing metric, so that adoption is visible and history is stable.
48. As a maintainer, I want older stores to stay readable and migrate on the first explicit write, so that upgrading loses nothing.

### Access, credentials, and governance

49. As a security-conscious operator, I want both commands available only in an interactive managing session and blocked in worker sessions, so that no agent can admit or publish work.
50. As a security-conscious operator, I want no model-facing tool for intake or export and `factory_inspect` to stay read-only, so that models gain no mutation channel.
51. As a security-conscious operator, I want intake to use only the read-only token and export only the write token, so that scope matches the command.
52. As a security-conscious operator, I want these tokens never exposed to agents or **Delegate nodes**, and never written to transcripts, bundles, or records, so that credentials stay contained.
53. As an operator, I want explicit pull only, with no polling, webhook, or event ingestion in revision 1, so that nothing is admitted or published unattended.
54. As a maintainer, I want no new dispatcher tool and no new `factory_inspect` action, so that the eight-tool ceiling and schema size stay unchanged.

### Providers and testing

55. As a maintainer, I want the fetch, lookup, and body-update logic in the shared **Provider adapter** as boundary operations separate from the four node operations, so that nodes and commands share one provider contract.
56. As a future contributor, I want a second provider to be addable without changing the commands, so that the boundary is proven provider-agnostic.
57. As a developer, I want the commands tested against the scripted fake provider from the CI/CD track, so that CI needs no network or credentials.
58. As a developer with a test repository and token, I want an opt-in live smoke test that skips otherwise, so that real behavior is checked where possible.

## Implementation Decisions

**Boundary shape.** Two new interactive `/factory` subcommands, `intake` and `export`, in the existing factory command layer. Both require an interactive managing session with UI and are blocked in worker sessions, like `submit`. Neither is a **Node** and neither adds a model-facing tool; `factory_inspect` stays read-only. In-graph publication stays with the `draft_pr` and `review_bundle` nodes; export covers only what exists after settlement.

**Provider adapter boundary operations.** The shared **Provider adapter** from the CI/CD track gains boundary operations alongside its four node operations: fetch an issue, a pull request, or a CI run; look up a pull request recorded by a node; read a pull request's provider state; read the default branch's workflow files; update a marker-delimited section of a pull request body; and create or update a marker-identified comment. The CI/CD track's assertion that the adapter exposes no merge, force-push, deploy, approve, or autofix capability applies to every operation, boundary or node.

**Intake brief.** A fixed provenance header precedes the item text: provider, repository, item kind and number, URL, content digest, fetch time. Title, body, and label names follow verbatim, with the body marked as untrusted external text. Acceptance criteria are preserved by copying the body unmodified. Intake never exceeds the 16 KiB brief limit silently: an oversized item is shown in the prefilled editor for the human to trim. The editor is the existing plain-text editor used by `submit`, so exact text preservation rules and submission fencing are unchanged.

**Submission reference.** Content-addressed and within the 256-byte limit: an issue combines repository id, item id, and a digest of canonical title, body, and labels; a pull request combines repository id, number, head commit, and a content digest; a failed CI run combines repository id, run id, and run attempt. Identical content yields an identical reference and so the original receipt through existing retry precedence; a different brief under an existing reference is the existing conflict and cannot occur for different content.

**Superseding.** When a newly derived reference differs from an existing reference for the same item, intake reports any older input still in a waiting disposition and offers `/factory discard` for it, which keeps its own interactive confirmation. Older inputs that are running, settled, or cleared are untouched and the new input queues in FIFO order.

**Provenance.** Held only in the brief header and the reference prefix. The input record gains no column. Lookup of "has this item been taken in" uses the reference prefix in the queue and inspect views.

**Export eligibility and bundle.** Export requires the input to be settled or cleared and refuses while the remote **Settlement** axis is unsettled. A failed or blocked run exports labelled with its outcome. The size-capped bundle holds the dynamic read-only report, a diff summary, `command_evidence` summaries, the **Risk lane** summary, the reviewer and acceptance-auditor structured outputs, and the settlement receipt reference.

**Export target and writes.** Export attaches to the pull request recorded in the run's `draft_pr` node evidence. It never pushes and never creates a branch; with no recorded pull request it refuses. It updates one marker-delimited evidence section in the pull request body and one marker-identified summary comment, both keyed by factory id and input reference, never deleting foreign content. An unchanged bundle digest is a no-op. `--out <file>` and `--dry-run` write the bundle as JSON and make no network call; export always shows the exact content and target before confirming.

**Comment-trigger preflight.** Before posting any comment, export reads the default branch's workflow files and refuses to comment when any declares an issue-comment or review-comment trigger; an unreadable workflow set fails closed. Pull request body updates post no comment and are unaffected. The same check gates the CI/CD track's `review_bundle` node.

**Credentials.** Intake uses the read-only installation token and export the write token defined by the CI/CD track, scoped per command and never exposed to agents or **Delegate nodes**. Tokens are scrubbed from every record, bundle, and message.

**Persisted schema.** One SQLite bump, `v15`, adds an append-only `factory_input_exports` table: input id, monotonic sequence, provider, remote references (pull request number and URL, comment id), bundle digest, the human `recorded_by`, and a record digest. Existing `v14` stores stay readable without mutation on read-only paths (`inspect`, `list`, `receipt`, the web viewer) and migrate forward without data loss on the first explicit write; readers fail closed on a missing table or a newer version. No `WorkerCompletion` or manifest change, and no change to `factory_inputs`.

**Outcome and receipt surfaces.** `/factory receipt` and `/factory inspect` show export records. `/factory outcome` shows the exported pull request and, when a read token is available, its provider state as a read-only hint. Outcome records remain human-only statements. `/factory metrics` may count exports and changes no existing metric. The read-only viewer shows export records with no new controls.

**Budget.** No new dispatcher tool, no new `factory_inspect` action, and zero added dispatcher schema bytes.

## Testing Decisions

A good test exercises externally observable behavior (the receipts, queue and inspect output, the store rows, the fake provider's remote objects, and what the commands print and write) and never the adapter's internal parsing steps.

**Primary seam: the factory command layer.** Tests drive `/factory intake` and `/factory export` the way the existing factory operation tests drive `submit`, `discard`, and `outcome`, against the scripted fake provider and local bare remote from the CI/CD track. Scenarios: intake of an issue, a pull request, and a failed CI run; verbatim body and untrusted marker; oversized item shown for trimming; cancelled editor records nothing; unchanged re-intake returns the original receipt; edited item creates a new input; older waiting input surfaced with an explicit discard offer and never discarded automatically; older running input untouched; fetch failure; both commands refused in a worker session; export refused for an unsettled input, an unsettled remote axis, and a run with no recorded pull request; export of settled, failed, and blocked runs; body-section upsert and comment upsert with no duplicates on repeat; unchanged digest as no-op; foreign content untouched; comment refused on a repository with comment-triggered workflows and refused when workflows are unreadable, body update still allowed; `--out` and `--dry-run` making no network call; token scrubbing across records and bundles; and outcome display with the provider-state hint. Prior art: the existing factory submission, discard, and outcome tests and the fixture chain in the test support directory.

**Secondary seam: SQLite storage.** Tests assert that a `v14` store migrates to `v15` with data intact on the first explicit write, read-only paths read `v14` without mutating it, a missing export table or a newer version fails closed, rows are append-only with monotonic sequence and valid record digests, and the existing tool-budget test still enforces the eight-tool ceiling and schema size and hash.

**Secondary seam: read-only surfaces.** Tests assert that `receipt`, `inspect`, `outcome`, `metrics`, and the viewer show export records and add no mutating controls, and that existing outputs for stores with no exports are unchanged.

**Provider adapter boundary operations** are covered by pure fixture tests of recorded REST responses, including pagination, the reference-derivation inputs, and workflow-trigger detection. A **live smoke test** is opt-in, gated on a test repository and tokens being present, and skips otherwise; it checks one intake and one export end to end. Neither the default suite nor CI requires network or credentials. The extension's type-check suite from `P0` must pass.

## Out of Scope

- Polling, webhook, or event-driven intake, and any unattended admission or publication.
- External CLI scripts as the boundary (replaced by the interactive commands).
- Intake sources other than GitHub in revision 1 (Linear, Jira, and others come later as new adapters).
- Export that pushes, creates a branch or pull request, merges, approves a review, deploys, or triggers autofix; export attaches only to the pull request a `draft_pr` node recorded.
- Automatic outcome recording or any inference of `merged`, `reverted`, or an escaped defect.
- Boundary **Nodes** attached to a **Factory definition version**.
- Rewriting, summarizing, or extracting acceptance criteria from an intake item.
- Per-run git worktrees and operating-system sandboxing (`P4`).
- Curated **Factory blueprints** showcasing intake and export workflows.

## Further Notes

- **Untrusted external text:** an intake body is attacker-influenced. It is marked untrusted in the brief and shown to the human before submission, but once submitted it becomes a brief the factory's agents read, so the human edit step is the real control; the spec does not add automated sanitizing.
- **Operation-set assertion:** the CI/CD track's test that the adapter exposes only the four node operations should be read as covering node operations; boundary operations are a separate, read-or-marker-write set and the "no merge, push, deploy, approve, autofix" prohibition covers both.
- **Build order suggestion:** first a tracer slice that adds the store migration and the export record table and renders it in `receipt`; then the Provider adapter boundary operations and fixtures; then `/factory intake` for issues end to end, then pull request and failed-run items; then superseding and discard offers; then `/factory export` with `--out` and `--dry-run`; then the body-section and comment upserts with the comment-trigger preflight; then the outcome, metrics, and viewer surfaces; then the live smoke test; then the docs and README sweep.
- Vocabulary: **Factory intake**, **Factory export**, **Factory input**, **Submission reference**, **Input admission**, **Provider adapter**, **Settlement**, **Operator clearance**, **Outcome record**, **Risk lane**, and **Capacity hold** as defined in `GLOSSARY.md`.
