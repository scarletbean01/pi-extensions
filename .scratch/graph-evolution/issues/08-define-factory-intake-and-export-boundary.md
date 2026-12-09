# Define the provider-agnostic factory intake and export boundary

Type: grilling
Status: open
Assignee: unassigned
Blocked by: 02, 07

## Question

Using [Research GitHub CLI and API surfaces for CI/CD nodes and factory intake/export](02-research-github-cicd-automation-surfaces.md) and extending [Define in-graph CI/CD node capabilities, idempotency, and decision-loop integration](07-define-cicd-node-contract-and-decision-integration.md) to the **Software factory** perimeter, generalize `factory-intake` and `factory-export` from [docs/factory-alignment-roadmap.md](../../../docs/factory-alignment-roadmap.md#L231-L234) into a clean, provider-agnostic intake and export boundary (with GitHub as the first reference implementation):

1. **Boundary shape:** Should intake and export live as (a) thin external CLI adapters outside `bootstrap.ts`, (b) first-class `/factory` subcommands and persisted factory hooks, (c) dedicated boundary **Nodes** attached to a **Factory definition version**, or a clean split between external trigger ingestion and in-graph/post-settlement export?
2. **Trigger posture & safety guardrails:** Decide the operational posture (explicit pull/CLI intake, bounded polling, or webhook/event ingestion) while strictly upholding the no-unattended-`/autofix-pr`, no-auto-merge, and no-autonomous-deploy guardrails. Where does human confirmation sit for intake vs. export?
3. **Intake normalization & deduplication:** Define the canonical external-intake envelope (issue, PR, CI failure) → **Factory input** brief mapping, deterministic **Submission reference** derivation, stale-revision superseding/deduplication rules, and provenance retention on `factory_inputs`.
4. **Export contract & telemetry linkage:** Define how settled run evidence (dynamic read-only report, diff summary, `command_evidence`, **Risk lane** summary, `review-droid` / `acceptance-auditor` outputs) exports idempotently to draft PRs / review bundles / CI summaries, and how exported PR/issue references link back into `/factory outcome` post-settlement telemetry.
