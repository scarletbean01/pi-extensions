# Bootstrap Graph Token Efficiency and Workflow Streamlining

Status: ready-for-agent. Prepared 2026-12-01 from a 3-round `grill-with-docs` session (all recommendations and testing seams confirmed). Vocabulary follows `GLOSSARY.md` (`agent`, `persona`, `node`, `command node`, `decision node`, `verdict`, `loop body`, `parked`, `finalization`, `run`, `attempt`, `staged plan`, `handoff`, `wake-up`, `Host`, `Host backend`, `resource closure`, `software factory`, `factory definition version`, `risk lane`, `allowed skills`). Architectural trade-offs are recorded in ADRs 0005, 0006, and 0007.

## Problem Statement

Running a Bootstrap graph currently spends substantially more tokens, estimated cost, and parent LLM turns than necessary — both in the parent dispatcher session and inside launched agents:

1. **Parent dispatcher overhead**: All 8 Bootstrap and factory tools are active on every parent turn (`defaultActive: true`) with lengthy reference manuals embedded in their descriptions (~33.4k serialized characters, ~8,344 estimated tokens per turn even when no run or software factory is active). Launching after a dry run forces the parent to re-emit the entire `agents[]` JSON payload; waiting on a graph run often incurs an extra `bootstrap_report` turn plus a spurious `bootstrap-cleanup` follow-up turn triggered after `waitForStatus` returns early before `cleanup_settle_ms` elapses.
2. **Poor agent KV-cache reuse and bloated agent context**: Agents place `persona` ahead of Pi's default prompt and inject random run UUIDs, handoff IDs, revision directives, and peer results ahead of static Bootstrap contract instructions — preventing cross-persona prefix cache reuse and invalidating 100% of a parked loop-body agent's conversation KV cache whenever `systemPrompt` mutates on attempt 2+. Every agent also receives unused runtime tool schemas (all four `coms_*` tools even in `independent` mode, plus `bootstrap_verify` and `bootstrap_read_input` when unneeded) and 2×–4× duplicated content (`sub_task`, identical `task`/`goal`, full run roster in `independent` mode, and repeated predecessor/upstream-index/revision data).
3. **Un-isolated agent launches**: Unlike subagents, Bootstrap agents launch Pi without isolation flags (`--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, `--no-skills`), discovering ambient extensions, MCP servers, and skills at startup, slowing readiness and risking unrelated tool leaks when a persona omits `tools:`.
4. **Heavyweight deterministic gates and serial startup**: Command nodes cannot act as decision nodes, forcing automated build→test/lint→fix loops to place an LLM reviewer after deterministic checks just to emit a rejection verdict. Meanwhile, multi-node graphs launch Host terminals sequentially one by one.

## Solution

Reduce end-to-end estimated cost (uncached input + output) and parent LLM turns across both standalone runs and software factories while maintaining strict backward compatibility for existing plans, legacy `chain`/`team` fingerprints, and already-published factory definition versions:

1. **Lean, activate-once dispatcher tools and streamlined completion**: Shorten all 8 dispatcher tool schemas and lazy-activate run-lifecycle, recovery, and factory tools only when relevant (never deactivating mid-session). Persist dry-run plans briefly as staged plans (`plan_id`) so launch skips re-emitting the plan JSON. Wait out `cleanup_settle_ms` during blocking status waits, suppress redundant auto-cleanup wake-up turns, optionally auto-write and return the report digest on blocking standalone waits (`auto_report`), compact healthy settled edge text, and add shorthand defaults + auto-merged `output_contract` for decision nodes.
2. **Cache-optimal, deduplicated, right-sized agents**: Reorder agent `systemPrompt` strictly static→dynamic (`basePrompt` → static Bootstrap contract → `persona` → shared run brief → node-static assignment) and keep `systemPrompt` byte-immutable across all attempts of a parked loop-body agent, appending per-attempt/handoff/revision/peer data in turn messages (ADR 0005). Hide `coms_*` tools in `independent` mode, gate `bootstrap_verify` and `bootstrap_read_input` on actual need, make `bootstrap_complete.detail` optional, and eliminate prompt/roster/upstream duplication.
3. **Isolated Pi agent launches by default**: Launch new runs and newly published factory definition versions with Pi isolation flags (`--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, and `--no-skills` when allowed skills are empty), with an explicit opt-in escape hatch and automatic `"inherit"` preservation on pre-change bound factory definition versions (ADR 0006).
4. **Command decision nodes and bounded parallel startup**: Allow command nodes to serve as decision nodes with exit-code verdict mapping (`0` → `approve`, expected non-zero → `status: "success"` + `reject`, infrastructure errors → `status: "failure"` settling the loop; ADR 0007), and parallelize Host node launches with bounded concurrency and safe in-flight draining on partial failure.

