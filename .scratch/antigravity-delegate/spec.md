# Run Antigravity CLI as a Delegate node harness

Status: ready-for-agent. Prepared 2026-12-20 from a grill-with-docs session (every recommendation accepted, plus a seam check). Vocabulary follows `GLOSSARY.md` (**Delegate node**, **Harness adapter**, **Node runner**, **Write scope**, **Settlement**, **Execution handle**, **Steering note**, **Factory definition version**, **Factory blueprint**, **Run**, **Attempt**). No new domain term was needed. ADR 0015 gets an edit and no new ADR is written, because the choices below are adapter details that are cheap to reverse.

## Problem Statement

A **Delegate node** can run Claude Code or Codex CLI as its external harness, but not Antigravity CLI (`agy`). The user is signed in to `agy` through a Google AI Pro subscription and wants to hand a **Node** to it from a **Run** or a **Factory definition version**. That would run it on Gemini models, or on the Claude and GPT models `agy` also exposes, billed against the subscription instead of an API key.

Today the only route is to launch `agy` by hand in a terminal, or to wrap it in a **Command node**. Both lose what a Delegate node provides: a preflight before any spend, a governed permission posture, a mechanical **Write scope** check, a stored transcript with usage evidence, review verdicts, revision accounting, and safe cancellation.

ADR 0015 lists "Gemini CLI" as the documented third-adapter follow-up. Gemini CLI is not installed on this machine, and `agy` is the Google harness that is actually present (version 1.6.1, with its state under `~/.gemini/antigravity-cli`).

## Solution

Register Antigravity CLI as a third **Harness adapter** under the harness name `antigravity`, so that `kind: "delegate"` with `harness: "antigravity"` works anywhere Claude and Codex delegates work. A user configures it the same way as the other two. It plans with a capability-aware preflight, runs headless, streams a transcript, settles by the same two-axis **Settlement** rules, and can act as a review or decision delegate.

The adapter replaces the Gemini CLI follow-up in ADR 0015. Everything the shared **Node runner** already does for delegates, such as spawning, process-group handling, Write-scope snapshots, **Execution handle** persistence and evidence storage, stays in the runner. The adapter only declares capabilities, preflights, builds the invocation, parses the stream and classifies the result.

## User Stories

