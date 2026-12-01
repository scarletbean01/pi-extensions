# 03: Agent tool gating and optional `bootstrap_complete.detail`

**What to build:** Right-size the active toolset exposed to each Bootstrap agent so nodes do not pay for unused runtime tool schemas. In `independent` collaboration mode, exclude all four `coms_*` tools from the agent's active tools while keeping Coms loaded for inbound wake-ups and delivering internal handoffs cleanly (preserving `coms_*` tools in `collaborative` and `legacy` modes). Gate `bootstrap_verify` on declared `required_checks`, gate `bootstrap_read_input` on inbound edges, loop membership, `collaborative`/`legacy` mode, or truncated brief fields, make `bootstrap_complete.detail` optional (persisting `""` when omitted), omit `direction_conflict` unless human intervention is enabled on a factory-managed run, and shorten `bootstrap_complete`'s tool description.

Spec: `../spec.md` (user stories 12–16; Implementation Decisions: Track 1 — Agent tool gating and `bootstrap_complete` tightening; Testing Decisions: Seams 2 & 3).

**Blocked by:** 02: Stable agent prompt prefix, loop-immutable `systemPrompt`, and prompt deduplication

**Status:** ready-for-agent

- [ ] In `independent` mode, `coms_list`, `coms_send`, `coms_get`, and `coms_await` are absent from the agent's active tools; in `collaborative` and `legacy` modes, `coms_*` tools remain active.
- [ ] Internal handoff delivery in `independent` mode succeeds end-to-end (including chain, fan-out, join, and review-loop feedback edges) without exposing `coms_*` schemas to the agent model, preserving compatibility with existing deterministic handoff test mocks and real-Pi Coms wake-ups.
- [ ] `bootstrap_verify` is active only when the node declares non-empty `required_checks` (directly or via `output_contract`).
- [ ] `bootstrap_read_input` is active only when the node has inbound edges, belongs to a loop body, runs in `collaborative`/`legacy` mode, or had any brief field truncated.
- [ ] `bootstrap_complete` accepts calls with `detail` omitted, normalizes omitted `detail` to `""` before validation and persistence so all result readers and the web viewer continue working unchanged, trims its tool description, and includes `direction_conflict` only when intervention is enabled on a factory-managed run.
- [ ] Deterministic worker/handoff tests and the real-Pi 2-node review-loop runtime test (verifying working handoffs with `coms_*` inactive in `independent` mode) pass under a bounded timeout.