## User Stories

### Dispatcher tool schemas and lazy activation

1. As a parent session user not currently running a graph, I want Bootstrap lifecycle and recovery tools to stay inactive until needed, so that ordinary turns do not pay ~6,500+ extra tool-schema tokens.
2. As a parent session user with no published software factories, I want `factory_inspect` and `factory_propose_constraint` to stay inactive at session start, so that factory schemas do not bloat non-factory sessions.
3. As a parent session user with at least one non-deleted software factory, I want `factory_inspect` active at session start (or activated when `/factory` is used), so that I can inspect factories without extra steps.
4. As a dispatcher launching a run, I want `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, and `bootstrap_cleanup` to activate automatically on launch and remain active for the rest of the session, so that the parent tool list does not ping-pong and bust its KV cache.
5. As a dispatcher resuming a session (or after `/reload`) with an open or uncleaned run in the current working directory, I want run-management tools to activate at session start (and when `/boot` or `/bootgraph` is used), so that I can inspect and clean up existing runs seamlessly.
6. As a dispatcher encountering a handoff or delivery error in `bootstrap_status`, I want `bootstrap_recover` to activate automatically on demand, so that recovery is available when needed without costing tokens on healthy runs.
7. As a factory operator after a finished factory run eligible for a constraint proposal, I want `factory_propose_constraint` to activate only once an eligible run is observed, so that it does not consume tokens beforehand.
8. As a dispatcher, I want all 8 Bootstrap and factory tool descriptions to be concise and contract-focused rather than repeating prose manuals, so that even active runs pay far fewer schema tokens per turn.

### Agent prompt caching, deduplication, and tool gating

9. As an operator running multiple personas on the same model, I want `basePrompt` and the static Bootstrap contract to precede `persona` and node-specific details in `systemPrompt`, so that parallel and sequential agents share a cached prefix across personas.
10. As an operator running a review loop, I want a parked loop-body agent's `systemPrompt` to remain byte-identical across attempt 1, attempt 2, and later revisions, so that attempt 2+ reuses the agent's cached KV history instead of re-prefilling attempt 1 uncached.
11. As a loop-body agent receiving a revision or downstream handoff, I want per-attempt identifiers, accepted handoff metadata, revision directives, review history, and peer results delivered in my turn's trigger/revision message rather than mutated into `systemPrompt`, so that I get full context without invalidating my prefix cache.
12. As an agent running in `independent` collaboration mode, I want all four `coms_*` tools omitted from my active tool list and Coms API prose omitted from my prompt while internal handoff delivery and inbound wake-ups continue working, so that I neither pay ~471 wasted schema tokens nor get tempted to call blocked peer messaging tools.
13. As an agent running in `collaborative` or `legacy` collaboration mode, I want `coms_*` tools and the bounded run roster preserved, so that opt-in peer collaboration continues working unchanged.
14. As an agent on a node without `required_checks`, I want `bootstrap_verify` excluded from my active tool list, so that read-only and non-gated nodes do not pay verification schema tokens.
15. As an agent on an isolated root node with no inbound edges, no loop membership, `independent` mode, and no truncated brief fields, I want `bootstrap_read_input` excluded from my active tool list, so that simple root nodes have the leanest possible toolset.
16. As an agent completing a concise or structured task, I want `bootstrap_complete.detail` to be optional (persisting as `""` when omitted) and `direction_conflict` omitted unless human intervention is enabled on a factory-managed run, so that I do not burn output tokens duplicating `summary` into `detail`.
17. As an agent in an `independent` graph, I want `task` and `goal` shown only once when identical, `sub_task` shown only once instead of three times, and the full run roster replaced by a compact 1-line neighbor orientation (omitted for isolated roots), so that my prompt is concise and focused on my own assignment.
18. As a downstream or join agent, I want the `upstream-index` block limited to strict graph ancestors excluding direct predecessors already shown in my predecessor-results block, and predecessor results formatted cleanly without redundant `sha256`/session-path noise or duplicated fields, so that multi-branch DAGs do not leak unrelated branch output or repeat findings 2×–4×.
19. As a loop-body agent on a revision attempt, I want reviewer findings presented once cleanly in my revision message rather than repeated across system prompt, index, history, and user prompt, so that revisions stay lean and clear.

### Dispatcher workflow streamlining

20. As a dispatcher running `bootstrap_generate` with `dry_run: true`, I want the response to include a short-lived `plan_id` for the staged plan, so that I can launch with `{ plan_id, request_id }` without re-emitting the entire `agents[]` JSON payload.
21. As an operator, I want a staged plan launch to re-validate live prerequisites (personas, models, ceilings, checkout), reject expired or drifted staged plans, and reject mixing `plan_id` with inline overrides, so that dry-run convenience never weakens preflight safety or idempotency.
22. As a dispatcher blocking in `bootstrap_status(wait_ms > 0)` on an `on_success` graph run, I want `waitForStatus` to wait out `cleanup_settle_ms` and complete automatic cleanup before returning, so that the run is already cleaned when my tool call returns.
23. As a dispatcher who already observed a terminal run via `bootstrap_status` or `bootstrap_report`, I want the background widget poller to suppress its model-triggering `bootstrap-cleanup` follow-up turn, so that I do not pay an extra parent LLM turn after I am already done.
24. As a dispatcher who launched a run and moved on to other work without blocking in `bootstrap_status`, I want the background automatic-cleanup notice to still wake the parent turn, so that unattended runs still report completion.
25. As a dispatcher blocking in `bootstrap_status(wait_ms > 0)` on a standalone run that reaches a terminal state without `needs_attention`, I want `auto_report` to default to `true` (saving `report.json` and returning the compact report digest in the same response), so that a clean run completes without an extra `bootstrap_report` parent turn.
26. As a dispatcher polling `bootstrap_status` immediately (`wait_ms` omitted or `0`), or inspecting a factory-managed run, I want `auto_report` to default to `false` (and stay forbidden/no-op on factory-managed runs), so that immediate polls and factory inspections remain strictly read-only.
27. As a dispatcher reading `bootstrap_status` on a healthy settled graph, I want verbose 32-character handoff IDs and `[edges: ...=fired]` omitted from the LLM-facing summary text while remaining available for queued/rejected/pending/dead/errored edges and in structured tool `details`, so that status outputs stay compact without losing diagnostic fidelity.
28. As a plan author defining a review loop, I want `decision` to default `field` to `"verdict"`, `approve` to `"approve"`, and `reject` to `"changes_requested"`, and automatically merge the required verdict enum into `output_contract` when not already declared, so that a loop only needs `decision: { on_reject: "<node>" }`.
29. As a plan author who declares an explicit `output_contract` conflicting with `decision`, I want planning to reject the conflict at dry-run time, so that shorthand defaults never silently override explicit contracts.

### Agent Pi isolation and factory compatibility

30. As an operator launching a new standalone run or publishing a new factory definition version, I want agents to launch Pi in isolated mode (`--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, and `--no-skills` when allowed skills are empty), loading only Coms, the worker extension, and persona-declared extensions, so that startup is faster and ambient tools cannot leak into agents.
31. As an operator with a persona that genuinely needs ambient extensions or MCP servers, I want an explicit opt-in escape hatch in persona frontmatter (`inherit_extensions`, `inherit_mcp`) and optional `bootstrap.json` `isolation` defaults, so that specialized personas keep working without weakening the default.
32. As a software factory operator with already-published factory definition versions, I want pre-change bound versions to keep their recorded `"inherit"` extension policy untouched while newly published versions explicitly record `extensions: "isolated" | "inherit"` and `mcp: "disabled" | "inherit"` in `node_policies`, so that existing factories behave identically across upgrades.
33. As an operator running existing legacy `chain` or `team` plans without isolation overrides, I want idempotency fingerprints and request shapes preserved unchanged, so that backward compatibility is unbroken.

