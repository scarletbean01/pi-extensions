# Bootstrap graph topology: high-level spec

Status: draft, decisions resolved 2026-11-18. Scope: a new `graph` topology for `bootstrap_generate` with parallel branches, joins and bounded review/fix loops. This document is the design contract; the [README](bootstrap/README.md) remains the description of shipped behaviour until this is implemented. Vocabulary follows [GLOSSARY.md](GLOSSARY.md). The control-plane choice is recorded in [ADR 0001](docs/adr/0001-agents-drive-graph-execution.md).

Relation to the earlier roadmap (`.scratch/bootstrap-orchestration/`): this spec supersedes tickets 18 (graph execution) and 22 (review and revision). Its parked state replaces ticket 17's lease for loop-body nodes only; collaboration leases stay with ticket 17. Tickets 19–21 (concurrency slots, runtime owner, lazy launch) are untouched and out of scope here. Joins use per-edge handoffs, not the synthesis path of ticket 11.

## 1. Goals and non-goals

Goals

- G1. Express mixed topologies: chains that fan out into parallel agents, which later join and continue as a chain.
- G2. A join node starts only when every inbound branch has delivered an acceptable result, and receives all of them.
- G3. A reviewer can route its result by verdict: forward when approved, back to an earlier node for a fix when not, with a bounded number of revisions.
- G4. Agents inside a loop stay alive between revisions, so a builder keeps its context. Tabs are closed by cleanup once the run is done, automatically when it succeeds.
- G5. Keep the existing guarantees: durable records decide, delivery is not acceptance, no automatic replay of uncertain work, idempotent `request_id`.
- G6. Give the orchestrator a live pseudographic view of the run's graph, built from the same durable status the tools read.

Non-goals (this release)

- No nested or overlapping loops. A node belongs to at most one loop body.
- No LLM-decided routing. Routing reads a validated structured field of a node's result.
- No worktrees or per-node workspaces (`shared_cwd` stays). Declared path ownership remains advisory scheduling, and per-attempt observation is cooperative rather than a filesystem sandbox. Blocking Write scope and active Risk lanes use a physical-checkout admission guard across participating Direct and factory runs; warning-only attempts participate too.
- No automatic replay of a node whose effects are uncertain. No exactly-once side-effect guarantee.
- No quorum/any joins and no dynamic graph changes after launch.
- No central scheduler, runtime owner, concurrency slots or lazy launch: agents drive execution (ADR 0001) and every agent is launched at release, as today.
- No parking outside loops: an agent that is not in a loop body ends after delivery, as today. Keeping finished agents available for questions is a collaboration concern (earlier ticket 17).

## 2. Terms

- **Edge**: a directed dependency `source -> destination` declared by `depends_on`.
- **Join**: a node with more than one inbound edge. **Fan-out**: a node with more than one outbound edge.
- **Decision node**: a node whose result routes the flow (typically a reviewer). **Feedback edge**: the edge a rejecting decision follows back to an earlier node.
- **Loop body**: the nodes on the forward paths from the feedback target to the decision node, inclusive.
- **Attempt**: one execution of a node, `attempt_id = <instance_id>.<n>`. A revision is a new attempt of the same node by the same live agent.
- **Parked**: a loop-body agent that submitted an attempt and stays alive, idle, waiting for either a revision or finalization.
- **Finalization**: the durable record that a parked node can no longer be revised.

"Worker" names only the `worker.ts` module, the code that runs inside each agent.

## 3. Plan model

New value `topology: "graph"`. `chain` and `team` are unchanged and keep their fingerprints. Graphs use the node form, not the legacy `name` form: agent nodes specify `persona` with optional `node_id`; command and delegate nodes require `node_id` without `persona`. `decision` (below) is also accepted in the node form of a `chain`, so the smallest loop is a two-node chain, builder then reviewer, with no join and no fan-out. A chain without `decision` is unchanged.

New per-node fields:

| Field | Meaning |
| --- | --- |
| `depends_on: string[]` | Node IDs this node waits for. Empty or absent: a root, started at release. |
| `join_policy` | `all_success` (default) or `allow_partial`. Combines the per-edge outcomes of a join. Per-edge `dependency_policy` rules from the README still apply. |
| `decision` | Makes this node a decision node, see below. |
| `kind` | `"agent"` (default), `"command"`, or `"delegate"`. Command nodes execute a local executable via `spawn(..., { shell: false })` without starting Pi or a model, recording `command_evidence`. Delegate nodes execute an external local coding harness headlessly through a **Harness adapter** loaded by `node-runner.ts`, recording `delegate_evidence`. |
| `command` | Required only for `kind: "command"`; non-empty executable path or name. |
| `args` | Optional `string[]` `argv` list; top-level field for `kind: "command"` only. |
| `working_directory` | Optional directory inside `project_cwd`; `kind: "command"` only. |
| `delegate` | Required nested configuration for `kind: "delegate"`; see [Delegate declarations](#delegate-declarations). |

Loop-body membership alone decides parking; there is no per-node `keep_alive`.

`decision`:

```json
{ "field": "verdict", "approve": "approve", "reject": "changes_requested",
  "on_reject": "build-a", "max_revisions": 3, "on_exhausted": "needs_attention" }
```

`field` (default `"verdict"`), `approve` (default `"approve"`), and `reject` (default `"changes_requested"`) are optional shorthand defaults; if `output_contract.properties[field]` is omitted, planning auto-merges `required_fields` and `properties[field] = { type: "string", enum: [approve, reject] }`. `agent`, `kind: "command"`, and `kind: "delegate"` (when the adapter declares `native_schema_output`) nodes may declare `decision`; command decision nodes additionally accept optional `reject_exit_codes` (unique integers `1..255`), mapping exit `0` to `approve`, expected non-zero exits to `reject`, and spawn/timeout/signal/unexpected-exit/contradictory-stdout failures to `failure` (no verdict, no revision spent). Approval and expected rejection may route only when any blocking [Write scope gate](#8-cross-cutting-behaviour) passes; a violation or unverified blocking evidence produces no verdict, successor handoff, or revision charge.

Command nodes run under Node 26+ without a Pi session. In chains or teams containing commands, agent assignments must use `persona` and `node_id`; mixed legacy `name` assignments are rejected. A pure-command direct run needs neither the `coms.ts` extension nor a dispatcher model. Factory publication and retained definitions still require `coms.ts` for pure-command plans; see the [command-node prerequisites](bootstrap/README.md#prerequisites).

Run-level: `max_total_attempts` bounds the attempts of all nodes together, so a runaway loop is bounded even with many loops. When omitted it is resolved as described in "Limits and configuration" below. Loop revision limits (`max_revisions`) and run-wide caps belong to the plan, while a **Persona** may declare a **Model ladder** (`models:`) carrying its own per-rung try counts (still capped by `graph.ceilings.maxRevisions` and `max_total_attempts`); see [Model ladders](bootstrap/README.md#model-ladders-models).

Run-level `cleanup`: `on_success` (default for `graph`) or `manual`. See "Finalization and cleanup" in section 6.

Validation (all at plan time, so a dry run reports them):

1. Node IDs exist, are unique, no self-dependency, at most 32 nodes.
2. The graph formed by `depends_on` is acyclic. The feedback edge (`on_reject`) is not part of it.
3. `on_reject` names a strict ancestor of the decision node. A decision node may have no successors (it is then a sink): see the two-node loop below.
4. The decision node's resolved `output_contract` declares `outputs.<field>` as an enum containing the `approve` and `reject` values (either explicit and compatible or auto-merged). `reject_exit_codes` requires verdict support and the `exit_code` completion channel; only the command runner currently qualifies.
5. Loop bodies are disjoint. A node that is in a body cannot be the target of another loop.
6. `max_revisions` is between 1 and 10; when the loop's builder (`on_reject`) has a **Model ladder**, the ladder's total tries (`N`) replace `max_revisions` (`N − 1`), and setting both fails planning (see [Model ladders](bootstrap/README.md#model-ladders-models)). `on_exhausted` is `needs_attention` (default) or `failed`.
7. The resolved `max_revisions` and `max_total_attempts` do not exceed the configured ceilings (see "Limits and configuration").
8. Dry run warns when two nodes that can run in parallel have overlapping `write_paths` (ownership would serialize them). When either node is in a loop body, the warning says that the whole loop serializes with the other node, because a loop body holds its ownership until finalization (section 6).

**Deferred: strictly concentric shared-target loops.** P1 ships separate code blueprints instead of an `implementer → command-decision → agent-decision` graph with both decisions targeting `implementer`. Revisit only when a real blueprint cannot be expressed within the disjoint-loop invariant. A separate ADR and spec would need to address one-loop-per-node, loop-long ownership, revision budgeting, finalization, and the loop badge.

### Delegate declarations

The dispatcher authoring schema and plan normalizer accept `kind: "delegate"` with a node ID, sub-task and nested `delegate` configuration (`harness`, optional `model` and `effort`, `permission_posture`, Claude-only `auth` (`subscription`, the default for new authoring, or `api_key`; a frozen definition without `auth` reads as `api_key`, [ADR 0018](docs/adr/0018-claude-delegates-default-to-subscription-auth.md)), `revision`, `inactivity_s`). Delegates are hierarchy leaves, not Parent nodes. Validation checks direction requests, native schema-enforced verdicts, Steering note eligibility, and resume against static adapter capabilities. `bypass` cannot be paired with additional pass-through environment variables (`bypass_with_passthrough_env`), and `required_checks` is rejected on delegates (`[verification_evidence]`) because delegates have no `bootstrap_verify` tool. Nested `args`, `extra_flags`, and `passthrough_env` are not dispatcher settings; plan-file and retained Factory publication validate adapter-allowed `extra_flags`, raw `args`, and strict-schema-compatible output contracts before any attempt spend (for Codex, user-declared `type: "array"` / `type: "object"` output properties and untyped `required_fields` are rejected). Decision planning gates exit-code mappings on verdict support and the `exit_code` completion channel, structured findings on `structured_review`, and persona fallback on `persona_fallback` for both the reviewer and revision target. Production adapters for `claude` (`bootstrap/delegate-claude.ts`) and `codex` (`bootstrap/delegate-codex.ts`) are registered via the generic registry (`bootstrap/delegate-adapters.ts`); Factory publication freezes delegate configuration including `permission_posture` (with `unbounded_external_effects: true` when `bypass`) inside the retained definition JSON with no SQLite store bump. Runs containing a delegate write the feature-triggered `v12` manifest and completion envelopes (`runner_kinds`, `runner_extensions: { "delegate_evidence": 1 }`) with a v1 `delegate_evidence` payload; unknown extension sub-versions fail closed. Known limits: without an OS sandbox, ambient credentials in the operator's home directory cannot be fully excluded; Claude scoped `workspace-write` passes `--add-dir <session_dir>` (making `<session_dir>` writable outside the checkout snapshot); Codex `workspace-write` leaves `/tmp` and `$TMPDIR` writable outside the checkout snapshot; and opt-in live authenticated smoke tests (`PI_BOOTSTRAP_LIVE_CLAUDE_TEST=1`, `PI_BOOTSTRAP_LIVE_CLAUDE_SUBSCRIPTION_TEST=1`, `PI_BOOTSTRAP_LIVE_CODEX_TEST=1`) are skipped by default (the Codex live smoke was run and recorded — confirming resume, pinned prompt stability, and stdin EOF, while resumed `sandbox_mode`, per-turn vs cumulative usage, live strict-schema server acceptance, retry event sequencing, and `cli_version` remain unverified; Claude live verification remains pending). An opt-in offline stub (`PI_BOOTSTRAP_TEST_DELEGATE=1` with `bootstrap-fake-delegate` on `PATH`) remains available for deterministic tests.

### Limits and configuration

`max_revisions` (per loop) and `max_total_attempts` (per run) are resolved per value, first one set wins:

1. The request: `decision.max_revisions` on the node, `max_total_attempts` on the run.
2. `<project>/.pi/bootstrap.json`.
3. The global `bootstrap.json` (`~/.pi/agent/bootstrap.json`, or `$PI_CODING_AGENT_DIR/bootstrap.json`).
4. Built-in: `max_revisions` 3; `max_total_attempts` covers the worst case. A standalone node contributes its ladder tries (one for `model:`). In a loop with `R` builder passes, all members contribute `R` attempts, and each non-builder adds its own ladder tries minus one. `R` includes a planned fallback pass and otherwise comes from the builder's ladder or `max_revisions + 1`.

`bootstrap.json` gains an optional `graph` block. Defaults fill values a request omits. Ceilings are operator limits that a request cannot exceed:

```json
{ "graph": { "defaults": { "maxRevisions": 3, "maxTotalAttempts": 24 },
             "ceilings": { "maxRevisions": 5, "maxTotalAttempts": 40 } } }
```

Rules:

- Both files and the whole block are optional. A missing file contributes nothing.
- The block is validated like `modelAliases`: a malformed file, a non-integer or non-positive value, or a default above its own ceiling stops planning, and the error names the file and key, even if the plan would not use the value.
- Project and global entries merge field by field (unlike model aliases, which the project replaces as a whole): a project can set only `maxRevisions` and still inherit the global ceiling. For a ceiling, the lower of the project and global values applies, so a project cannot raise an operator's global limit. The effective `ceilings.maxRevisions` also caps **Model ladders** (`models:`), counting `N` tries as `N − 1` revisions (never trimmed); see [Model ladders](bootstrap/README.md#model-ladders-models).
- A request that exceeds a ceiling fails at planning, never silently clamped.
- The dry run shows each resolved value and where it came from (request, project, global or built-in).
- The resolved values are recorded in the manifest and in each decision node's configuration. Editing `bootstrap.json` later never changes a running run, and reusing a `request_id` compares the resolved plan, so a changed default or ceiling that changes a resolved value is a different plan.

Example (two parallel chains, review loops, then a merger):

```json
{ "topology": "graph", "task": "...", "project_cwd": "/abs", "agents": [
  { "node_id": "scout-a", "persona": "scout", "sub_task": "..." },
  { "node_id": "scout-b", "persona": "scout", "sub_task": "..." },
  { "node_id": "build-a", "persona": "implementer", "depends_on": ["scout-a"], "sub_task": "..." },
  { "node_id": "build-b", "persona": "implementer", "depends_on": ["scout-b"], "sub_task": "..." },
  { "node_id": "review-a", "persona": "reviewer", "depends_on": ["build-a"], "sub_task": "...",
    "output_contract": { "required_fields": ["verdict"], "properties": { "verdict": { "type": "string", "enum": ["approve", "changes_requested"] } } },
    "decision": { "field": "verdict", "approve": "approve", "reject": "changes_requested", "on_reject": "build-a", "max_revisions": 3 } },
  { "node_id": "review-b", "persona": "reviewer", "depends_on": ["build-b"], "sub_task": "...",
    "output_contract": { "required_fields": ["verdict"], "properties": { "verdict": { "type": "string", "enum": ["approve", "changes_requested"] } } },
    "decision": { "field": "verdict", "approve": "approve", "reject": "changes_requested", "on_reject": "build-b", "max_revisions": 3 } },
  { "node_id": "merge", "persona": "integrator", "depends_on": ["review-a", "review-b"], "sub_task": "..." },
  { "node_id": "next", "persona": "...", "depends_on": ["merge"], "sub_task": "..." }
] }
```

Which upstream findings each builder receives is the plan author's choice, expressed with `depends_on`; the engine has no opinion.

Minimal loop (two nodes, the reviewer is the sink):

```json
{ "topology": "chain", "task": "...", "project_cwd": "/abs", "agents": [
  { "node_id": "build", "persona": "implementer", "sub_task": "...", "required_checks": ["tests"] },
  { "node_id": "review", "persona": "reviewer", "sub_task": "...",
    "output_contract": { "required_fields": ["verdict"], "properties": { "verdict": { "type": "string", "enum": ["approve", "changes_requested"] } } },
    "decision": { "field": "verdict", "approve": "approve", "reject": "changes_requested", "on_reject": "build", "max_revisions": 3 } }
] }
```

`approve` completes the run. `changes_requested` re-runs `build` as attempt 2, then `review` as attempt 2, on the same two agents. After the revisions are used up, `review` ends as `needs_attention`. The derived `max_total_attempts` is 2 + 2 × `max_revisions` (8 here). Both nodes are loop-body nodes, so both stay parked between revisions.

## 4. Execution model

Agents drive execution, as chains do today (ADR 0001): each agent watches its own inbound edges, claims its own inputs and delivers its own outputs. There is no scheduler. The dispatcher only renders the widget and runs the automatic-cleanup watcher.

The static graph may contain a loop, but execution is acyclic over `(node, attempt)` pairs: a revision is a new attempt that depends on the previous decision.

Edge states, per edge and per attempt of its source:

- `pending`: the source has not produced a verdict for this edge.
- `fired`: the source's accepted result routes along this edge (a normal edge after the source's acceptable outcome; a forward edge of a decision node after `approve`).
- `dead`: the edge can never fire (source failed, blocked, skipped or cancelled; revisions or the run budget exhausted; feedback edge undeliverable; loop settled without approval).

Edge state is derived, not stored. One pure function, `edgeState(records, edge, attempt)`, computes it from records that already exist: the source attempt's result, the decision verdict, finalize records and handoff claims. Agents, `bootstrap_status`, the widget, recovery and the cleanup watcher all use it, so no actor has to be alive to mark an edge `dead`.

Node execution states keep the README set, plus `parked`: a loop-body attempt was submitted and the node may still be revised. `parked` is not terminal and does not make the run `incomplete` once every loop that could revive it has settled. A node reaches its terminal state when it finalizes.

Join admission: a join agent is admitted once, when every inbound edge is `fired` and each edge passes the existing `decideAdmission` (policy and required-check evidence). If any edge is `dead`, the join is `blocked` (or admitted under `allow_partial` for a partial source), with causes inherited from all dead edges. If an edge is `pending` or its source is `needs_attention`, the join waits. Admission is recorded by the join agent's single exclusive claim (section 7); it is the only new stored record joins need.

## 5. Revisions (feedback loops)

1. The decision node completes with `outputs.<field>`. `bootstrap_complete` reads it from the already validated result and routes it; the model never chooses the route.
2. Routing applies only to a decision result with status `success`. A `partial` or `failure` decision result keeps its status, starts no revision and uses up no revision budget; the loop settles, the body is finalized and the forward edges are `dead`.
3. `approve`: forward edges fire; the body nodes finalize. A decision node with no forward edges is a sink: its approval completes the run, and with `cleanup: on_success` the run is then cleaned up.
4. `reject` with revisions left: the feedback edge fires. Every node of the loop body is re-run in dependency order as attempt n+1 (builder first, then anything between builder and reviewer, then the reviewer), so no stale result or evidence ever feeds the next decision. Nodes outside the body are untouched, including the other parallel chain.
5. The re-activated builder receives a bounded handoff: the decision's findings plus references to the durable previous results (`bootstrap_read_input` retrieves the full text). Its original assignment and brief are unchanged. The decision node's attempt n+1 input also references its own previous verdicts and findings, so it can check whether they were addressed even after its context has been compacted.
6. `reject` with no revisions left: if the loop declares `decision.fallback`, the fallback persona runs first (with its own ladder, if any). Once no fallback remains (or none is declared), the decision node ends in `on_exhausted` (`needs_attention` by default, `failed` on request). Its forward edges become `dead`, so joins that depend on it are blocked with a cause naming the exhausted loop.
7. `reject` with loop revisions left but no run attempts left (the next attempts would exceed `max_total_attempts`): the decision node goes straight to `on_exhausted` without launching `decision.fallback`, with forward edges `dead` and a cause naming the run's attempt budget rather than the loop's.
8. A loop-body node that fails during a revision (for example the builder's attempt 2 returns `failure`): if that node has a **Model ladder** with tries left, it is retried or moves up a rung (and a ladder builder whose ladder is exhausted triggers `decision.fallback` when declared). Otherwise, the loop settles at once: the decision node's attempt n+1 ends `blocked`, with the failed attempt as its cause, as a chain successor of a failed node does. Its forward edges are `dead`, it writes the finalize records for the body, and no further revision is spent.
9. Counters (`revision` per loop, attempts per run) are durable, so a restarted agent or dispatcher cannot reset them. `max_total_attempts` is enforced at admission.

Command loop members follow the same admission and revision rules in direct runs and factory runs. Each attempt uses and verifies the immutable attempt-1 `BOOTSTRAP_TASK_INPUT_PATH` (a legacy direct-run record without the file can continue if learned constraints are off). For a graph revision target, `BOOTSTRAP_PREDECESSOR_PATHS` contains the rejecting reviewer's result in addition to declared inbound results. A graph join command downstream of a different, finalized loop receives the finalized attempt's result there even on attempt 1. Waiting command nodes honour dispatcher dispositions and unresolved upstream loop finalization, human waits, and ownership waits. If a dependency cannot admit the command, it can settle `blocked` without spawning.

Once delivery settles, a command loop member parks on its Coms endpoint; it exits when finalized or terminated. On restart it restores the latest attempt and scans for durable offers, including pending revision offers if it can re-park. If its saved result is still undelivered, a command runner exits instead of staying alive and refreshing delivery as an agent worker does. Neither replays an already claimed or spawned attempt without a result. For delivery fallback and Host readiness metadata, see the [Host contract](bootstrap/HOST.md#agent-tools-and-mode-gating).

## 6. Agent lifecycle for parked nodes

```
waiting -> running -> submitted(n) -> parked -+-> revision handoff -> running(n+1)
                                              +-> finalized -> exit
```

- After persisting and delivering attempt n, a loop-body agent does not call `ctx.shutdown()`. It resets its per-attempt flags and idles. Today `worker.ts` sets `completed` and shuts down after delivery (`bootstrap_complete`); agents outside a loop keep that behaviour.
- The tool admission guard becomes attempt-aware: no task tools while parked, full tools once a revision handoff is admitted. `bootstrap_read_input` activation (including root nodes when pinned `.pi/factory-knowledge/` is non-empty, serving `kind: "knowledge"` only from `<session_dir>/factory-knowledge/` with no shard text in `systemPrompt`) is constant for the whole run, so `systemPrompt` and active tools stay byte-identical across parked revisions (see [Host contract](bootstrap/HOST.md#agent-tools-and-mode-gating)).
- Ownership: a loop-body node holds its `write_paths` ownership from its first admission until finalization, across parked periods, so no overlapping writer can start between two revisions and then be overwritten. Separately, when Risk lanes are active, loop members run in dependency order with non-overlapping observation windows and share their physical-checkout guard without re-acquiring a conflicting loop hold (preventing self-deadlock, with outside ownership prerequisites resolved first), excluding outside participating work from the cumulative loop baseline across parked periods, revisions, and human waits through finalization; this applies even without `write_paths`, while per-attempt Write scope checks remain separate.
- A revision handoff is validated like any handoff: offer, exclusive claim, run token, sender session, digest, contracts, evidence. A duplicate notification is a harmless replay.
- Finalization is a durable state record, separate from ending the process (see "Finalization and cleanup" below). An agent does not need to exit when its loop settles.
- A parked agent that dies: its saved results stay valid, but a revision cannot be delivered. The feedback edge is `dead`, the decision node becomes `needs_attention`, and nothing is replayed. This follows the existing rule for a claimed attempt with no result.
- Tabs are closed by cleanup (below). No operation creates a tab after release.

### Finalization and cleanup

On Herdr, closing a tab ends the Pi process running in it because Herdr attaches the pane's process to the tab. Cleanup therefore needs no separate kill step, and a parked agent needs no acknowledgement before its tab is closed, because it has nothing in flight (its results are durable, and finalization releases its ownership). See the [Host contract](bootstrap/HOST.md) for backend cleanup semantics.

Finalization (state)

- `<instance>.finalize.json` (version 1) records that a node can no longer be revised. It resolves `parked`: the node's execution state becomes that of its latest attempt (`succeeded`, `partial` or `failed`), with a `finalized` marker, and the node's ownership is released. This is what lets the run outcome become terminal while idle agents are still alive.
- Written by the decision node for every loop-body node when the loop settles (approve, exhausted, budget spent, decision not `success`, body node failed, cancelled), or by cleanup (`finalized_by: "dispatcher"`) for any node still parked.
- Published exclusively (`link(2)`) and raced against a revision claim: exactly one wins. If the claim wins, the node is running and a finalize request for it is refused (cleanup then treats the node as running). If the finalize record wins, a late revision handoff is rejected ("node finalized") and the decision node's feedback edge becomes `dead`.
- Idempotent: a retried cleanup finds the record and proceeds.

Ending the process

- An agent may exit by itself once finalized, but nothing depends on it; for the first version, settled agents idle until their tab is closed.
- A Pi Agent that settles without a result after a confirmed connection, authentication, or quota error records a [model failure cause](bootstrap/README.md#execution-outcomes-and-dependency-policies). On a single-model node this is diagnostic only; on a **Model ladder** node it skips the rest of that rung immediately without counting as an unsuccessful try (see [Model ladders](bootstrap/README.md#model-ladders-models)).
- The `session_shutdown` handler in `worker.ts` already returns without recording anything when the agent is `completed`. A parked agent must count as completed there, so that closing its tab writes no failure. An agent that is running when its tab closes ends as `needs_attention` as today (the shutdown hook records the error if it runs; otherwise the missing heartbeat is diagnosed as exited). Nothing is replayed.

Automatic cleanup

- `cleanup: "on_success"` is the default for `graph`; `manual` keeps today's behaviour (the orchestrator calls `bootstrap_cleanup`). `chain` and `team` default to `manual`.
- Trigger: the run outcome is `succeeded` (every node succeeded, no `needs_attention`, every loop settled), and the run has settled: every node has a durable result with a final delivery state on every outbound edge, and either its agent has exited or `cleanup_settle_ms` (default 3000) has passed since the last result. The settle rule covers the window in `bootstrap_complete` between persisting a result and finishing its delivery bookkeeping, so an agent is never closed mid-write.
- Action: identical to `bootstrap_cleanup` with no selectors. All owned tabs and agents are closed and the run becomes `cleaned`. Session files and reports are retained (automatic cleanup never uses `delete_session_files`), so `bootstrap_report` still works afterwards. The manifest records `cleanup_trigger: "auto"` and the time.
- Not triggered by any other outcome. A `failed`, `blocked`, `partial`, `cancelled`, `skipped` or `needs_attention` run keeps its tabs for inspection and recovery, and is cleaned up manually.
- Evaluated by a watcher in the dispatcher (the same poller as the widget, which runs even when no widget is shown) and lazily by every `bootstrap_status` and `/boot <task_id>` read, so a missed trigger is caught. It runs under the run lock and is idempotent: with several evaluators, exactly one performs the cleanup.
- Visible to the orchestrator: the model-facing text of `bootstrap_status` says the run succeeded and was cleaned up automatically and points to `bootstrap_report` (or appends the digest directly when `auto_report` runs on a blocking `bootstrap_status(wait_ms > 0)` call, which also waits out `cleanup_settle_ms` bounded by `wait_ms`). The watcher also sends a `bootstrap-cleanup` follow-up message (as `subagent-widget.ts` does for `subagent-result`), because tool `details` only feed the UI; once `bootstrap_status` or `bootstrap_report` has observed a terminal status for that run in the current dispatcher session, `triggerTurn: true` is suppressed on that follow-up while remaining active for unobserved runs.
- Failure: cleanup errors are retained with recovery data, status shows them, and `bootstrap_cleanup` retries.
- Limitation: if the dispatcher session ends before the run succeeds, nothing is watching. The next `bootstrap_status` or `/boot` read, or `/bootgraph <task_id>` re-arming the watcher, completes the cleanup.

## 7. Handoffs and records

- Handoffs are per edge and per attempt. The handoff ID formula (run, source attempt, destination node, destination attempt, input digest) already supports this and is unchanged.
- Offer, claim, rejection and recovery records are scoped by destination attempt and source. Attempt scoping and its file names are fixed in stage 1 (loops) and the per-source scoping in stage 2 (joins).
- Record naming is chosen at plan time and never changes during a run. In a plan with any `decision`, every node uses attempt- and source-scoped names from attempt 1. A plan without a decision keeps today's names exactly (`<dest>.handoff-offer.json`, `<dest>.handoff.json`, `<instance>.result.json`). Nothing is ever renamed.
- Fan-out delivery state is tracked per outbound edge. A retried `bootstrap_complete` re-sends only the edges not yet delivered, from the saved result, and never re-runs the task. `bootstrap_recover` judges each edge on its own with the existing verdicts.
- Both workers and command runners scan unclaimed durable offers when crossing the release barrier, including after a restart. A fast root command's notification may arrive before the successor is released; the persisted offer still goes through normal verification and claim after release.
- A join's acceptance is one exclusive record that lists the claimed inbound handoff IDs, so two parents finishing together cannot start the join twice.
- Results are attempt-scoped (`<instance>.<n>.result.json`) with a pointer to the latest; `upstream-index.json` records every attempt, keyed by node and attempt.
- All new records carry versions with versioned readers. An unsupported version is reported and left untouched.

## 8. Cross-cutting behaviour

- **Evidence**: required checks are judged per attempt and per inbound edge. A revision invalidates its predecessors' evidence through the existing staleness rules.
- **Ownership & Write scope observation**: Known overlapping declared writers retain deterministic plan-order ownership; when exclusivity is unnecessary, parallel branches with disjoint `write_paths` run together. A loop body holds declared ownership until finalization (section 6). Every Agent and Command Attempt also captures before/after snapshots (`bootstrap/snapshot.ts`) and observes net project-relative changes against `write_paths` (`warning_only` by default). The existing `explicit -> project -> global -> built-in` precedence resolves Direct-run mode at launch and freezes a Factory version's selected mode at publication. Bundled Factory blueprint templates (`/factory publish --template <name>`: `review-droid`, `code-droid-fast`, and `code-droid-verified`) carry inline `personas`, freeze `write_scope_mode: "blocking"` without SQLite/manifest bumps or loop-engine changes (disjoint **Loop bodies** remain unchanged and concentric shared-target loops remain deferred), ship no **Risk lane** globs, and declare empty `write_paths: []` on read-only fan-out/planner/reviewer/join/auditor/command nodes (in `code-droid-fast` and `code-droid-verified`, shared upstream `test-author` owns `test/**` strictly disjoint from `implementer` (`src/**`) ahead of the read-only `acceptance-auditor` terminal sink, with no re-entry edge to `test-author`: `code-droid-fast` uses a pre-build `node:test` failure gate and zero-token `verify-cmd` command decision loop, while `code-droid-verified` uses `scout` → `planner` [structured subgoals/acceptance map + optional pre-edit **Direction request**] → `test-author` → `implementer` [with agent-recorded `required_checks` (`tests`, `typecheck` via `bootstrap_verify` with v3 freshness rather than a command gate, so unsatisfiable checks settle `failed` on attempt 1 while reviewer rejections exhaust to `needs_attention`) gating `reviewer` admission via existing `upstreamRequiredChecks` / `verifyEvidence`] → `reviewer` [carrying lane approval depth] → `acceptance-auditor`; shell-capable scratchpad probing such as `review-droid`'s `mutation-probe-reviewer` relies on snapshot Write scope plus Persona instruction, not a filesystem sandbox). At Factory launch, live operator policy may strengthen but never weaken the published mode; the effective mode stays bound across revisions and recovery, and queued inputs retain their bound version. In `blocking` mode, a complete attributable violation fails the Attempt and incomplete or non-attributable evidence is `unverified`, so it cannot authorize success. The durable assessment records the Node, Attempt, offending paths, and allowed scope; the failed result blocks dependents and settles review loops under existing failure rules, without a Decision reject verdict, revision reservation or budget use, successor handoff, or file rollback (ADR 0007 remains unchanged). Ordinary actionable test rejections retain the existing verdict, reservation, and handoff path. Warning-only observations do not alter outcomes. Renames affect source and destination, symlink paths never authorize their targets, omitted/empty `write_paths` permit no net change, and `read_paths`/`required_artifact_paths`/`output_contract` never grant writes. Separately, each Attempt in both Direct and factory runs joins checkout-observation admission keyed by the physical directory identity. Agents and Commands participate even without `write_paths`; warning-only Attempts participate in shared mode. Blocking Write scope or active Risk lanes requests an exclusive observation window, preventing other participating work from overlapping on that checkout; other physical checkouts remain independent. Risk-lane loops run members in dependency order with non-overlapping windows without re-acquiring a conflicting hold (preventing self-deadlock) and retain their guard across parked periods, revisions, human waits, and worker exits until verified finalization or cleanup, keeping outside work out of the cumulative loop baseline while per-attempt Write scope checks stay separate. This is cooperation among participating runs, not a filesystem sandbox: manual edits and non-participating processes may interfere. Overlapping warning-only windows are not serialized, but their evidence is unknown scope, not node blame. Loss of a valid guard also reports unknown scope and applies the Risk-lane unknown-scope floor. The guard uses existing admission and recovery and adds no dispatcher scheduler, SQLite schema, or run-manifest version bump. Incomplete snapshots alone do not keep a checkout held once execution stops; a writer that may survive retains its hold in `needs_attention` until existing recovery establishes it stopped. Checkout admission waits have no fixed deadline, are cancellable, and do not consume an Attempt's task-deadline clock. A wait/cancel error names the holder's `run_id`, `node_id`, and `instance_id` plus the registry file. Registry JSON lives at `~/.pi/agent/bootstrap-checkout-observation/<sha256(dev:ino)>.json`, keyed by physical checkout. Settle the named run and use verified `bootstrap_cleanup`; if session/config is unavailable, cancel/stop all Bootstrap runs on that checkout (including waiters), verify the recorded owner PID/start time and process group are gone, then atomically remove only the stale entry while no admissions are active and preserve other leases. Agent tool subprocesses are not separately tracked as process groups, matching existing Agent liveness; verify child writers before manual clearance.
- **Cancel**: node cancellation propagates through the dependency graph and the loop body, parked agents included. `force_close` behaves as today.
- **`fail_fast`**: a failure cancels every unfinished node, including parked ones.
- **Timeouts**: `task_timeout_ms` applies per attempt. A join's dependency wait is measured from the latest useful progress across all upstream nodes. A parked node's wait follows its decision node's progress. Parked agents are never diagnosed as stalled.
- **Recovery**: `bootstrap_recover` inspects every edge and every attempt. It re-sends only a handoff that was demonstrably never claimed, and never reconstructs results.
- **Idempotency**: graph plans get a new fingerprint version. The same plan and `request_id` returns the original run; a changed plan is rejected.

## 9. Observability

- `bootstrap_generate` dry run shows nodes, edges, joins, loop bodies, revision limits and the parallelism warnings from section 3.
- `bootstrap_status` shows per-node attempt ("attempt 2/3"), parked/finalized, per-edge state and, for a join, which inbound edges are still pending or dead.
- The run outcome keeps the README precedence. A parked node counts as unsettled until its loop settles.
- `bootstrap_report` lists every attempt of looped nodes, the verdict history and the causes of any blocked join.

### Orchestrator widget

After a successful non-dry `bootstrap_generate`, the dispatcher session shows a live widget with the run's graph in box-drawing characters. It follows the pattern of `subagent-widget.ts`: `ctx.ui.setWidget(key, factory)` with a `Container`, `Text` and `DynamicBorder`, a timer that refreshes it, and cleanup on `session_start`.

Behaviour

- One widget per run, key `bootstrap-<task_id>`. `bootstrap_generate` stores the tool's `ctx` and registers the widget when the launch succeeds. A failed launch shows no widget.
- Data comes from the same synchronous durable-file read as `bootstrap_status` (`service.status`). Agents are separate Pi processes, so there is no event stream. The widget polls about every 2 seconds with an `unref`'d timer and stops polling once the run outcome is terminal. The last frame stays until cleared.
- Commands (mirroring `/sub` and `/subclear`): `/bootgraph <task_id>` attaches or re-attaches a widget to any run, which works after `/reload` because state lives in files; `/bootgraph clear` removes all bootstrap widgets. `session_start` clears them.
- The widget is registered only in the dispatcher, never in agent sessions. Without a TUI (print or RPC mode) `setWidget` may do nothing; the call is wrapped in a try/catch and skipped silently.
- The widget itself is read-only: it never writes records and never affects a run. The poller it shares with automatic cleanup is the only part that can act (see "Finalization and cleanup"). After an automatic cleanup the last frame shows the run as succeeded and cleaned, polling stops, and the widget stays until cleared.

Rendering

- The pure function `renderGraph(model, width, theme)` lays nodes out left to right by longest dependency path, with parallel chains as lanes. The extended horizontal layout uses pass-through lanes for skip edges, barycenter and adjacent-swap ordering with sparse rows for planar fan-outs, and per-edge gap columns for general `m×n` joins. In this layout `┼` is strictly a crossing. Legacy dense layouts keep `┼` forks in 4-way stars and some right-to-left merges (`└───┐` skews, as in Sample C). This applies to dense tiers (a) and (b), including partial verdict drops. With compacted gaps, these shapes route through the extended layout.
- Horizontal tiers are (a) full labels, verdicts, and ladder details, (a2) drop ladder details before verdicts, gaps, or node names, (b) progressive per-node verdict dropping (non-decision-adjacent and longest verdicts first, keeping `↺ n/m`), (c) narrower gaps, and (d) proportional label truncation with graph-wide disambiguation. Tier (d) keeps the glyph, whole graphemes and ANSI colour, with a floor of 7–8 label columns including `…` for labels at least 10 columns long, raised when needed to distinguish labels. When dense drawing cannot fit or fails its applicable height checks, the renderer tries the extended layout with the same tiers before falling back to vertical. Layout is deterministic.
- Node glyph and colour follow execution state: `◌` pending or waiting, `●` running (with elapsed time), `✓` succeeded, `◐` partial, `✗` failed, `⊘` blocked, `!` needs attention, `⏸` parked.
- Edge style follows edge state (from `edgeState`): solid `──▶` fired, dim `╌╌▶` pending, a marked cut `─✗▶` before the destination arrow for dead edges—plus `✗` on a dead skip lane's first pass-through segment and, in extended layouts, once on a dead edge's initial source stub before its first junction (so dead branches remain marked even when merging with live/pending branches), so a waiting join shows which inbound edge it is waiting on.
- Feedback edges are not routed as lines. A loop-body node shows a compact loop badge `↺ n/m`; only the decision node also shows its latest verdict. A node with a **Model ladder** is always drawn as one node regardless of how many agents it used, and displays `<model> <try>/<rung_tries> · rung <rung>/<total_rungs>` on its annotation row (paired in brackets beside `↺ n/m` in a loop so the two markers cannot be mistaken for each other); narrow vertical and horizontal layouts drop this detail before node names or loop badges. Annotation rows keep badges and verdicts with their nodes without overwriting connector trunks; only empty gap space can be used by text from the preceding column.
- Header: run ID, topology, node count, run outcome and elapsed time. Footer: pending and error counts with a pointer to `bootstrap_status`.
- If the compacted lanes still do not fit in `width`—or a compacted/extended horizontal layout would hide more nodes under the height cap than vertical mode (or sever bottom wires without hiding nodes; non-compacted dense tier (a) and all-verdicts-dropped dense tier (b) keep base acceptance for byte-identity)—it falls back to a vertical form with parallel nodes side by side, wrapping wide levels onto additional rows and long edge lists at comma boundaries (compact node rows also wrap when a clipped label would be ambiguous elsewhere in the graph) (compacting overflow lists with `+K` at the height cap; at very narrow widths an individual over-long ID or its marker can still be clipped). The widget derives its height cap from the terminal row count when available (defaulting to 24); above the height cap it shows `+N more` counting hidden nodes (never hiding an extra node solely to keep a cut row's badge).

Example:

```
● run r-loops · graph · 8 nodes · running · 02:14
✓ scout-a ──▶ ● build-a 00:45 ╌╌▶ ⏸ review-a                ╌╌┬╌╌▶ ◌ merge ╌╌▶ ◌ next
              ↺ 2/4               ↺ 2/4 (changes_requested)   │
✓ scout-b ──▶ ⏸ build-b       ──▶ ✓ review-b                ──┘
              ↺ 1/4               ↺ 1/4 (approve)
3 pending · 0 errors · bootstrap_status
```

Reuse and structure

- The same renderer prints the planned graph in `bootstrap_generate` dry-run output (static, no status colours), replacing the `a → b → c` link text in `formatPlan`.
- New `graph-view.ts` (pure layout and render) and `graph-widget.ts` (timer and widget lifecycle), plus a few lines in `bootstrap.ts`.

## 10. Compatibility

- The command-node and widget update keeps `chain` and `team` request formats and the manifest, config, and result schemas and versions unchanged. Chains and teams that mixed legacy `name` assignments with command nodes must migrate the agents to `persona` and `node_id`; other existing requests remain compatible.
- Existing agent-plan fingerprints are unchanged. Pure-command direct runs no longer hash the dispatcher model. If a pure-command plan was staged but not launched with the earlier fingerprint, stage a fresh dry run if its launch cannot be verified.
- Graph runs, and chains with a `decision`, use new manifest and config versions. Runs containing any `kind: "delegate"` node select the feature-triggered version `12` (`DELEGATE_VERSION = 12`) with `runner_kinds` and `runner_extensions: { "delegate_evidence": 1 }` (and `delegate_evidence` v1 on delegate completions); readers fail closed on unknown extension sub-versions. Otherwise, captured learned constraints select record version `9` (`CONSTRAINTS_VERSION`); otherwise active Risk lanes select version `8` (`LANE_VERSION`); otherwise any `kind: "command"` node selects version `7` (`COMMAND_VERSION`). New launches without those features use versions `2`–`6`; older records retain their original versions. A previous release rejects newer versions rather than misreading them. Do not mix releases within a run.
- Verification records (`<key>.verification.json`) are written at version `3` using bounded byte-exact filesystem snapshots (`bootstrap/snapshot.ts`) across Git, non-Git, linked-worktree, and subdirectory checkouts without bumping manifest or SQLite versions; legacy version `2` records stay readable as history only and are never compared with v3 snapshots for current verification (checks must rerun).
- Risk-lane snapshots (`<reviewer>.<n>.lane-before.json` / `<reviewer>.<n>.lane-after.json`) are written at version `2` using the same bounded byte-exact shared snapshot without bumping manifest or SQLite versions; a retargeted symlink is classified against both its old and new captured targets. Legacy version `1` records stay readable as history only and are never compared with v2 snapshots for current lane assessment: a run crossing the upgrade with a legacy baseline reports unknown change scope (floored at `closed` when `lanes.closed` is configured, otherwise `wide`) and never takes a replacement baseline after work has started.
- **Snapshot scale and latency acceptance:** The manual-only `node bootstrap/snapshot-benchmark.ts` builds 100,000 data files (1,000 Git-ignored, 99,000 untracked; 102,400,000 bytes / 97.66 MiB) and verifies complete, repeatable capture of 100,001 entries including `.gitignore`. Measured on an AMD Ryzen 7 5700X3D (8 cores / 16 logical CPUs), 63 GiB RAM, Linux x86_64 kernel 7.4.0-6-cachyos, Node v26.15.0, with the fixture on `/tmp` tmpfs: cold capture 1,748.07 ms + comparison 83.83 ms = 1,831.90 ms; warm filesystem-repeat end-to-end runs 753.42–789.21 ms (median 772.34 ms). Cold uses an empty application hash cache. Instrumentation counted 100,001 file reads on the cold scan, and none with 100,001 application hash-cache hits on each warm scan, with the production 250,000-entry LRU; OS page cache was not forcibly dropped. Since the fixture is on tmpfs, “cold” is not cold storage; a disk-backed checkout may be slower, and that performance is not covered by the measured margin. The measured end-to-end ceiling is 5,000 ms per capture plus comparison (about 2.7× the cold run, the slowest); the script enforces it and is excluded from the default suite. The measurement and ceiling assume an otherwise idle host. Git status, index entries, and commit IDs are not snapshot identity evidence.
- A chain stays a first-class topology. It is equivalent to a graph whose nodes each have one `depends_on`.
- Automatic cleanup is the default only for `graph`. `chain` and `team` keep manual cleanup unless `cleanup: "on_success"` is requested. `cleanup` is an additive optional field, so omitting it preserves legacy fingerprints.

## 11. Delivery plan and acceptance

Stage 0: orchestrator widget for existing topologies

- `graph-view.ts` and `graph-widget.ts`, `/bootgraph`, dry-run rendering. Chain and team only: levels come from the existing predecessor links, so no execution changes are needed.
- Acceptance: deterministic snapshot tests for a chain, a team and the narrow-width fallback; the widget appears after a non-dry launch, updates as nodes change state, stops polling when the run is terminal, and is removed by `/bootgraph clear` and `session_start`; no widget is registered in agent sessions; no run record is written by the widget.

Stage 1: loops on chains (decisions, revisions, automatic cleanup)

- Scope: `decision` on node-form chains, including the minimal two-node loop; `max_revisions` and `max_total_attempts`, with the `graph` limits block and ceilings in `bootstrap.json`; plan-time attempt-scoped record naming; the parked state machine; loop-long ownership; finalization; the `cleanup` field and automatic cleanup; status, report and widget support for attempts, verdicts and the parked state. No `graph` topology, fan-out or joins yet.
- Acceptance: the minimal two-node loop (builder, then reviewer as the sink) is the primary scenario. Reject then approve completes with the same agent instance for builder and reviewer; the reviewer's second attempt receives its previous findings; exhausted revisions end as `needs_attention` and the run keeps its tabs; an exhausted run budget ends the same way with its own cause; a `partial` or `failure` review starts no revision; a builder failure during a revision blocks the reviewer and settles the loop; duplicate feedback notifications run the builder once; a parked agent crash yields `needs_attention` and no replay; cancel while parked works; an approval is not admitted while the builder's `required_checks` lack passing evidence; an overlapping writer cannot start while the builder is parked. Plans without a decision keep legacy record names. The widget shows attempt counters, verdicts and the parked state (snapshot test for a loop). All existing chain and team tests pass untouched.
- Finalization: loop settlement resolves parked nodes and releases their ownership, so the run outcome is terminal before cleanup; cleanup finalizes still-parked nodes without waiting for the agent; finalize is refused while an attempt is running; a revision claim and a finalize record racing give exactly one winner in both orders; a parked agent closed with its tab records no failure; a retried cleanup is idempotent.
- Automatic cleanup: with `cleanup: on_success`, a successful run closes every tab and keeps session files and reports; failed, blocked, partial, cancelled and `needs_attention` runs keep their tabs; the cleanup runs exactly once even with several evaluators; an agent is never closed between saving its result and finishing its delivery bookkeeping.

Stage 2: DAG, joins, per-edge handoffs

- Scope: `topology: "graph"`, `depends_on`, `join_policy`, validation, fan-out delivery with per-edge delivery state, per-edge handoff records, join admission with a single exclusive claim, the derived `edgeState` function (`pending`, `fired`, `dead`), and `decision` inside graphs so loops can sit in parallel branches. Dry run, status, report and widget support for fan-out and joins. `cleanup: on_success` is the default for `graph`.
- Acceptance: the plan in section 3 runs end to end; a join starts exactly once when its parents finish simultaneously; one failed parent blocks the join with both causes; an exhausted loop in one branch ends as `needs_attention` and blocks the merger with a cause naming the loop; a join keeps waiting while one branch is in a revision (its edge stays `pending`); loops in two parallel branches revise independently; a fan-out whose second delivery fails is repaired by a retry that re-sends only that edge; the dry run warns when a loop serializes with an overlapping parallel writer; all existing chain and team tests pass. The widget renders fan-out, joins and per-edge state (snapshot tests for a diamond and for parallel chains with a join). Automatic cleanup applies to a successful graph run as in stage 1.

Stage 3: cancel, recover, report, README

- Graph-aware cancellation, recovery inspection per edge and attempt, reports, README and release notes.
- Acceptance: deterministic and runtime suites pass; the README no longer lists graphs and revisions as unavailable. `node bootstrap/run-tests.ts all --strict` runs deterministic, strict production typecheck, and runtime in that order; missing capabilities fail verification. The opt-in live suite remains excluded.

## 12. Decisions

Defaults: `join_policy: all_success`; `on_exhausted: needs_attention`; `max_revisions: 3` (replaced by the builder's ladder total tries minus one when the builder declares `models:`); `max_total_attempts` derived from the plan (overridable by request or `bootstrap.json`, bounded by ceilings); only loop-body nodes park; same agent for ordinary revisions on the same rung (a fresh agent launches after a failure, rung change, or `decision.fallback`); `cleanup: on_success` for `graph` only.

Decided (2026-11-18):

- Loops are delivered before DAGs and joins. The two-node builder and reviewer loop is likely the most common graph and the smallest topology that exercises the whole parked-agent state machine, and the two features are largely independent (loops touch the agent state machine and attempt records, joins touch admission and handoff sets).
- Agents drive execution; there is no scheduler (ADR 0001). Edge state is derived from existing records by one pure function.
- A revision re-runs the whole loop body, not only builder and reviewer. A Pi middle node or reviewer with a ladder retries its own failures within the same iteration; this uses another run-wide attempt but no builder pass. Its instance changes, not the review pairing. A later revision uses the model that last ran that node; a rejection only charges the builder's ladder.
- A loop body holds its write ownership until finalization.
- Only a `success` decision result routes. A body node failing during a revision settles the loop. An exhausted run budget ends the loop like exhausted revisions, with its own cause.
- Record naming is fixed at plan time: attempt-scoped throughout plans with a decision, legacy names otherwise.
- Fan-out delivery is tracked, retried and recovered per edge.
- Loop revision limits live in the plan, with `bootstrap.json` supplying defaults and operator ceilings, merged field by field. A persona's `models:` ladder supplies its own per-rung try counts (replacing `max_revisions` when used on a loop's builder), still capped by `ceilings.maxRevisions` and `max_total_attempts`. See "Limits and configuration" and [Model ladders](bootstrap/README.md#model-ladders-models).
- Cleanup is automatic when a graph run succeeds and manual otherwise; `chain` and `team` stay manual by default. On Herdr, closing a tab ends its Pi process (confirmed in Herdr), so finalization is state, not process control. See the [Host contract](bootstrap/HOST.md) for backend cleanup semantics.
- Out of scope: quorum/any joins, `keep_alive` outside loops, concurrency slots, a runtime owner and lazy launch.

No open questions remain.
