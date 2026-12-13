# Define the provider-agnostic factory intake and export boundary

Type: grilling
Status: resolved
Assignee: scarlet_bean
Blocked by: 02, 07

## Question

Using [Research GitHub CLI and API surfaces for CI/CD nodes and factory intake/export](02-research-github-cicd-automation-surfaces.md) and extending [Define in-graph CI/CD node capabilities, idempotency, and decision-loop integration](07-define-cicd-node-contract-and-decision-integration.md) to the **Software factory** perimeter, generalize `factory-intake` and `factory-export` from [docs/factory-alignment-roadmap.md](../../../docs/factory-alignment-roadmap.md#L231-L234) into a clean, provider-agnostic intake and export boundary (with GitHub as the first reference implementation):

1. **Boundary shape:** Should intake and export live as (a) thin external CLI adapters outside `bootstrap.ts`, (b) first-class `/factory` subcommands and persisted factory hooks, (c) dedicated boundary **Nodes** attached to a **Factory definition version**, or a clean split between external trigger ingestion and in-graph/post-settlement export?
2. **Trigger posture & safety guardrails:** Decide the operational posture (explicit pull/CLI intake, bounded polling, or webhook/event ingestion) while strictly upholding the no-unattended-`/autofix-pr`, no-auto-merge, and no-autonomous-deploy guardrails. Where does human confirmation sit for intake vs. export?
3. **Intake normalization & deduplication:** Define the canonical external-intake envelope (issue, PR, CI failure) → **Factory input** brief mapping, deterministic **Submission reference** derivation, stale-revision superseding/deduplication rules, and provenance retention on `factory_inputs`.
4. **Export contract & telemetry linkage:** Define how settled run evidence (dynamic read-only report, diff summary, `command_evidence`, **Risk lane** summary, `review-droid` / `acceptance-auditor` outputs) exports idempotently to draft PRs / review bundles / CI summaries, and how exported PR/issue references link back into `/factory outcome` post-settlement telemetry.

## Answer

Recorded in [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md) and hardened in [`GLOSSARY.md`](../../../GLOSSARY.md) (**Factory intake**, **Factory export**):

1. **Boundary shape:** two interactive, human-confirmed `/factory` subcommands, `/factory intake` and `/factory export`, that reuse the ADR 0016 **Provider adapter**. No external scripts, no boundary Node kind, no model-facing tool. In-graph publication stays with `draft_pr` and `review_bundle`; export covers post-settlement evidence only.
2. **Trigger posture and guardrails:** explicit pull only (no polling or webhooks), blocked in worker sessions, per-command token scope (read for intake, write for export), human confirmation by prefilled editor (intake) and exact-preview confirm (export). A comment-trigger preflight refuses comments on repositories whose default-branch workflows have `issue_comment` or review-comment triggers, and it also gates the in-graph `review_bundle` node (ADR 0016 amended).
3. **Intake normalization:** a provenance header plus the verbatim body marked untrusted, acceptance criteria preserved by copying not extracting, no silent truncation of the 16 KiB limit, content-addressed references (issue, PR, failed CI run) so unchanged content reuses the receipt and an edit makes a new input, and an explicit-only offer to `/factory discard` an older waiting input. Provenance lives in the brief and reference prefix with no column added.
4. **Export contract and telemetry linkage:** settled or cleared inputs only; a size-capped bundle of the report, diff summary, `command_evidence`, Risk lane summary, reviewer and auditor outputs, and receipt reference, attached to the PR the run's `draft_pr` recorded, never pushing; marker-based upserts keyed by factory id and reference; `--out` and `--dry-run` for a provider-free local bundle. An append-only v15 `factory_input_exports` table links exports into `/factory outcome` (display and a read-only provider-state hint), while outcome records stay human-only.
