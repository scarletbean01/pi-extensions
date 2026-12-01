# 06: Decision shorthand defaults and command decision nodes with exit-code verdicts

**What to build:** Streamline review-loop definitions by defaulting `decision.field` to `"verdict"`, `approve` to `"approve"`, and `reject` to `"changes_requested"`, and automatically merging the required verdict enum into `output_contract` when not already declared (while still failing closed on explicit conflicting contracts). Lift the restriction forbidding `decision` on `kind: "command"` nodes (ADR 0007): accept optional `reject_exit_codes: number[]` (integers `1..255`, forbidden on agent nodes), synthesize `outputs[field]` automatically while supporting optional artifact checks in `output_contract`, map exit `0` to `status: "success"` + `approve`, map expected non-zero exits to `status: "success"` + `reject` routing clipped stdout/stderr excerpts along the feedback edge (consuming one revision), map spawn/timeout/signal/termination/unexpected-exit errors to `status: "failure"` without a verdict settling the loop immediately, and enforce identical risk-lane gating on approval (`closed` settles `blocked`).

Spec: `../spec.md` (user stories 28–29, 34–38; Implementation Decisions: Track 2 — `decision` shorthand defaults, Track 4 — Command nodes as decision nodes; Testing Decisions: Seams 1 & 2). Related ADR: ADR 0007.

**Blocked by:** 01: Trim and lazy-activate dispatcher tool schemas

**Status:** ready-for-agent

- [ ] `decision` accepts omitted `field`, `approve`, and `reject` (defaulting to `"verdict"`, `"approve"`, and `"changes_requested"`), and planning automatically merges `required_fields` + `properties[field]` enum into `output_contract` when absent; an explicit conflicting `output_contract.properties[field]` fails planning.
- [ ] `kind: "command"` nodes may declare `decision` with optional `reject_exit_codes` (non-empty array of integers `1..255`, deduplicated); `reject_exit_codes` on an agent node fails planning.
- [ ] A command decision node exiting `0` records `status: "success"`, `outputs: { [field]: approve }`, routes forward, and finalizes the loop body.
- [ ] A command decision node exiting with an expected non-zero code (any `1..255`, or matching `reject_exit_codes` when configured) and no spawn/timeout/signal/termination error records `status: "success"`, `outputs: { [field]: reject }`, includes clipped stdout/stderr excerpts, and routes along the feedback edge to `on_reject` (consuming one revision; respecting `max_revisions`, `max_total_attempts`, and `on_exhausted`).
- [ ] A command decision node hitting a spawn error, timeout, signal termination, unconfirmed process-group termination, or an exit code outside `reject_exit_codes` records `status: "failure"` with no verdict and settles the loop immediately without spending revision budget.
- [ ] Command decision nodes synthesize `outputs[field]` automatically, honor optional `require_artifacts` / `required_artifact_paths` in `output_contract`, and enforce risk lanes identically to agent decision nodes on approval (`contained` approves, `wide` checks loop-body `required_checks`, `closed` settles `blocked`).
- [ ] Deterministic planning, command-runner, review-loop, and risk-lane tests cover all cases and pass under a bounded timeout.
