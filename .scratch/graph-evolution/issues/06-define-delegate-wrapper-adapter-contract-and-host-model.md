# Define the delegate-wrapper adapter contract, Host model, and governance parity

Type: grilling
Status: resolved
Assignee: scarlet_bean
Blocked by: 01, 03

## Question

Using [Research external harness CLI execution, session, and cancellation contracts](01-research-external-harness-cli-contracts.md) and [Define the shared Node runner abstraction, schema budget, and settlement seam](03-decide-node-runner-abstraction-and-budget-seam.md), define the harness-agnostic delegate-wrapper architecture that allows external local CLI coding harnesses to run as first-class **Nodes** in Bootstrap **Run graphs**:

1. **Adapter contract & canonical term:** Define the clean interface every harness wrapper implements (preflight/capability discovery, invocation & prompt materialization, structured output extraction into `WorkerCompletion`, session-ID capture, token usage extraction, and graceful/forced process-group termination), and choose its canonical name in [`GLOSSARY.md`](../../../GLOSSARY.md).
2. **Execution & Host model:** Should delegate-wrappers run headlessly via a runner daemon similar to [`bootstrap/command-runner.ts`](../../../bootstrap/command-runner.ts), inside a **Host** terminal (`herdr` / `hc`) for live observability, or support headless-by-default with optional Host attachment?
3. **Revisions, handoffs, and context hygiene:** How does a wrapped harness read upstream inputs (`task_input`, `upstream_index`, **Factory knowledge**) without Pi's `bootstrap_read_input` tool, and how should loop revisions work (CLI session resume where supported vs. clean-slate invocation with rejection feedback)?
4. **Governance parity & explicit limits:** Define exact behavior for mechanical **Write scope**, **Risk lanes**, **Direction requests** (can a wrapped harness request human direction, or does it stay non-interactive?), **Steering notes** (between attempts vs. mid-turn), timeout/hang handling on unexpected interactive prompts, and **Settlement**.
5. **Initial reference wrappers:** Confirm **Claude Code** plus which **second CLI harness** (e.g., Codex CLI or Gemini CLI) forms the initial reference set to validate adapter generality.

## Answer

Recorded in [ADR 0015](../../../docs/adr/0015-headless-harness-adapters-for-delegate-nodes.md) and hardened in [`GLOSSARY.md`](../../../GLOSSARY.md) (**Harness adapter**):

1. **Adapter contract & name:** A **Harness adapter** is a pure per-CLI module: static capabilities, preflight, argv/env/prompt-file construction, incremental stream parsing, and result classification (usage, session ID, error class). Spawning, stdio capture, signals, **Execution handle**, Write-scope snapshots, and **Settlement** stay in the shared `node-runner.ts`; an adapter never spawns or kills.
2. **Host model:** Headless-only (`headless_process`) for revision 1, observed through a streamed transcript. Interactive `host_terminal` is deferred behind a `completion_channel` capability (it needs a hook/file completion offer and transcript-scraped telemetry). Permission posture is `scoped` by default; `bypass` is an explicit, definition-recorded, report-flagged opt-in refused for nodes holding push/PR/deploy credentials.
3. **Inputs & revisions:** Brief, constraints, and **Factory knowledge** are rendered inline into the prompt, with `task-input.json`, `upstream-index.json`, and artifact paths written for the harness's own file tools (no MCP shim, no new tool). Revisions default to `clean_slate` with rejection feedback in the prompt; `resumable_session` is a per-node opt-in the adapter must declare (Claude first).
4. **Governance parity:** Mechanical post-attempt **Write scope** stays the only authority (harness flags are defense in depth). `direction_requests: false` (intervention is a plan error; a `closed` **Risk lane** hit settles `blocked`). `steering_notes: true`, between attempts only. Stdin closed, attempt deadline plus a 10-minute default inactivity watchdog, and a stall or interactive prompt settles `failure` with zero revisions. Outcomes come from the terminal payload, never the exit code alone; a decision delegate needs native schema-enforced output. Cancellation is `SIGTERM` with a 4 s grace then `SIGKILL`, under `systemd-run --user --scope` when available, otherwise a descendant scan where a survivor sets `resume_risk: unknown` (fail closed).
5. **Reference wrappers:** **Claude Code** plus **Codex CLI**; Gemini CLI is a documented third-adapter follow-up. Codex CLI `0.177.4` is installed locally (flags confirmed from `--help`; resume stability and usage fields not yet exercised live), so its adapter is built against fixtures first with a live smoke test gated on the binary being present and authenticated.
6. **Config surface & evidence:** `kind: "delegate"` plus one small nested object (`harness`, `model`, `effort`, `permission_posture`, `revision`, `inactivity_s`), never raw argv; richer config via blueprints or `plan_file`. Each attempt writes a full NDJSON transcript file; the `v12` `delegate_evidence` (`version: 1`) records harness/CLI version, session ID, transcript path and SHA-256, normalized usage (`input_tokens` uncached-only; unknown fields `null`), error class, and permission posture.