1. As an operator, I want to set `harness: "antigravity"` on a Delegate node, so that a Node runs on my Google AI Pro subscription without an API key.
2. As an operator, I want the planner to reject an unknown harness name with a message listing all registered harnesses, so that a typo is caught before any spend.
3. As an operator, I want planning to fail with a `[configuration]` error when `agy` is not on `PATH`, so that I learn about a missing install before an attempt is reserved.
4. As an operator, I want planning to fail with a `[configuration]` error when `agy` is older than 1.6.1, so that an untested CLI version never runs a Node.
5. As an operator, I want planning to fail with a `[configuration]` error when `agy login --status` reports I am signed out, so that an unauthenticated delegate cannot burn an attempt or a revision.
6. As an operator, I want the preflight to never read, copy or hash any credential file, so that my login stays outside Bootstrap's reach.
7. As an operator, I want the delegate to receive only `PATH` and `HOME` from my environment, so that unrelated secrets (including `GEMINI_API_KEY` and cloud credentials) never reach the harness.
8. As an operator, I want a clear `[configuration]` message when `HOME` is undefined, so that I can tell that case apart from being signed out.
9. As an operator, I want `permission_posture` to default to `scoped`, so that a delegate cannot edit outside the checkout or the session directory unless I opt in.
10. As an operator, I want `scoped` to launch `agy` in accept-edits mode inside its sandbox, with non-workspace access forced off for that session only, so that my saved `agy` settings are never modified and cannot widen the delegate's reach.
11. As an operator, I want the delegate's session directory added to its workspace, so that it can read `task-input.json`, the upstream index and upstream artifacts.
12. As an operator, I want `bypass` to be an explicit per-node opt-in that skips permission prompts, recorded in the **Factory definition version** and flagged as unbounded external effects in reports and the viewer, so that nobody gets it by accident.
13. As an operator, I want `bypass` refused whenever any extra pass-through environment variable is configured, so that a skip-permissions delegate can never also hold extra credentials.
14. As an operator, I want the mechanical **Write scope** check to remain the only authority, so that the harness's own flags are treated as defense in depth.
15. As an operator, I want `agy` always started without the shared local server, so that cancelling a delegate leaves no surviving background process.
16. As an operator, I want no setting that turns the shared server back on, so that process-scope verification cannot be weakened by a config mistake.
17. As an operator, I want `model` passed to `agy` exactly as I wrote it, so that new model names work without a Bootstrap release.
18. As an operator, I want `effort` limited to `none`, `low`, `medium`, `high`, `xhigh` and `max`, so that a bad value fails at planning, not mid-run.
19. As an operator, I want to set both `model` and `effort` when I choose to, with `agy` deciding precedence between a model name that already encodes effort and the `effort` setting, so that Bootstrap does not invent a rule it cannot verify.
20. As an operator, I want a Node's task to be sent to `agy` as one prompt with the brief, constraints and peer context rendered inline, so that the delegate has what a Pi **Agent** would have.
21. As an operator, I want `agy` to read pinned task-input, upstream index and upstream artifacts from the session directory with its own file tools, so that no bridge tool is needed.
22. As an operator, I want the runner to verify task-input, handoff-claim, upstream-index and artifact digests before releasing the harness, so that a tampered input never reaches `agy`.
23. As an operator, I want the full NDJSON stream stored per attempt with its SHA-256 digest, so that an attempt can be audited later.
24. As an operator, I want the `agy` conversation ID, CLI version, normalized token usage, model and permission posture recorded in the delegate evidence, so that I can see what ran and what it cost.
25. As an operator, I want usage the CLI does not report (cache-write tokens) recorded as `null`, so that evidence is never guessed.
26. As an operator, I want a configured model recorded as configured and not as an inferred one, so that evidence reflects what I asked for.
27. As an operator, I want a Node that finishes with a terminal success result and satisfies its Output contract to settle as success, so that normal work completes.
28. As an operator, I want an exit code of 0 to never be enough on its own to settle success, so that a clean exit after an error event cannot pass.
29. As an operator, I want a non-zero exit code to never settle as success, even after a clean terminal event, so that a crash after the last event is not trusted.
30. As an operator, I want authentication, network, rate-limit and configuration failures to settle as `failure` with zero revisions spent, so that infrastructure problems do not consume the review budget.
31. As an operator, I want an unrecognised result status to settle as a `protocol` failure, so that a CLI change fails closed.
32. As an operator, I want a silent `agy`, or one waiting at an unexpected prompt, to be stopped by the inactivity watchdog (default 600 seconds) and settled as a `stall` failure with stall evidence, so that a hung delegate cannot hold a Run forever.
33. As an operator, I want an attempt deadline, if I set one, to stop a harness that is still emitting events, so that a chatty runaway is bounded.
34. As an operator, I want `agy` launched with stdin closed, so that it can never wait on me.
35. As a reviewer, I want an `antigravity` Delegate node to act as a Decision node with native schema-enforced verdicts, so that its approve or reject output is machine-checked.
36. As a reviewer, I want a schema-valid rejecting result to settle as `reject` and spend one revision, so that review loops behave exactly as they do for Claude and Codex delegates.
37. As a reviewer, I want a result that does not match the declared schema to fail the attempt with no revision spent, so that malformed output is not mistaken for a verdict.
38. As an operator, I want declared Output contract fields and artifacts validated and hashed after the attempt, so that a delegate cannot claim files it did not produce.
39. As an operator, I want `required_checks` rejected for an Antigravity delegate at normalization and at publication, so that I find out at planning that delegates have no verification bridge tool.
40. As an operator, I want `revision: "fresh"` to be the default, so that a new revision does not anchor on a failed attempt.
41. As an operator, I want to opt in to `revision: "resume"` for an Antigravity delegate, so that a revision can continue the same `agy` conversation and reuse its context.
42. As an operator, I want `resume` to reuse the conversation ID recorded by the previous attempt, so that the revision continues the right session.
43. As an operator, I want `resume` and decision verdicts available only after the live smoke test has passed for this adapter, so that I never rely on behaviour that was not verified against the real CLI.
44. As an operator, I want to attach file-backed **Steering notes** to an Antigravity delegate between attempts, so that I can guide it as I can Claude and Codex delegates.
45. As an operator, I want a Steering note submitted mid-attempt rejected for a headless delegate, so that the delegate's instructions never change under it.
46. As an operator, I want a delegate that asks a clarifying question to settle with its best attempt or fail per its Output contract, without requesting direction, so that no Run waits on a human it cannot reach.
47. As an operator, I want intervention configured on an Antigravity delegate to be a plan validation error, and a `closed` **Risk lane** hit to settle `blocked`, so that governance matches the other delegates.
48. As an operator, I want an Antigravity delegate to be able to receive a direct Coms handoff, so that it takes part in graphs like the other delegates.
49. As an operator, I want an Antigravity delegate refused as a hierarchical **Parent node**, so that the leaf-only rule holds.
50. As an operator, I want cancelling a Run to stop an `agy` delegate with SIGTERM, a 4-second grace period and then SIGKILL, under a verified cgroup scope when one is available, so that no stray process survives.
51. As an operator, I want a surviving descendant after cancellation to be detected and the node to fail closed with `resume_risk: unknown`, so that Settlement never claims a clean stop it cannot prove.
52. As an operator, I want cancellation never to infer clean settlement from an exit code, so that the evidence is the process state, not a number.
53. As an operator, I want reports and the viewer to show `antigravity` delegates with the same fields as Claude and Codex delegates (harness, posture, usage, error class, transcript link), so that I do not learn a second display.
54. As an operator, I want `v12` manifests and completions to list the delegate runner kind and extension for Antigravity nodes, so that existing tooling reads them without change.
55. As a Factory author, I want to put an `antigravity` Delegate node in a **Factory blueprint** or `plan_file`, so that a Factory can use it.
56. As a Factory author, I want plan-only settings (`args`, `extra_flags`, `passthrough_env`) to stay out of the dispatcher's reach, so that a model cannot widen the invocation.
57. As a Factory author, I want `extra_flags` for Antigravity limited to an explicit allowlist with exact arity, no duplicates, and nothing that the adapter already sets, so that a flag cannot override the posture.
58. As a maintainer, I want the shared Node runner and planner to contain no harness-name switches for Antigravity, so that a fourth harness stays an additive change.
59. As a maintainer, I want the adapter to never spawn or kill processes, so that all spawning, signals and handle persistence remain in one place.
60. As a maintainer, I want a fake `agy` on `PATH` to drive the same end-to-end flow as the Claude and Codex fakes, so that CI runs without the real CLI.
61. As a maintainer, I want a live smoke test that runs only when an opt-in flag is set, `agy` is present and `agy login --status` passes, so that CI skips it and a developer machine can run it.
62. As a maintainer, I want ADR 0015 and the delegate docs to name Antigravity as the third adapter and describe its known limits, so that a reader does not assume it matches Claude or Codex in every detail.
63. As a maintainer, I want known gaps in the scoped posture recorded in the docs as known limits (as for Claude's `--add-dir` and Codex's temp directories), so that nobody believes the harness flags are a sandbox guarantee.

