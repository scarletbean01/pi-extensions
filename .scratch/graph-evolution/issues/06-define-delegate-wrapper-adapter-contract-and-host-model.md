# Define the delegate-wrapper adapter contract, Host model, and governance parity

Type: grilling
Status: open
Assignee: unassigned
Blocked by: 01, 03

## Question

Using [Research external harness CLI execution, session, and cancellation contracts](01-research-external-harness-cli-contracts.md) and [Define the shared Node runner abstraction, schema budget, and settlement seam](03-decide-node-runner-abstraction-and-budget-seam.md), define the harness-agnostic delegate-wrapper architecture that allows external local CLI coding harnesses to run as first-class **Nodes** in Bootstrap **Run graphs**:

1. **Adapter contract & canonical term:** Define the clean interface every harness wrapper implements (preflight/capability discovery, invocation & prompt materialization, structured output extraction into `WorkerCompletion`, session-ID capture, token usage extraction, and graceful/forced process-group termination), and choose its canonical name in [`GLOSSARY.md`](../../../GLOSSARY.md).
2. **Execution & Host model:** Should delegate-wrappers run headlessly via a runner daemon similar to [`bootstrap/command-runner.ts`](../../../bootstrap/command-runner.ts), inside a **Host** terminal (`herdr` / `hc`) for live observability, or support headless-by-default with optional Host attachment?
3. **Revisions, handoffs, and context hygiene:** How does a wrapped harness read upstream inputs (`task_input`, `upstream_index`, **Factory knowledge**) without Pi's `bootstrap_read_input` tool, and how should loop revisions work (CLI session resume where supported vs. clean-slate invocation with rejection feedback)?
4. **Governance parity & explicit limits:** Define exact behavior for mechanical **Write scope**, **Risk lanes**, **Direction requests** (can a wrapped harness request human direction, or does it stay non-interactive?), **Steering notes** (between attempts vs. mid-turn), timeout/hang handling on unexpected interactive prompts, and **Settlement**.
5. **Initial reference wrappers:** Confirm **Claude Code** plus which **second CLI harness** (e.g., Codex CLI or Gemini CLI) forms the initial reference set to validate adapter generality.