### Command decision nodes and parallel node startup

34. As a graph or factory author, I want a `kind: "command"` node (such as a test suite, linter, or typechecker) to declare `decision`, so that build→verify→fix loops run deterministically at zero model token cost before an LLM reviewer is ever invoked.
35. As a graph author using a command decision node, I want exit code `0` to record `status: "success"` with the `approve` verdict, and an expected non-zero exit (`1..255` or matching optional `reject_exit_codes`) to record `status: "success"` with the `reject` verdict and pass stdout/stderr excerpts along the feedback edge, so that the upstream builder can fix concrete failures.
36. As an operator using a command decision node, I want infrastructure errors (spawn error, timeout, signal termination, unconfirmed process-group termination, or exit code outside `reject_exit_codes`) to record `status: "failure"` without a verdict and settle the loop immediately, so that broken tooling does not waste revision budget.
37. As a graph author using a command decision node, I want `outputs[field]` synthesized automatically while still supporting optional artifact checks in `output_contract` (and rejecting a conflicting `output_contract.properties[field]`), so that command decision nodes require minimal configuration.
38. As a software factory operator with risk lanes enabled, I want an approving command decision node to enforce risk lanes identically to an agent decision node (with `closed` settling `blocked`), so that deterministic gates never bypass human-approval risk boundaries.
39. As an operator launching a multi-node graph, I want `bootstrap_generate` to launch Host terminals concurrently with bounded concurrency (`4`), so that graph boot latency drops significantly.
40. As an operator whose multi-node parallel launch hits a partial failure, I want all other in-flight launches drained and recorded in the manifest before the error is returned, so that `bootstrap_cleanup` can close every created Host terminal with zero orphans.