## Implementation Decisions

- **Harness identity.** The harness name is `antigravity` and its binary is `agy`. It joins `claude` and `codex` in the delegate harness set, the static capability registry and the generic harness registry. Nothing else in planning, launch or the Node runner switches on the harness name.
- **Headless only.** It runs as a `headless_process` with a `stdout_stream` completion channel and stdin closed, using `agy`'s print mode with its `stream-json` output format. No Host pane and no interactive mode.
- **Capabilities declared.** `native_schema_output`, `decision_verdicts`, `steering_notes`, `direct_coms_handoff`, `token_telemetry` and `resumable_session` loop revision are all true, `direction_requests` is false, and external effects are `bounded_local`. Local checkout access is `exclusive_or_shared`, as for the other two. The resume and decision-verdict declarations are enabled only after the live smoke test passes against the installed CLI; until then the registry reflects only what was verified.
- **Credentials and preflight.** Planning runs a capability-aware preflight before attempt reservation or spend: the binary is on `PATH`, `agy --version` is at least 1.6.1, and `agy login --status` exits 0. Any failure is `[configuration]`. Authentication is the user's stored Google OAuth login, which lives outside `HOME`, so there is no credential file for the adapter to detect and no environment credential to require. The delegate environment is `PATH` and `HOME` only; `HOME` must be defined. `GEMINI_API_KEY` and all other variables are not copied. Because the sign-in probe is a subprocess call, it joins the existing `--version` probe in the preflight step and runs only at planning time.
- **Permission postures.** `scoped` (default): accept-edits execution mode plus `agy`'s sandbox, with non-workspace access forced off through a per-session settings override (never saved), and the session directory added to the workspace. `bypass`: skip-permissions, refused with any additional `passthrough_env`, and flagged in reports and the viewer as unbounded external effects. The posture is recorded in the **Factory definition version**. The sandbox's real restrictions are verified during implementation and any gap is recorded as a known limit.
- **No shared server.** `agy` is always started with its shared local server disabled. This is fixed in the adapter and is not a configuration setting, so that cancellation and descendant checks cover the whole process tree.
- **Model and effort.** `model` is passed through verbatim with no validation against a model list. `effort` is validated against `none`, `low`, `medium`, `high`, `xhigh` and `max` and passed through. When both are set, both are passed and `agy` decides precedence.
- **Inputs.** The runner renders the brief, constraints and peer context inline into one prompt and writes `task-input.json`, `upstream-index.json` and artifact paths into the session directory, as for the other delegates. Digests are verified before the exec gate releases. No bridge tool and no new dispatcher tool.
- **Revisions.** `fresh` is the default and carries rejection feedback and bounded attempt history in the prompt. `resume` continues the previous attempt's recorded `agy` conversation ID. The conversation ID is read from the stream's first event and stored in the delegate evidence. Whether the system prompt is pinned across a resume is to be established by the live smoke and recorded.
- **Stream parsing and outcome.** The adapter parses incrementally. Events carry an event kind (init, step update, result). The terminal `result` event carries a `status`, the conversation ID, the response text, optional structured output when a schema was given, a duration and usage. Outcomes come only from the terminal event payload together with the exit code, never the exit code alone. Terminal `SUCCESS` with a schema-valid result settles success (or approve or reject for a decision delegate). A non-zero exit never settles success. Authentication, network, rate-limit and configuration errors map to the existing error classes with zero revisions; an unrecognised status, a missing terminal event or an invalid result maps to `protocol`. Exact status values and error shapes for non-success cases are established by capturing real streams during implementation, and are then pinned as fixtures.
- **Native schema output.** A decision delegate, or a Node with a structured Output contract, passes its schema to `agy`'s schema option. `agy` returns a validated structured object on the terminal event, and the existing post-harness contract validation (lengths, counts, artifact paths and hashes) still runs on it.
- **Usage normalization.** The adapter reports `input_tokens` as uncached only, `cached_input_tokens` from the reported cache-read count, `cache_write_tokens` as `null`, and `output_tokens` as reported. Whether `agy`'s `input_tokens` already excludes the cached portion, and whether its `output_tokens` already includes thinking tokens, is established during implementation by a controlled run, and the result is documented. Thinking tokens are not added to a new evidence field, since this keeps the `delegate_evidence` v1 shape unchanged.
- **Config surface.** The nested delegate declaration stays the existing small object (`harness`, `model`, `effort`, `permission_posture`, `revision`, `inactivity_s`). `args`, `extra_flags` and `passthrough_env` remain plan-file or blueprint only. `extra_flags` for this harness accepts only an explicit allowlist, with exact separate-argument arity, no duplicates, and nothing the adapter already emits. The dispatcher stays inside its eight-tool schema ceiling.
- **Shared contract.** The adapter satisfies the existing Node runner adapter contract with no change to it. The shared Node runner, planning module and dispatcher have no Antigravity-specific code. Type unions and error-message lists that name the available harnesses (such as the "must be claude or codex" message) are updated to include the new harness.
- **Evidence.** Delegate evidence version 1 and manifest version 12 are unchanged in shape. `harness` is `antigravity`, and the other fields are populated as for the other adapters.
- **Cancellation.** The shared runner's existing behaviour applies unchanged: SIGTERM, a 4-second grace period, then SIGKILL, under a cgroup scope when available, with a descendant scan and fail-closed `resume_risk: unknown` otherwise.
- **Documentation.** ADR 0015's implementation-status paragraph and its "Consequences" bullet are edited to describe Antigravity in place of the Gemini CLI follow-up. The delegate documentation and release notes name it as the third adapter and list its known limits. `GLOSSARY.md` is unchanged, because its **Harness adapter** entry names no specific CLI.

