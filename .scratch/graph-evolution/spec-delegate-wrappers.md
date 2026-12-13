# Delegate nodes: headless external-harness Node runner (Claude Code and Codex CLI)

Status: ready-for-agent. Prepared 2026-12-13 from the resolved decision tickets of the [Graph evolution map](map.md): [Research external harness CLI execution, session, and cancellation contracts](issues/01-research-external-harness-cli-contracts.md#answer), [Define the shared Node runner abstraction, schema budget, and settlement seam](issues/03-decide-node-runner-abstraction-and-budget-seam.md#answer), and [Define the delegate-wrapper adapter contract, Host model, and governance parity](issues/06-define-delegate-wrapper-adapter-contract-and-host-model.md#answer), recorded in [ADR 0010](../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md) and [ADR 0015](../../docs/adr/0015-headless-harness-adapters-for-delegate-nodes.md).

**Prerequisite:** the factory-alignment `P0` build (module split, bounded snapshots, mechanical **Write scope**) must be merged first, and `P2` must have landed its `v10` completion bump and `v14` store bump. This spec's persisted extension (`v12`) sits on top of that numbering. It is independent of the hierarchy and CI/CD tracks except for the shared foundation described below.

## Problem Statement

Operators who run Bootstrap **Run graphs** can only put two kinds of work in a graph: a Pi **Agent** or a deterministic **Command node**. Real teams also use other local coding harnesses, such as Claude Code and Codex CLI, and today those can only be used by hand, outside the graph, which costs the operator in four ways:

1. **No first-class participation.** A harness run cannot be a **Node**, so it cannot sit beside Pi agents in a graph, feed a **Decision node**, join with other nodes, or be a reviewer in a revision loop.
2. **Wrapping it as a Command node fails.** The Command node's environment allowlist strips the harness's own credentials, its output capture truncates a multi-turn event stream, a harness that waits on standard input hangs forever, and its exit code cannot be trusted: a failed run can exit successfully, and a run that finished on a missing credential can still report `success`.
3. **No governance parity.** An external harness run today escapes mechanical **Write scope**, **Risk lanes**, cancellation, and **Settlement**, so a factory cannot trust the run's evidence or know whether the harness's process tree is truly gone.
4. **No comparable telemetry.** Token and cache counts differ in meaning between harnesses (one reports uncached input only, another reports total input including cache), so cache-hit share and cost cannot be compared across them.

## Solution

From the operator's perspective, after this work:

- A plan can contain a **Delegate node** whose runner is a **Harness adapter** for Claude Code or Codex CLI. It declares its harness, model, effort, permission posture, revision mode, and inactivity window in one small nested configuration object. Anything richer comes only from a **Factory blueprint** or plan file, and raw command-line arguments are never settable by the dispatcher's language model.
- A delegate runs **headless**: no terminal pane is opened, no human can type into it, and observability is its recorded transcript, shown by the existing read-only surfaces.
- A delegate receives its brief, constraints, and **Factory knowledge** inline in its prompt, plus files in the session directory for the upstream index, task input, and upstream artifacts that it reads with its own tools. The runner verifies digests. The harness gets read access, never handoff authority.
- A delegate's outcome comes from the terminal event in its output stream, never from its exit code alone. Authentication, network, rate-limit, configuration, and stall problems are `failure` outcomes that spend no revisions; a schema-valid result that rejects the work is a `reject` that spends a revision.
- Revisions start from a **clean slate** by default, carrying rejection feedback and attempt history in the prompt. A node can opt into session resume when its adapter declares support (Claude Code first).
- **Write scope** is enforced mechanically after each attempt exactly as for other nodes; harness sandbox flags are defense in depth only. By default delegates run under a scoped permission posture. Bypassing permissions is an explicit opt-in, recorded in the **Factory definition version**, flagged in reports and the viewer, and refused when the node would carry externally-useful credentials.
- Cancelling or recovering a delegate terminates its process tree with a bounded grace period inside a verifiable scope where available, and **Settlement** fails closed when a descendant may survive.
- Each attempt records a full transcript file and a small, versioned `delegate_evidence` summary with normalized usage, so cache-hit share and token counts are comparable with Pi agents.

## User Stories

### Declaring and validating Delegate nodes

1. As a plan author, I want to declare a node as a Delegate node with a harness, model, and effort, so that I can use Claude Code or Codex CLI as a first-class graph participant.
2. As a plan author, I want a small nested configuration object instead of many top-level fields, so that the dispatcher tool schema stays within its size budget.
3. As a plan author, I want richer configuration (tool allowlists, extra flags) only through a **Factory blueprint** or plan file, so that an LLM cannot inject raw arguments into a harness process.
4. As an operator, I want plan validation to reject a Delegate node that uses `intervention`, so that I never wait on a human request a headless harness cannot make.
5. As an operator, I want plan validation to reject a **Decision node** backed by an adapter without native schema-enforced output, so that a reviewer's verdict is never guessed from prose.
6. As an operator, I want plan validation to reject a Steering-note target or revision mode the adapter does not declare, so that capability mismatches are caught before launch, not mid-run.
7. As an operator, I want a clear validation error naming the adapter capability that is missing, so that I can fix the plan quickly.
8. As an operator, I want Delegate nodes to be leaf-only in revision 1 (they cannot be hierarchical **Parent nodes**), so that composition rules stay simple until the hierarchy track ships.
9. As a plan author, I want a delegate to default to a scoped permission posture, so that I have to choose danger deliberately.

### Permission posture and credentials

10. As a security-conscious operator, I want a delegate's environment to contain only the base allowlist plus the adapter's declared authentication variables, so that unrelated secrets never reach a harness.
11. As an operator, I want a bypass posture to be an explicit per-node opt-in, so that the dangerous setting is never an accident.
12. As an approver of a **Factory definition version**, I want the bypass choice recorded in the definition I approve, so that a human has consented to it.
13. As a reviewer, I want reports and the viewer to flag a bypassed delegate as having unbounded external effects, so that the risk is visible after the fact.
14. As an operator, I want bypass refused for any node configured to pass through push, pull-request, or deploy credentials, so that an unrestricted harness cannot also hold the means to publish.
15. As an operator, I want the scoped posture to map to each harness's own sandbox or allowlist controls (read-only for read-only scopes, workspace-write otherwise), so that the harness is constrained even before the post-hoc check.
16. As a maintainer, I want the mechanical post-attempt check to remain the only authority for **Write scope**, so that a harness flag mistake can never weaken enforcement.

### Invocation, inputs, and handoffs

17. As a delegate, I want my brief, constraints, and **Factory knowledge** rendered inline in my prompt, so that I begin with the same bounded context a Pi agent would.
18. As a delegate, I want the task input, upstream index, and upstream artifact paths written into the session directory and named in my prompt, so that I can read upstream work with my own file tools.
19. As a maintainer, I want the runner to verify input and artifact digests before launch, so that a delegate never runs on tampered inputs.
20. As a maintainer, I want delegates to have read access to inputs but no handoff authority, so that handoff stays governed by the existing offer protocol.
21. As an operator, I want no new dispatcher tool and no MCP bridge for delegates, so that the 8-tool ceiling and the attack surface stay unchanged.
22. As a maintainer, I want standard input closed for headless harnesses, so that a CLI waiting for end-of-input cannot hang a node.

### Revisions and steering

23. As an operator, I want a revision to start a fresh invocation carrying rejection feedback and attempt history by default, so that a delegate does not anchor on a failed attempt.
24. As a cost-conscious operator, I want to opt a node into session resume when its adapter supports it, so that I can reuse the cached prompt prefix for long loops.
25. As a maintainer, I want resume-capable adapters to pin their system prompt across resumes (for Claude Code, the snapshot setting), so that cache stability from the existing prompt-prefix rules is preserved.
26. As a human, I want to submit a **Steering note** to a delegate between attempts, so that I can guide the next try.
27. As a human, I want a **Steering note** submitted against a currently running delegate attempt to be rejected with a clear reason, so that I am never led to believe a headless run was steered mid-turn.
28. As an operator, I want a delegate that tries to ask a clarifying question to end its turn with its best attempt or fail, so that no node waits on an impossible reply.

### Outcomes, verdicts, and error classification

29. As an operator, I want a delegate's outcome derived from the terminal event of its stream, so that a misleading exit code never decides success.
30. As an operator, I want a run that ends on a missing or invalid credential to be a `failure`, even when the harness reports a success subtype with an error flag, so that authentication problems are never mistaken for completed work.
31. As an operator, I want a run whose terminal event reports a failed turn to be a `failure` even when the process exits with code zero, so that protocol health is not mistaken for task success.
32. As an operator, I want authentication, network, rate-limit, and configuration errors to settle as `failure` and spend zero revisions, so that infrastructure trouble never consumes a revision budget.
33. As an operator, I want a schema-valid result that rejects the work to be a `reject` that spends a revision, so that review loops behave like they do for Pi reviewers.
34. As an operator, I want a delegate used as a **Decision node** to emit `approve` or `reject` through native schema-enforced output, so that verdicts are machine-validated.
35. As an operator, I want a **Risk lane** hit of `closed` on a delegate to settle `blocked`, so that nothing proceeds without a human choice a delegate cannot request.
36. As a reviewer, I want the declared **Output contract** and artifact hashing to apply to delegates, so that their products are verifiable like any other node's.

### Hangs, stalls, and cancellation

37. As an operator, I want an inactivity watchdog (default ten minutes, configurable per node) that settles a silent delegate as a `failure`, so that a hung CLI cannot block a run.
38. As an operator, I want a stalled or prompt-blocked delegate to record stall evidence in the existing shape, so that diagnosis uses familiar tooling.
39. As an operator, I want the attempt deadline to apply to delegates, so that a looping harness cannot run indefinitely.
40. As an operator, I want cancellation to send a terminate signal, wait a four-second grace period, then force-kill, so that harnesses can flush their session state.
41. As an operator, I want delegates launched in a verifiable process scope (where the system supports one) so that nested tool and MCP child processes are provably gone after cancellation.
42. As an operator, I want a surviving descendant to set `resume_risk` to unknown and fail **Settlement** closed, so that the checkout is never reused while an unseen process might still write.
43. As an operator, I want clean settlement never inferred from an exit code alone, so that cancelled runs cannot masquerade as safe.
44. As a maintainer, I want delegates' **Execution handles** persisted before the harness starts, so that recovery and settlement work after a crash of Bootstrap itself.

### Observability and evidence

45. As an operator, I want each attempt's full event stream written to a transcript file, so that long multi-turn runs are never truncated by an output-capture cap.
46. As a reviewer, I want the transcript's digest recorded, so that evidence shown in reports can be verified later.
47. As an operator, I want `delegate_evidence` to record the harness, CLI version, session identifier, error class, and permission posture, so that a run is auditable.
48. As a cost analyst, I want usage normalized to uncached input, cached input, cache-write, and output tokens plus model, so that cache-hit share compares across Pi agents, Claude Code, and Codex.
49. As a cost analyst, I want usage a harness does not emit stored as unknown and never guessed, so that numbers are honest.
50. As a cost analyst, I want a model the harness does not report to be recorded as the configured model and marked as configured, so that provenance is clear.
51. As a viewer user, I want a delegate's transcript, posture, and flags surfaced in the existing read-only viewer and widget as a normal node, so that nothing about a delegate needs a special-purpose screen.
52. As a maintainer, I want the new persisted payload sub-versioned and feature-triggered, so that older runs stay readable and this track can ship before or after the other two.

### Reference harnesses and extensibility

53. As an operator, I want Claude Code and Codex CLI supported at launch, so that two different vendors validate the adapter contract.
54. As a maintainer, I want an adapter to be a pure module that never spawns or kills processes, so that lifecycle invariants live once in the shared runner.
55. As a maintainer, I want adapter capabilities declared statically, so that validation and recovery query capabilities rather than switching on harness names.
56. As a future contributor, I want Gemini CLI to be addable as a third adapter without changing the runner, so that the contract is proven general.
57. As a future contributor, I want a `completion_channel` capability in the contract, so that an interactive Host-terminal mode can be added later without rewriting adapters.
58. As a developer without every harness installed, I want adapter tests to run against a scripted fake harness, so that CI never needs network, credentials, or real CLIs.
59. As a developer with a harness installed and authenticated, I want an opt-in live smoke test per harness that skips otherwise, so that real behavior is checked where possible.

## Implementation Decisions

**Foundation (minimal Node runner).** Extract a generic Node runner CLI host from the existing command-node runner and make it the host for every non-Pi kind. It owns spawning, bounded stdio handling, signals, **Execution handle** persistence, per-attempt snapshots and mechanical **Write scope**, atomic outcome claims, handoff delivery, and `WorkerCompletion` writing, and it loads a small adapter per node kind. The Pi worker's lifecycle loop is **not** merged into a shared engine in this spec; that larger refactor from ADR 0010 is separate foundation work, and this spec depends only on the minimal runner extraction. The command node migrates onto the generic host as its first adapter with no behavior or format change.

**Node kind and capabilities.** The closed `NodeKind` set gains `"delegate"`. Runners declare static capabilities: launch mode, local-checkout access, loop revision mode, **Steering note** support, **Direction request** support, token telemetry, decision verdicts, and external effects. Validation, steering, recovery, wake-up, decisions, and reporting consult capabilities, not kind names. Capability-mismatch rules follow ADR 0010: `intervention` or `decision` on an adapter lacking the capability is a plan validation error; a `closed` **Risk lane** hit on a runner that cannot request direction settles `blocked`; a **Steering note** on a runner without steering is rejected at submission.

**Launch mode.** The seam gains `headless_process` alongside the existing Host-terminal mode. Delegates use `headless_process` only. No Host pane is opened. Whether a node is alive is still decided from durable records, never from Host state. The `completion_channel` capability is declared by every adapter (`stdout_stream` for the two reference harnesses) so a later interactive mode can add another channel.

**Harness adapter contract.** An adapter is a pure module: static capabilities; a preflight that checks the binary, version, and credential availability; invocation construction (arguments, environment, prompt materialization, sandbox and permission flags for the node's posture and **Write scope**); incremental stream parsing; and final classification producing outcome, error class, session identifier, and normalized usage. An adapter never spawns, signals, or reaps. Per-harness mappings (Claude: print mode with structured streaming output, schema-enforced results, session identifier and resume with pinned system prompt; Codex: exec mode with JSON events, output schema and last-message file, resume by thread identifier, optional ephemeral sessions) are the adapters' concern and are covered by fixtures plus opt-in live smoke tests.

**Configuration surface.** `kind: "delegate"` plus one nested object with: `harness` (`claude` or `codex`), `model`, `effort`, `permission_posture` (`scoped` default, or `bypass`), `revision` (`fresh` default, or `resume`), and `inactivity_s` (default 600). The dispatcher never sees or sets raw arguments or extra flags. Richer configuration comes from blueprints or plan files. The dispatcher tool count stays at eight; the serialized schema budget is checked by the existing test, and any increase above the current ceiling requires a deliberate, ADR-backed change to the pinned hash. The expected delta fits inside the current headroom.

**Environment and credentials.** A delegate's environment is the runner's base allowlist plus only the variables the adapter declares as its authentication inputs. Any additional pass-through variable is configurable only via a blueprint or plan file. A `bypass` posture is refused at validation when any additional pass-through variable is configured. Ambient credentials in the operator's home directory (credential helpers, agents, tokens) cannot be fully excluded without an operating-system sandbox, which is out of scope; the runner scrubs known token variables and disables interactive git prompting, and the spec records this as a known limit (see Further Notes).

**Permission posture.** `scoped`: the adapter maps the node's **Write scope** and kind to the harness's own controls (read-only for read-only nodes, workspace-write or an equivalent tool allowlist otherwise, external tools and network off where the harness supports it). `bypass`: the adapter uses the harness's permission-bypass option. The posture is frozen into the **Factory definition version** at publication, so a human approves it with the definition, and it is recorded in `delegate_evidence`, reports, and the viewer with an unbounded-external-effects flag when bypassed.

**Inputs.** The runner renders the brief, constraints, and **Factory knowledge** inline into the prompt, in the same bounded form a Pi agent receives, and writes the task input record, the upstream index, and upstream artifact paths into the session directory, naming them in the prompt. Digests are verified by the runner before launch. No bridge tool is added.

**Revisions.** Default is a clean-slate invocation carrying rejection feedback and attempt history in the same shape the Pi worker uses. `resume` is available only when the adapter declares session resume; it reuses the prior session identifier and, for Claude Code, pins the recorded system prompt across resumes. An exited, resumable harness carries no resident local `resume_risk` between attempts.

**Governance.** Mechanical post-attempt **Write scope** observation is authoritative and identical to other nodes. `direction_requests` is false: `intervention` on a delegate is a plan error, and an unavoidable `closed` **Risk lane** settles `blocked`. **Steering notes** are supported between attempts only and appended to the next attempt's prompt. Delegates can be **Decision nodes** only when the adapter declares native schema-enforced output.

**Hangs and classification.** Standard input is closed. The attempt deadline applies. An inactivity watchdog trips when no stream event arrives within the node's window. A stall, unrecognized interactive prompt, or any authentication, network, rate-limit, or configuration error settles as `failure` and spends zero revisions, recording stall evidence in the existing shape. The outcome comes from the terminal stream event and a schema-valid result; the exit code is a corroborating signal only.

**Cancellation and process settlement.** Terminate with a four-second grace period, then force-kill. Where available, launch under a user-level system scope so the control group can be verified empty. Otherwise kill the process group and scan for surviving descendants after exit; any survivor sets `resume_risk` to unknown and fails **Settlement** closed. The runtime cannot claim the subreaper behavior, so that path is not used. Clean settlement is never inferred from an exit code alone. The generic **Execution handle** replaces the command node's process-group-only record and is read by recovery and by the factory settlement module's local-execution axis.

**Evidence and persisted schema.** Each attempt writes the full event stream to a transcript file in the attempt directory (no output-capture cap). A feature-triggered `v12` manifest and completion envelope lists active runner kinds and extension sub-versions, and carries a `delegate_evidence` payload at sub-version 1: harness and CLI version, session identifier, transcript path and digest, normalized usage (uncached input, cached input, cache-write, output tokens, model, with unknown fields null), error class, and permission posture. Readers fail closed on unknown extension sub-versions. Runs at older versions stay unchanged and passively readable. The factory store takes no bump. Normalization rule: input tokens are always stored as uncached input, so cache-hit share is computed identically across harnesses; a model the harness does not report is recorded as the configured model and marked configured; cumulative cost fields are informational only.

**Reporting and surfaces.** Reports, the status tool, the widget, and the read-only viewer treat a delegate as a normal node and add: harness and posture, transcript reference, normalized usage, and the unbounded-effects flag for bypass. They add no new controls.

## Testing Decisions

A good test exercises externally observable behavior (the attempt directory, `WorkerCompletion`, Execution handle, exit behavior, and report output) and never the adapter's internal parsing steps, so that adapters can be refactored freely.

**Primary seam: the Node runner CLI host.** Tests give the runner a worker configuration and a scripted fake harness binary on the executable path. The fake emits scripted event streams in each reference harness's shape and misbehaves on demand. Scenarios: a successful run; a success subtype with an error flag; a clean exit with a failed terminal turn; authentication failure; rate-limit failure; a hung run (watchdog); a harness that waits for standard input (closed stdin); a schema-invalid result; a schema-valid rejecting result; an oversized multi-turn stream (no truncation); nested children that survive terminate (scope or descendant-scan path); a bypass node (flag recorded, refusal when pass-through credentials are configured); clean-slate versus resume across a loop revision; a **Steering note** between attempts; and **Write scope** violations. Prior art: the existing command-node, cancellation, and settlement tests and the fixture chain in the test support directory.

**Secondary seam: plan and manifest validation.** Tests assert that valid delegate plans load and that `intervention`, unsupported decision, unsupported steering or resume, bypass-with-credentials, and non-leaf delegates are rejected with named reasons. Older manifest versions load unchanged, unknown `v12` extension sub-versions fail closed, and the existing tool-budget test enforces the eight-tool ceiling and the schema size and hash.

**Secondary seam: factory settlement.** Tests assert that a delegate's Execution handle drives local-execution settlement: a live or unknown descendant yields `resume_risk` that Operator clearance cannot override, and a verified-empty scope allows settlement. Prior art: the existing settlement tests.

**Adapter parsing** is covered by pure fixture tests of recorded event streams per harness, including usage normalization (uncached versus total input) and null handling. **Live smoke tests** are opt-in per harness, gated on the binary being present and authenticated, and skip otherwise; they check one minimal task end to end, resume where supported, and the observed usage fields. Neither the default suite nor CI requires network, credentials, or real harness binaries. The extension's type-check suite from `P0` must pass.

## Out of Scope

- Interactive Host-terminal delegates and any hook- or file-based completion channel, including transcript-scraped telemetry (kept available through the `completion_channel` capability).
- A third adapter (Gemini CLI) beyond keeping the contract general enough to add it.
- Delegates as hierarchical **Parent nodes** and any cross-track composition rules with CI/CD nodes (leaf-only in revision 1).
- Merging the Pi worker's lifecycle loop into a shared engine (separate foundation work).
- Per-run git worktrees and operating-system sandboxing (`P4`); the runner only avoids single-checkout assumptions that would block them.
- Remote or cloud-API-only harnesses, unattended merging, deploys, or autonomous fixing loops.
- A new dispatcher tool, an MCP bridge, or a custom CLI shim for reading inputs.
- Curated **Factory blueprints** showcasing mixed Pi and external-harness graphs (a follow-up once the contract stabilizes).

## Further Notes

- **Known limit:** without an operating-system sandbox, a bypassed harness can use any credential reachable from the operator's account (credential helpers, agent sockets). Bypass is therefore an explicit, human-approved opt-in, not a contained mode, and the report flags it accordingly.
- **Codex CLI** is installed locally; its help surface confirms the JSON events, output schema, last-message file, sandbox modes, resume, and ephemeral flags. Resume prompt stability, stdin-EOF behavior, and terminal-event usage fields have not been exercised live, so adapter details and the live smoke test should confirm them. Expect to refine the Codex adapter once a live run is made.
- **Build order suggestion:** first a tracer slice that extracts the generic runner, moves the command node onto it with identical behavior, and runs a stub adapter end to end through the primary seam; then the `delegate` kind with validation and the `v12` envelope; then the Claude Code adapter; then the Codex adapter; then cancellation scope and **Settlement** wiring; then reporting and viewer surfaces; then the docs and README sweep.
- Vocabulary: **Delegate node**, **Harness adapter**, **Node runner**, **Execution handle**, **Settlement**, **Write scope**, **Risk lane**, **Steering note**, **Direction request**, and **Factory knowledge** as defined in `GLOSSARY.md`.