### Measurement and documentation

41. As a maintainer, I want repeated matched token benchmark runs (existing read-only workloads plus a new 2-node review-loop workload) recorded before and after these changes, so that savings in end-to-end cost, uncached input, cache share, and parent turns are measured rather than assumed.

## Implementation Decisions

### Track 1: Dispatcher tool schemas, agent prompts, and agent tool gating

- **Dispatcher tool schema trimming and lazy activation (dispatcher extension)**:
  - Shorten the tool and parameter descriptions of all 8 registered tools (`bootstrap_generate`, `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, `factory_propose_constraint`), retaining only behavioral contracts, parameter semantics, and critical guardrails; keep detailed reference guides in documentation and skills.
  - Set `defaultActive: false` on `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, and `factory_propose_constraint`.
  - Synchronize active tools via an activate-once helper (following the existing subagent-widget management-tool synchronization pattern, except never deactivating tools mid-session):
    - At `session_start`: activate `factory_inspect` if at least one non-deleted software factory exists in the factory store; activate `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, and `bootstrap_cleanup` if any open/uncleaned run exists for the session's `cwd`.
    - On `bootstrap_generate` launch, `/boot`, or `/bootgraph`: activate `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, `bootstrap_cleanup`.
    - On `bootstrap_status` observing a delivery or handoff error: activate `bootstrap_recover`.
    - On `/factory` command execution: activate `factory_inspect`.
    - On `factory_inspect`, `bootstrap_status`, or `/factory` observing a finished factory run eligible for a constraint proposal: activate `factory_propose_constraint`.
- **Stable prompt prefix and loop-immutable `systemPrompt` (bootstrap worker extension, contracts module — ADR 0005)**:
  - Reorder agent `systemPrompt` to: Pi's default prompt (with harness docs stripped) → static Bootstrap execution contract (containing no run ID, node ID, instance ID, or attempt ID, and omitting Coms API prose in `independent` mode) → `persona` text → shared run brief (`task`, `goal` omitted when identical to `task`, `acceptance_criteria`, `constraints`, `learned_constraints`) → node-static assignment (`node_id`, `role`, `ownership`, `read_paths`, `write_paths`, node acceptance criteria/constraints, 1-line neighbor orientation in `independent` mode or bounded roster in `collaborative`/`legacy` mode, `sub_task`, `output_contract`, `required_checks`, human-direction policy when enabled).
  - For a parked loop-body agent, keep `systemPrompt` byte-identical across attempt 1 and every subsequent revision attempt.
  - Move all per-attempt and per-handoff dynamic context (`Run`/`Attempt`/`Instance` identity line, accepted handoff IDs/digests, revision directive, review history, and peer-produced upstream/predecessor data) into the turn's trigger or revision message. For root agents on attempt 1, avoid repeating `sub_task` in the trigger message (the trigger message carries run/attempt identity and start instruction while `sub_task` appears once in the authoritative brief).
- **Agent tool gating and `bootstrap_complete` tightening (bootstrap worker extension, schemas module)**:
  - In `independent` collaboration mode, omit all `coms_*` tools from `pi.setActiveTools(...)` while keeping Coms loaded for inbound wake-ups. Deliver internal handoffs via `ctx.executeTool("coms_send", ...)` if Pi allows invoking inactive registered tools, or fall back cleanly to the shared direct Unix-socket Coms delivery helper (matching the command runner) so deterministic mocks and live runs both work without exposing `coms_*` schemas to the agent model.
  - Include `bootstrap_verify` in active tools only when the node has non-empty `required_checks` (either directly on the node or on its `output_contract`).
  - Include `bootstrap_read_input` in active tools only when the node has inbound edges, belongs to a loop body, runs in `collaborative`/`legacy` mode, or had any brief field truncated.
  - Make `detail` optional in the `bootstrap_complete` tool schema, normalizing omitted `detail` to `""` before validation and persistence so all downstream readers, result schemas, and the web viewer remain unchanged. Include the `direction_conflict` parameter only when the node has human intervention enabled on a factory-managed run. Trim `bootstrap_complete`'s tool description.
- **Roster and upstream evidence deduplication (contracts module, bootstrap worker extension)**:
  - In `independent` mode, omit the full run roster from the prompt and emit at most a 1-line neighbor orientation (`Upstream: ... | Downstream: ...`) when the node has inbound or outbound edges; retain the full immutable task input on disk for on-demand retrieval when `bootstrap_read_input` is active. Keep the bounded roster in `collaborative` and `legacy` modes.
  - Filter the `upstream-index` prompt block to strict graph ancestors of the current node, excluding direct predecessors whose results are already included in the predecessor-results block.
  - Render predecessor results concisely (status, summary, detail, structured outputs, artifact paths, verification results) without repeating metadata already shown or printing raw 64-char `sha256` digests and full session file paths when `bootstrap_read_input` resolves by `node_id`.
  - On revision attempts, present the reviewer's latest findings once in the revision message and keep earlier-attempt history compact (excluding the latest predecessor attempt already presented).

### Track 2: Dispatcher workflow streamlining

- **Staged dry-run plans (`plan_id`) (planning and lifecycle service, dispatcher extension)**:
  - On `bootstrap_generate({ dry_run: true, ... })`, persist the validated request and its resolved canonical fingerprint under `$PI_BOOTSTRAP_STATE_DIR/staged-plans/<plan_id>.json` with a 1-hour TTL and return `plan_id` in both text and `details`. Lazily prune expired staged plans during plan/launch operations.
  - Allow `bootstrap_generate({ plan_id, request_id? })` to launch from a staged plan. Reject combining `plan_id` with inline plan fields (`topology`, `task`, `agents`, `project_cwd`, etc.).
  - At launch, load the staged plan, fail closed if missing/expired/corrupt, re-run full live planning and prerequisite checks (personas, models, ceilings, checkout, learned constraints), and fail closed if the newly resolved plan fingerprint differs from the staged fingerprint (telling the dispatcher to re-run `dry_run`). Pass the staged request through the normal `request_id` idempotency flow.
- **`bootstrap_status` settle wait, follow-up suppression, `auto_report`, and compact text (lifecycle service, graph widget, reporting module, dispatcher extension)**:
  - In `waitForStatus`, when `cleanup: "on_success"` is configured and all nodes finish with aggregate outcome `succeeded` and no errors, continue waiting (bounded by `wait_ms`) until `cleanup_settle_ms` elapses and automatic cleanup completes before returning.
  - Track terminal-observed `task_id`s per dispatcher session (recorded when `bootstrap_status` or `bootstrap_report` returns a terminal status for a run). When the background graph widget completes automatic cleanup for a run already observed as terminal, suppress `triggerTurn: true` on the `bootstrap-cleanup` follow-up (or emit display-only/UI update without waking the model); preserve `triggerTurn: true` for runs whose terminal completion was never observed by the parent.
  - Add optional `auto_report?: boolean` to `bootstrap_status`. Default to `true` when `wait_ms > 0` on standalone runs that settle without `needs_attention` or errors (invoking the same durable report writer as `bootstrap_report` to write `report.json` and appending `formatReportDigest` to the status response); default to `false` when `wait_ms` is omitted/`0`. Never write reports on factory-managed runs (refuse explicit `auto_report: true` on factory-managed runs with a clear error, and treat omitted `auto_report` as `false`).
  - In `formatAgentStates`, omit 32-character handoff IDs and `[edges: ...=fired]` from LLM-facing text for healthy accepted/fired edges, while preserving full handoff IDs, edge states, and causes whenever an edge is `queued`, `offered`, `rejected`, `pending`, `dead`, or errored, and retaining complete fields in tool `details`.
- **`decision` shorthand defaults and auto-merged `output_contract` (decisions module, planning service)**:
  - Allow `field`, `approve`, and `reject` to be optional on `decision`, defaulting to `"verdict"`, `"approve"`, and `"changes_requested"` respectively.
  - During planning, if a decision node's `output_contract` does not declare `properties[field]`, automatically merge `required_fields` (adding `field`) and `properties[field] = { type: "string", enum: [approve, reject] }` into the resolved `output_contract`. If `output_contract` already declares `properties[field]` with a conflicting type or enum, fail planning explicitly.

### Track 3: Agent Pi isolation and compatibility

- **Isolated Pi launch default and escape hatch (planning/lifecycle service, model/config utils, factory operations — ADR 0006)**:
  - Resolve per-node isolation policy (`inherit_extensions: boolean`, `inherit_mcp: boolean`) with precedence: persona frontmatter (`inherit_extensions`, `inherit_mcp`) → project `bootstrap.json` `isolation` block (`inheritExtensions`, `inheritMcp`) → global `bootstrap.json` `isolation` block → built-in defaults (`false`, `false`). Validate `isolation` in `bootstrap.json` strictly like `graph` (booleans only, fail closed on malformed keys/values).
  - When isolated, build agent Pi launch arguments with `--no-extensions`, `--no-prompt-templates`, `--no-themes`, `--offline`, plus `--no-mcp` (unless `inherit_mcp` is `true`) and `--no-skills` (when `allowed_skills` is an explicit empty list `[]`), passing explicit `-e` flags for Coms, persona-declared `extensions`, and the worker extension. When `inherit_extensions` is `true`, omit `--no-extensions` (preserving ambient extension discovery).
  - Record resolved `extensions` (`"isolated" | "inherit"`) and `mcp` (`"disabled" | "inherit"`) on newly published factory definition versions' `node_policies`. When launching an already-published pre-change factory definition version that lacks these fields, default to `inherit_extensions: true` and `inherit_mcp: true` so bound behavior is unchanged.
  - For standalone legacy `chain` and `team` plans where isolation is not explicitly overridden, preserve existing plan fingerprints unchanged.

### Track 4: Command decision nodes and bounded parallel startup

- **Command nodes as decision nodes (decisions module, planning/lifecycle service, command runner — ADR 0007)**:
  - Lift the restriction forbidding `decision` on `kind: "command"` nodes. Accept optional `reject_exit_codes?: number[]` (integers `1..255`, deduplicated, non-empty when specified) on `decision` for command nodes (forbid `reject_exit_codes` on agent nodes).
  - Apply the same `decision` defaults (`field: "verdict"`, `approve: "approve"`, `reject: "changes_requested"`). Automatically merge/validate `output_contract` for `field`, while still allowing artifact requirements (`require_artifacts`, `required_artifact_paths`) and rejecting conflicting `properties[field]`.
  - In the command runner, when executing a command decision node:
    - Exit code `0` → record `status: "success"`, `outputs: { [field]: approve }`, route forward and finalize the loop body.
    - Non-zero exit matching `reject_exit_codes` (or any `1..255` when omitted) with no spawn/timeout/signal/termination error → record `status: "success"`, `outputs: { [field]: reject }`, include clipped stdout/stderr excerpts in `summary`/`detail`, and route along the feedback edge to `on_reject` (consuming one revision).
    - Spawn error, timeout, signal termination, unconfirmed process-group termination, or exit code outside `reject_exit_codes` → record `status: "failure"` with no verdict and settle the loop immediately without consuming revision budget.
  - On approval (`exit 0`) in a software factory with risk lanes enabled, evaluate risk lanes identically to an agent decision node (`contained` approves; `wide` checks loop-body `required_checks`; `closed` settles `blocked` because a command node cannot request human approval).
- **Bounded parallel Host launches (lifecycle service)**:
  - Replace the sequential node-launch loop with bounded concurrent launches (concurrency limit `4`) while serializing manifest saves safely.
  - If any node launch fails or aborts, wait for all other in-flight `host.launchNode` calls to settle and persist every created terminal handle into `manifest.pane_manifest` before throwing/returning the launch error, ensuring zero orphaned Host terminals on `bootstrap_cleanup`.

## Testing Decisions

- **What makes a good test**: Assert strictly on external contracts — serialized tool schemas and active tool lists, composed/wire prompts, durable session/staged-plan/manifest/report records, verdict/routing outcomes, Host terminal handles, and token/cost ledgers. Never assert on private internal state variables or helper call counts. Always wrap test invocations in bounded timeouts.
- **Seam 1 — Dispatcher extension & lifecycle deterministic seam** (prior art: existing fake-Pi dispatcher tests, `automatic-cleanup`, `factory-launch`, `factory-versions`, and `subagent-widget` schema tests):
  - Serialized schema token budgets and activate-once lazy activation across all trigger transitions (start with/without factories, start with/without open runs, launch, delivery error, `/boot`, `/bootgraph`, `/factory`, proposal eligibility, and no mid-session deactivation).
  - Staged `plan_id` round-trip (`dry_run` → launch), TTL expiry, live drift rejection, and mixed inline-override rejection.
  - `bootstrap_status(wait_ms > 0)` settling `on_success` auto-cleanup before returning, suppressing duplicate `bootstrap-cleanup` wake-up turns when observed (and still waking when unobserved), `auto_report` defaults (`wait_ms > 0` vs `wait_ms: 0` vs factory-managed), and compact healthy-node text vs full unhealthy edge diagnostics.
  - `decision` shorthand defaults, auto-merged `output_contract`, and conflicting contract rejection.
  - Bounded parallel `host.launchNode` (concurrency `4`) using an injected fake Host verifying concurrent execution and full in-flight draining + manifest persistence on partial launch failure.
  - Factory version publication & bound launch verifying new `node_policies` isolation metadata and `"inherit"` preservation on pre-change versions, plus unchanged legacy `chain`/`team` fingerprints.
- **Seam 2 — Agent extension & command-runner deterministic seam** (prior art: `briefs-contracts`, `graph-loops`, `graph-joins`, `graph-fanout`, and `command-runner` tests):
  - `before_agent_start` composed `systemPrompt` ordering (`basePrompt` → static contract → `persona` → shared brief → node assignment), byte-for-byte `systemPrompt` identity across attempt 1 → attempt 2 in a review loop, and turn-message delivery of per-attempt/handoff/revision/peer data.
  - Active tool gating (`coms_*` omitted in `independent` mode with internal handoff delivery succeeding, preserved in `collaborative`/`legacy`; `bootstrap_verify` gated on `required_checks`; `bootstrap_read_input` gated on inbound/loop/collaborative/truncated input; `bootstrap_complete.detail` optional persisting `""`; `direction_conflict` gated on intervention).
  - Prompt deduplication (identical `task`/`goal`, single `sub_task`, 1-line neighbor orientation in `independent` mode, strict non-direct ancestor `upstream-index`, deduplicated predecessor results and revision findings).
  - Command decision node outcomes (`0` → `approve`, expected non-zero / `reject_exit_codes` → `status: "success"` + `reject` + feedback handoff with excerpts, spawn/signal/timeout/unexpected exit → `status: "failure"` settling loop without spending revision budget, `outputs[field]` synthesis, risk-lane gating with `closed` → `blocked`).
- **Seam 3 — Real-Pi scripted-provider runtime seam** (prior art: `runtime-provider-request` and `runtime-isolation` suites, local fake provider, zero model spend):
  - Verifies isolated Pi launch flags genuinely block ambient extensions, MCP, and skills while escape hatches and pre-change bound factory versions preserve inheritance.
  - Captures wire HTTP provider payloads across a real 2-node review loop to prove exact prefix order, **identical wire `systemPrompt` bytes on attempt 2**, and working internal handoffs with `coms_*` excluded from active tools in `independent` mode.
- **Seam 4 — Committed token benchmark seam** (prior art: `docs/token-benchmark/README.md`):
  - Re-run repeated matched workloads (no-op, parallel reads, reads + join, model-dispatched parallel reads) plus a new 2-node review-loop workload, recording dispatcher schema tokens, parent turns, worker uncached/cached/output tokens, cache share, and Pi-estimated cost before vs. after.

## Out of Scope

- Headless execution of command nodes without Host terminals (deferred to a separate Host-model effort).
- Lazy launch of downstream nodes (deferred; agents continue launching at release per ADR 0001).
- Breaking changes to existing `chain`/`team` legacy request forms, fingerprints, or already-published factory definition versions.
- Automatic model selection, dynamic graph rewriting, or quorum/any joins.

## Further Notes

- Related domain glossary updates are recorded in `GLOSSARY.md` (`Staged plan`, `Decision node`, `Verdict`).
- Related architectural decisions are recorded in `docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md`, `docs/adr/0006-isolated-agent-launch-default.md`, and `docs/adr/0007-command-decision-node-verdicts.md`.
- After implementation, update `bootstrap/README.md`, `docs/factory-versions.md`, and the `bootstrap` / `orchestrator` skills where they document persona prompt order, extension inheritance, decision shorthand, staged plans, `auto_report`, and command decision nodes.
