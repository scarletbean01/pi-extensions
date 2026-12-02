# 03: Agent tool gating and optional `bootstrap_complete.detail`

**What to build:** Right-size the active toolset exposed to each Bootstrap agent so nodes do not pay for unused runtime tool schemas. In `independent` collaboration mode, exclude all four `coms_*` tools from the agent's active tools while keeping Coms loaded for inbound wake-ups and delivering internal handoffs cleanly (preserving `coms_*` tools in `collaborative` and `legacy` modes). Gate `bootstrap_verify` on declared `required_checks`, gate `bootstrap_read_input` on inbound edges, loop membership, `collaborative`/`legacy` mode, or truncated brief fields, make `bootstrap_complete.detail` optional (persisting `""` when omitted), omit `direction_conflict` unless human intervention is enabled on a factory-managed run, and shorten `bootstrap_complete`'s tool description.

Spec: `../spec.md` (user stories 12–16; Implementation Decisions: Track 1 — Agent tool gating and `bootstrap_complete` tightening; Testing Decisions: Seams 2 & 3).

**Blocked by:** 02: Stable agent prompt prefix, loop-immutable `systemPrompt`, and prompt deduplication

**Status:** done — merged to feature/bootstrap-graph-efficiency

- [x] In `independent` mode, `coms_list`, `coms_send`, `coms_get`, and `coms_await` are absent from the agent's active tools; in `collaborative` and `legacy` modes, `coms_*` tools remain active.
- [x] Internal handoff delivery in `independent` mode succeeds end-to-end (including chain, fan-out, join, and review-loop feedback edges) without exposing `coms_*` schemas to the agent model, preserving compatibility with existing deterministic handoff test mocks and real-Pi Coms wake-ups.
- [x] `bootstrap_verify` is active only when the node declares non-empty `required_checks` (directly or via `output_contract`).
- [x] `bootstrap_read_input` is active only when the node has inbound edges, belongs to a loop body, runs in `collaborative`/`legacy` mode, or had any brief field truncated.
- [x] `bootstrap_complete` accepts calls with `detail` omitted, normalizes omitted `detail` to `""` before validation and persistence so all result readers and the web viewer continue working unchanged, trims its tool description, and includes `direction_conflict` only when intervention is enabled on a factory-managed run.
- [x] Deterministic worker/handoff tests and the real-Pi 2-node review-loop runtime test (verifying working handoffs with `coms_*` inactive in `independent` mode) pass under a bounded timeout.

## Verification note (merged, ticket head 8b092a0)

- Review: one Opus medium round, PASS, no blocking findings. Real-wire probes: `tools` arrays byte-identical across attempt 1 and 2 of a parked loop agent (`read, bash, edit, write, bootstrap_complete, bootstrap_read_input`); all 3 handoffs of the real-Pi review loop used the new direct `sendViaUnixComs` path with `coms_*` inactive.
- Tests: changed seams (worker 58, review-loop 123, command-node 28, handoff 43, handoff-service 12, briefs-contracts 20, graph-fanout 21, graph-joins 35, graph-loops 48, core-acceptance 8, docs 7) pass; `node bootstrap/run-tests.ts runtime` 54/54. Baseline failures (3 `hc-live-isolation`, 1 `factory-intervention`) unchanged. Ticket 02's follow-ups were completed in this commit.
- Open non-blocking follow-ups (assigned to ticket 07's builder as a cleanup pass): NB2 `handoff.ts:~985` blank line before the ack drops the rest of the chunk (loop over all lines or treat as delivery unknown); NB3 `handoff.ts:~869` clamp `PI_COMS_ACK_TIMEOUT_MS` to 2^31-1 like Coms; NB5 `worker.ts:~2511` older Pi without `ctx.tools`: fall through to `sendViaUnixComs` when `executeTool("coms_send")` reports an unknown/inactive tool; NB1/NB4 document in HOST.md that independent-mode internal wake-ups are hop-exempt, create no `pendingReplies`/`outbound_prompt` log entry, and that command-runner's timeout is now an absolute `PI_COMS_ACK_TIMEOUT_MS` timer with `coms:`-prefixed persisted errors; NB6 add `b2.tools` deepEquals `b1.tools` to `runtime-provider-request.test.ts` and direct-path refused/ack-timeout/frame-cap tests; NB7 mention "the saved result is kept" on retry in the `bootstrap_complete` description; NB8 trim the leading blank lines of the direction-conflict text when `detail` is `""`; NB9 comment on the intentionally different `outbound_edges ?? successor` fallbacks and the test-only `formatAuthoritativeBrief`.