## Testing Decisions

- A good test here checks external behaviour: what the harness is launched with, what Bootstrap records and settles for a given stream, and what planning accepts or rejects. It does not assert on private helper structure or the exact order of internal calls.
- **Primary seam: launch through the shared runner with a fake `agy` on `PATH`.** The existing end-to-end delegate test gains `antigravity` as a third harness. It covers the argv and environment the harness receives, the scrubbed environment, stream parsing, success and failure classification, error classes, Write-scope outcomes, review verdicts, revision accounting, steering between attempts, cancellation and Settlement.
- **Planning seam.** The existing delegate planning tests cover config validation (invalid `effort`, `required_checks` rejected, `bypass` with `passthrough_env`, hierarchical Parent refusal, intervention, dispatcher-only restrictions) and the preflight against fake binaries (missing, too old, signed out, `HOME` undefined, signed in).
- **Pure adapter fixtures.** An adapter-level test file, shaped like the Claude and Codex ones, feeds captured real `agy` streams (success, structured output, auth failure, rate limit, network failure, an unknown status, a truncated stream, a failure after a clean event) and asserts the classification and usage normalization. Fixtures come from real runs recorded during implementation, not invented shapes.
- **Gated live smoke.** A test shaped like the Codex live smoke reuses the shared resume smoke flow (a real `command` decision gate that rejects the first attempt and approves the second). It runs only when an opt-in flag is set, `agy` is installed and `agy login --status` passes, and otherwise skips with a reason. Its pass is the precondition for declaring resume and decision verdicts.
- Prior art: the Claude and Codex adapter test files, the shared delegate end-to-end test, the delegate planning, runner, reporting and viewer tests, and the Codex live smoke.
- The delegate reporting and viewer tests gain an `antigravity` case, so the display is verified, not assumed.
- The docs tests that guard documentation consistency keep passing with the edited ADR and delegate docs.

