# Bootstrap Token Efficiency P2: Dispatcher Blocking Launch, Output Hygiene, Snapshot Pre-Check, and Worker Context Deduplication

Status: ready-for-agent. Prepared 2026-12-14 from the `HEAD` (`d1c82db`) read-only token benchmark analysis, Claude Code optimization review, `grill-with-docs` session, and confirmed testing seams. Vocabulary follows `GLOSSARY.md` (**Agent**, **Persona**, **Run**, **Direct run**, **Staged plan**, **Node**, **Attempt**). Builds on ADR 0005 (stable prompt prefix and immutable loop system prompt).

## Problem Statement

Running a Bootstrap graph on `HEAD` (`d1c82db`) keeps the major gains from the earlier graph-efficiency work (-27.8% to -46.6% total tokens vs. `e6e59f8`), but matched 3-trial measurements against `/home/deplague/Projects/log-rotator` show five remaining sources of wasted tokens, LLM turns, and launch/completion latency:

1. **Extra parent turn just to wait**: In `model-dispatched` runs (24,042 median parent tokens across 4 turns), `bootstrap_generate` forces the parent model to spend an extra turn calling `bootstrap_status` with `wait_ms` solely to block until completion (Turn 3: 6,177 tokens, ~$0.00073, ~2.9s).
2. **Bloated, duplicated, and contradictory dispatcher responses**:
   - When automatic cleanup completes alongside `auto_report`, `bootstrap_status` prints `"Use bootstrap_report to read the retained results."` directly above `"Report saved: ..."` and an inline digest—triggering unnecessary extra `bootstrap_report` turns.
   - `bootstrap_status` prints per-node results twice (once in agent states and once in the appended report digest) and repeats identical `write_scope` fallback warnings on every node (~700 chars / ~40% of status text on `log-rotator`).
   - `bootstrap_generate({ dry_run: true })` emits verbose boilerplate (`ownership_contract`, `risk_lanes`, full persona/extension paths) that costs ~942–951 uncached input tokens on the next parent turn.
