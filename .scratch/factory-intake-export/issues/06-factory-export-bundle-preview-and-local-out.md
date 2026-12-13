# 06: `/factory export`: eligibility, bundle, preview, and local `--out`

**What to build:** After an input has settled, an operator can assemble its evidence into one bundle, see exactly what would be sent, and write it to a local file with no network call. This is the provider-free half of export and the form that works for any provider. See Export eligibility and bundle and Export target and writes in the [spec](../../graph-evolution/spec-factory-intake-export.md) and [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Blocked by:** 01, and cicd-nodes [07: `draft_pr`](../../cicd-nodes/issues/07-draft-pr-push-and-idempotent-upsert.md) (the recorded pull request evidence)

**Status:** ready-for-agent

- [ ] `/factory export <factory-id> <reference>` is available only in an interactive managing session and blocked in worker sessions; no model-facing tool is added.
- [ ] Export is refused for an input that has not settled or been cleared, and while the run's remote Settlement axis is unsettled, each with a clear reason; a failed or blocked run exports labelled with its outcome.
- [ ] The size-capped bundle contains: the dynamic read-only report, a diff summary, `command_evidence` summaries, the Risk lane summary, the reviewer and acceptance-auditor structured outputs, and the settlement receipt reference; each part is capped independently.
- [ ] The bundle records the target pull request read from the run's `draft_pr` node evidence; with no recorded pull request, export refuses to send but `--out` and `--dry-run` still produce the bundle.
- [ ] `--out <file>` writes the bundle as JSON and `--dry-run` prints it; neither makes any network call, and both are available without any token.
- [ ] Before any send (ticket 07) the exact pull request body section, comment text and target are shown; this ticket renders that preview.
- [ ] A bundle digest is computed over the canonical bundle so repeated exports can detect "unchanged".
- [ ] Tokens never appear in a bundle or message.
- [ ] Tests: settled, failed, blocked, unsettled-remote and uncleared inputs, no recorded pull request, `--out` and `--dry-run` with the network disabled, bundle size caps, digest stability.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-settlement.md` is updated where this ticket changes it, and stale claims are removed.