## Out of Scope

- A separate Gemini CLI adapter. This one replaces that follow-up.
- Interactive Host-terminal delegates and any hook- or file-based completion channel.
- Using `agy` as a hierarchical **Parent node**.
- API-key or Vertex authentication for `agy`. Only the stored Google OAuth login is supported.
- Reading, detecting or managing `agy`'s credential store.
- OS-level sandboxing beyond what `agy`'s own sandbox provides.
- `agy`'s other surfaces: its web hub, remote agents, remote control, ACP server, plugins and MCP management.
- New dispatcher tools, MCP bridges or CLI shims.
- A new field for thinking-token counts in the delegate evidence.
- Validating `model` names against `agy models`.
- Factory knowledge retrieval for delegates, which remains deferred.

## Further Notes

- Verified facts about `agy` 1.6.1 behind this spec: headless print mode emits NDJSON events (`init`, `step_update`, `result`); the schema option returns a structured object on the terminal event; a conversation can be resumed by ID; usage reports input, output, thinking and cache-read tokens but no cache-write count; the default mode wrote a file headless with stdin closed without prompting; the login survives an empty `HOME` and a scrubbed environment but fails when `HOME` is undefined; `agy login --status` exits 0 when signed in.
- Facts deliberately left to implementation, each to be settled against the real CLI and recorded: whether reported input tokens include cached tokens, whether reported output tokens include thinking tokens, what the sandbox actually restricts, how a resumed conversation behaves (including prompt stability), and the exact status and error shapes for authentication, rate-limit and network failures.
- Implementation is expected to follow the shape of the Codex adapter work (adapter, fake-runner end-to-end coverage, gated live smoke, docs sweep), run directly with `/engineering implement` or split with `/engineering to-tickets` if a smaller grain is wanted.