3. **Wasted GB-scale hashing on oversized checkouts**: Each **Attempt** captures start and completion filesystem snapshots capped at `512 MiB`. On repos with large untracked directories (such as `log-rotator`'s 671 MiB `target/`), both snapshots read and hash up to 512 MiB of file bytes before failing over the limit and recording `write_scope: unknown`.
4. **Redundant worker context and Pi `1.10.0` prompt regression**:
   - Join and downstream **Agent**s retain raw `coms-inbound` transport envelopes (`bootstrap-handoff:...` token, digest, result path) and empty pre-admission `aborted` assistant entries in conversation history right before `bootstrap-attempt-context` presents the accepted handoff summaries.
   - Pi `1.10.0` appends a `<model>...</model>` section to the base prompt, adding ~16–18 tokens per request over `a4198cb`.
5. **Over-eager lazy tool activation on local history**: Session startup checks local run directories without filtering out `cleaned` runs, so any directory containing historical cleaned runs activates all five Bootstrap run tools on Turn 1 instead of staying idle with `bootstrap_generate` alone.

## Solution

Reduce parent LLM turns, uncached input tokens, worker context bloat, and snapshot I/O without breaking backward compatibility, prompt-cache stability, or existing `write-scope` semantics:

1. **Optional blocking wait on `bootstrap_generate`**: Support optional `wait_ms` and `auto_report` on `bootstrap_generate` for **Direct run**s by extracting the shared wait-and-report flow from `bootstrap_status`, eliminating Turn 3 on short synchronous runs.
2. **Clean, deduplicated dispatcher responses**: Fix the `bootstrap_status` auto-cleanup vs. `auto_report` contradiction, eliminate duplicate per-node result digests when agent states already include them, collapse identical per-node `write_scope` reasons into a single run-level note, and condense `dry_run` plan summaries.
3. **Stat-only snapshot size pre-check**: Sum regular-file and symlink byte sizes via metadata traversal before opening or hashing any file content so oversized repos fail fast as `unknown` with identical recorded semantics.
4. **Leaner **Agent** conversation context and `<model>` stripping**: Filter claimed `bootstrap-handoff:` transport envelopes and empty pre-admission `aborted` assistant entries in the **Agent** `context_with_system` hook, and strip `<model>` alongside Pi harness `<docs>`.
5. **Cache-safe lazy activation fix**: Exclude `cleaned` local runs from startup run-tool discovery, and activate run-management tools on the first `bootstrap_generate` call (including `dry_run: true`) so `payload.tools` does not mutate between `dry_run` and launch/wait turns.

## User Stories

### Blocking `bootstrap_generate` and Dispatcher Responses

1. As a parent model launching a quick **Direct run**, I want `bootstrap_generate` to accept an optional `wait_ms` parameter, so that I can launch and receive completed results in a single tool turn without spending Turn 3 calling `bootstrap_status`.
2. As a parent model launching a long or background **Direct run** without `wait_ms`, I want `bootstrap_generate` to return immediately with `"Next: bootstrap_status with wait_ms..."` guidance, so that asynchronous workflows remain unchanged.
3. As a parent model calling `bootstrap_generate` with `wait_ms > 0`, I want `auto_report` to default to `true` (saving the report and returning its summary inline on clean completion), so that I do not need a follow-up `bootstrap_report` call.
4. As a parent model calling `bootstrap_generate` with both `dry_run: true` and `wait_ms`, I want the tool to reject the conflicting parameters with a clear validation error, so that dry-run planning never blocks or triggers unintended side effects.
5. As a parent model calling `bootstrap_generate` with `wait_ms` when launch itself fails before release (`status: "error"`), I want the launch failure returned immediately without waiting or auto-reporting, so that partial resources can be cleaned up right away.
6. As a parent model receiving a completed `bootstrap_status` or waited `bootstrap_generate` response where `on_success` automatic cleanup ran and `auto_report` succeeded, I want the status line to report that the run succeeded, was cleaned up automatically, and where the report was saved, instead of telling me to call `bootstrap_report`.
7. As a parent model reading a completed `bootstrap_status` response where `auto_report` was disabled or failed, I want the status line to still instruct me to call `bootstrap_report` (or retry cleanup if cleanup had errors), so that recovery and manual reporting stay accurate.
8. As a parent model reading a response that already includes per-node results in agent states alongside `auto_report`, I want the inline report summary not to repeat every node's status and summary a second time, while still surfacing report-only metadata (such as node counts, learned constraints, or steering notes when non-empty) and the saved report path.
9. As an operator running a graph on a repository with an oversized untracked directory (such as a Rust `target/` directory), I want identical per-node `write_scope` diagnostic reasons (such as `Snapshot exceeded 536870912 bytes`) printed once at the run level rather than repeated on every **Node**, so that status output stays readable and compact.
10. As a parent model running `bootstrap_generate` with `dry_run: true`, I want the staged plan summary to omit redundant advisory boilerplate, full persona/extension file paths, and empty/verbose policy noise while keeping `plan_id`, topology, deadlines, conflicts, warnings, `read_paths`/`write_paths`, and clipped assignment summaries, so that Turn 2 consumes fewer uncached input tokens.

### Stat-Only Snapshot Pre-Check

11. As an operator launching **Agent**s in a repository larger than the `512 MiB` snapshot limit, I want `write-scope` snapshot capture to perform a metadata-only size pre-pass before opening or SHA-256 hashing any file contents, so that startup and completion do not waste CPU and disk I/O hashing hundreds of megabytes only to discard the snapshot as `unknown`.
12. As a developer relying on `write-scope` safety guarantees, I want the stat-only pre-pass to enforce the same symlink/hardlink/file-count/time boundaries and produce the exact same `Snapshot exceeded <maxBytes> bytes` error and `unknown` status as the full capture, so that security and policy behavior remain identical.
13. As an operator working in a repository within the snapshot byte limit, I want normal byte-exact SHA-256 snapshot capture and diff attribution to run with minimal overhead, so that `write-scope` verification remains accurate.

### Agent Context Hygiene and Prompt Trimming

14. As a join or downstream **Agent** receiving handoffs in `independent` mode, I want claimed `coms-inbound` handoff transport envelopes (carrying raw handoff tokens, digests, and internal result paths) filtered out of my conversation context before provider requests, because `bootstrap-attempt-context` already delivers my accepted handoffs and summaries.
15. As a join **Agent** that woke briefly on a first upstream handoff while waiting for a second dependency, I want empty pre-admission `aborted` assistant message placeholders filtered out of my conversation context alongside claimed transport envelopes, so that dead turn entries do not pollute model input.
16. As a downstream **Agent** or loop **Agent**, I want unclaimed messages, steering notes, normal conversation turns, and post-admission messages preserved untouched in conversation context, so that delivery retries, steering, and multi-turn tool loops work reliably.
17. As an **Agent** launched under Pi `1.10.0`+, I want Pi's `<model>...</model>` prompt section stripped alongside Pi's harness `<docs>` section before sending to the provider, so that system prompt size returns to the pre-1.10.0 baseline without affecting model selection or tool behavior.
18. As a downstream **Agent** with inbound edges, I want `bootstrap_read_input` to remain active and `bootstrap_complete` to keep its uniform parameter schema across **Node**s, so that prompts needing full upstream details, warnings, or next steps never fail due to missing tools or fields.

### Lazy Tool Activation and Cache Stability

19. As a session user working in a directory with historical `cleaned` local runs in `.pi/agent-sessions/`, I want startup discovery to ignore `cleaned` local manifests when checking for open runs, so that idle sessions expose only `bootstrap_generate` instead of loading all five run-management tools unnecessarily.
20. As a parent model running `bootstrap_generate({ dry_run: true })` followed by launching with `{ plan_id }`, I want run-management tools (`bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, `bootstrap_cleanup`) activated on the first `bootstrap_generate` call (including `dry_run: true`), so that `payload.tools` stays invariant across `dry_run`, launch, and wait turns and preserves prompt KV-cache reuse.

### Verification

21. As a maintainer verifying token efficiency changes, I want interleaved benchmark comparisons gated on uncached input + output, turn count, active schema size, and per-turn `cacheRead`, so that code improvements are separated from provider-side cache variance.

## Implementation Decisions

### 1. Dispatcher `bootstrap_generate` `wait_ms` and `auto_report`
- Add optional `wait_ms` (bounded integer `0` to `MAX_WAIT_MS`, matching `bootstrap_status`) and optional `auto_report` boolean to the `bootstrap_generate` parameter schema in the dispatcher extension.
- Reject combining `wait_ms` (`!== undefined`) with `dry_run: true` during parameter validation before staging or launching.
- Extract the post-launch wait, `auto_report` evaluation, terminal-run observation recording, automatic-cleanup formatting, and status response construction from `bootstrap_status` into a shared helper inside the dispatcher extension so `bootstrap_generate` and `bootstrap_status` use one identical implementation.
- When `wait_ms` is provided (`> 0`) and launch succeeds (`manifest.status === "applied"`), invoke the shared wait-and-report helper using `auto_report ?? true` and return the formatted status result (without `"Next: bootstrap_status with wait_ms..."`).
- When launch fails (`manifest.status === "error"`), skip waiting and return the launch failure response immediately.
- When `wait_ms` is omitted or `0`, preserve the existing immediate launch response and `"Next: bootstrap_status with wait_ms..."` guidance (while briefly noting in the `bootstrap_generate` description that `wait_ms` can be passed to wait for completion in the same call).

### 2. Dispatcher Output Hygiene (`bootstrap_status` and `formatPlan`)
- **Auto-cleanup + `auto_report` message alignment**: Update the automatic-cleanup formatter in the reporting module to accept optional `autoReport` context (whether automatic reporting succeeded and its saved path, or whether a report already existed). When `manifest.status === "cleaned"` and automatic reporting succeeded, emit a single clear message stating the run succeeded, was cleaned up automatically, and where the report was saved—do not instruct the model to call `bootstrap_report`. Keep the `"Use bootstrap_report..."` hint only when no inline report was saved.
- **Avoid duplicate node results**: When rendering the inline `autoReport` section in the shared status formatter, omit repeating every node's result lines from `formatReportDigest` when `formatAgentStates` already rendered the full node results in the same response; retain the `Report saved: <path>` line plus any additional report-only metadata (such as `nodeCounts`, `learnedConstraints`, or non-empty `steering` summaries) not already rendered above.
- **Run-level `write_scope` reason deduplication**: In the reporting module's agent-state formatting, when multiple nodes report the exact same `write_scope` status and reason (for example, `write_scope: unknown (before snapshot incomplete (Snapshot exceeded 536870912 bytes)...)`), show a compact per-node badge without repeating the identical parenthetical reason string and emit the shared reason once in a run-level `write_scope` note. Preserve per-node details when nodes have distinct violations or distinct reasons.
- **Condensed `dry_run` plan formatting**: Trim `formatPlan` in the reporting module to omit boilerplate lines (`ownership_contract` prose, redundant full `persona_file` / `coms_extension` paths, and verbose `risk_lanes` dumps when unchanged/untriggered) while preserving the resolved `plan_id`, topology/workspace/timeout summary, deadlines, graph edges, warnings, ownership conflicts, `read_paths`/`write_paths`, decision contracts, and clipped `sub_task`.

### 3. Stat-Only Pre-Check in Snapshot Capture
- In the snapshot module, before opening or reading file contents during directory capture, run a bounded metadata walk (`lstat` + directory traversal) using the same file-count limit, symlink handling, directory cycle/root checks, and time budget to compute `totalStatBytes` (regular file sizes + symlink target UTF-8 byte lengths).
- If the pre-pass exceeds `maxBytes`, `maxFiles`, or `maxTimeMs`, return the exact same error string (e.g., `Snapshot exceeded ${maxBytes} bytes`) immediately without opening or SHA-256 hashing any file.
- If the pre-pass succeeds within budget, proceed with the existing verified read-and-hash pass (keeping TOCTOU `fstat`/re-stat protections intact).

### 4. Agent Context Filtering and `<model>` Stripping
- In the worker extension's `before_agent_start` hook, strip Pi's `<model>...</model>` section alongside the existing Pi harness `<docs>` section removal so `systemPrompt` remains unaffected by Pi's model announcement banner while keeping `systemPrompt` byte-immutable across loop **Attempt**s.
- In the worker extension's `context_with_system` hook (so Pi 1.10+ does not collapse mid-conversation system/tool messages via `restoreSystemMessages()`; safely skipped on Pi older than 1.10), once the **Attempt** is released/admitted, filter out:
  - `coms-inbound` custom messages whose text is a `bootstrap-handoff:` transport envelope (`bootstrap-handoff:<token>:`) for an already-admitted handoff (preserving non-handoff `coms-inbound` messages, steering notes, and any deferred/unclaimed loop handoffs);
  - empty assistant messages with `stopReason === "aborted"` and zero usage/content left over from pre-admission dependency waiting.
- Keep `bootstrap_read_input` active whenever `inbound.length > 0` and keep `bootstrap_complete`'s parameter schema uniform across **Agent** nodes.

### 5. Lazy Tool Activation Fix (`listLocalOnly` + `dry_run`)
- Update startup open-run discovery in the dispatcher extension so `listLocalOnly` manifests with `status === "cleaned"` do not count as open runs (matching the primary `service.store.list` filter). Keep `listLocalOnly` in the session-store module able to return local manifests (or accept an option) without breaking any local inspection semantics.
- Activate the four run-management tools (`bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, `bootstrap_cleanup`) on the first `bootstrap_generate` execution—including `dry_run: true`—before returning the dry-run plan, so subsequent `{ plan_id }` launch and wait turns never mutate `payload.tools`.

## Testing Decisions

Good tests in this codebase assert external behavior through the highest realistic boundary rather than internal helper structure or string-matching internal implementation details:

1. **Dispatcher extension tool seam** (prior art: existing dispatcher tool and activation test suites):
   - Test `bootstrap_generate({ wait_ms })` end-to-end against the fake host/service seam: clean completion returns results + auto-saved report path without `"Next: bootstrap_status..."`, launch failure returns immediately without waiting, and `dry_run: true` + `wait_ms` rejects cleanly.
   - Test `bootstrap_status` formatting for auto-cleaned runs with `auto_report` (no `"Use bootstrap_report..."` contradiction, no duplicate per-node result lines) and multi-node identical `write_scope` warnings (reason emitted once at run level).
   - Test condensed `formatPlan` output retains `plan_id`, conflicts, warnings, and node contracts without redundant boilerplate.
   - Test startup discovery ignores `cleaned` local manifests under `.pi/agent-sessions/` while activating run tools on open local manifests and on the first `bootstrap_generate({ dry_run: true })` call (updating the existing `"dry run stays lean"` test assertion to reflect cache-stable activation).
2. **Snapshot / write-scope seam** (prior art: existing snapshot benchmark and write-scope test suites):
   - Test `captureSnapshot` (and write-scope wrapper) on an oversized fixture exceeding `maxBytes` using the existing `onBeforeRead` / `onReadChunk` instrumentation callbacks, asserting it returns `Snapshot exceeded ... bytes` / `unknown` with zero file opens/reads/hashes.
3. **Agent worker & wire provider-request seam** (prior art: existing worker lifecycle and runtime provider-request test suites):
   - Test the worker `context_with_system` hook with simulated join transcripts containing `bootstrap-handoff:` `coms-inbound` messages, empty `aborted` assistant entries, `bootstrap-attempt-context`, steering notes, and non-handoff `coms-inbound` messages—verifying only claimed transport envelopes and empty pre-admission `aborted` entries are filtered.
   - Test `before_agent_start` / real Pi `before_provider_request` capture verifies `<model>...</model>` is stripped alongside `<docs>` and loop `systemPrompt` remains byte-identical across attempts.
4. **Live token benchmark verification** (prior art: `docs/token-benchmark` rerun methodology):
   - Re-run interleaved `BEFORE`/`HEAD` trials on `/home/deplague/Projects/log-rotator` and verify improvements primarily via **uncached input + output**, parent turn count, active schema characters, and per-turn `cacheRead`.

## Out of Scope

- Editing personal **Persona** definitions (such as setting `context_files: false` in `~/.pi/agent/agents/scout.md`).
- Replacing the LLM `join` **Node** with a **Command node** in the benchmark workloads.
- Changing `write-scope` snapshot semantics to skip `.gitignore`d directories or build artifacts.
- Gating `bootstrap_read_input` off when `inbound.length > 0` or conditionally trimming `bootstrap_complete` optional schema fields per **Node**.
- Changes to `subagent-widget` or factory viewer endpoints.

## Further Notes

- Baseline measurements on `HEAD` (`d1c82db`, Pi `1.10.0`, `hc` `0.1.23`, `openai/gpt-6.1-terra` low thinking):
  - `noop` workers: `2,714` median tokens; `parallel-reads` workers: `11,163`; `reads-plus-join` workers: `14,815`; `model-dispatched` parent: `24,042` across 4 turns (`35,194` e2e); `review-loop` workers: `14,403` with `build#2` hitting `79.6%` cache share and `review#2` hitting `82.0%`.
  - Dispatcher schemas: `12,864` def chars (idle, 1 tool) and `23,588` def chars (all 8 active).
- Updating `dry_run: true` to activate run-management tools will require updating the existing `"dry run stays lean"` assertion in the dispatcher tool test suite.
