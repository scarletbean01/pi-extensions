# Index of `bootstrap/` and `factory/`

A map of the two projects, grouped by functional area. Domain terms are defined in [GLOSSARY.md](GLOSSARY.md).

- **bootstrap**: launches and runs teams, chains and graphs of Pi agents.
- **factory**: software factories built on top of bootstrap (queued inputs, one run per input).

Each area has an ID (`B…` for bootstrap, `F…` for factory). Use it when describing an improvement, for example "B6: ..." or "F3, `proposals.ts`: ...".

## Where to start

- The extension entry point is [bootstrap.ts](bootstrap.ts), at the repository root. It registers the `bootstrap_*` and `factory_*` tools and the `/boot`, `/bootgraph`, `/bootsteer` and `/factory` commands.
- Bootstrap runs go through the `BootstrapService` facade in [lifecycle.ts](bootstrap/lifecycle.ts).
- Factory operations go through the `factoryOperations` facade in [operations.ts](factory/operations.ts).
- Some factory logic lives under `bootstrap/` rather than `factory/` (area B12).
- In the tables, source files come first, followed by the tests for that area.

## Areas

| ID | Area |
| --- | --- |
| B0 | Documentation |
| B1 | Planning and personas |
| B2 | Launch, lifecycle and contracts |
| B3 | Worker (the agent side) |
| B4 | Host backends and wake-up |
| B5 | Command and delegate nodes (non-Pi) |
| B6 | Graphs, handoffs, outcomes and ownership |
| B7 | Review loops, reviews and succession |
| B8 | Model ladders |
| B9 | Verification, write scope and project guidance |
| B10 | Status, recovery, cancel, steering and cleanup |
| B11 | Test tooling and real-Pi runtime tests |
| B12 | Factory domain code and factory tests (kept under `bootstrap/`) |
| B13 | Web viewer tests (code is in `factory/viewer/`, area F6) |
| B14 | Test support |
| F1 | Core operations and storage |
| F2 | Publishing, admission and launch |
| F3 | Settlement and follow-up |
| F4 | Templates and test gate |
| F5 | Viewer process |
| F6 | Viewer data and client |

## bootstrap

### B0. Documentation

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [README.md](bootstrap/README.md) | Main user guide: personas, models, workflow, graphs, recovery, factories, tests |
| [HOST.md](bootstrap/HOST.md) | Host contract (Herdr and hc), tool activation, status vocabularies, live spike procedure |
| [MIGRATION.md](bootstrap/MIGRATION.md) | How to move existing personas to Bootstrap |
| [RELEASE-NOTES.md](bootstrap/RELEASE-NOTES.md) | Release notes |

### B1. Planning and personas

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [planning.ts](bootstrap/planning.ts) | Request normalization, model and decision resolution, dry-run preview, staged plans |
| [planning-warnings.ts](bootstrap/planning-warnings.ts) | Warnings for shared-checkout conflicts and read-only nodes that can write |
| [decisions.ts](bootstrap/decisions.ts) | Planning for decision nodes and the limits that bound loops |
| [intervention.ts](bootstrap/intervention.ts) | A node's opt-in to human direction and the choices offered |
| [bootstrap-utils.ts](bootstrap/bootstrap-utils.ts) | Persona discovery, frontmatter parsing, session directories, extension paths |
| [model-utils.ts](bootstrap/model-utils.ts) | Per-agent model, alias, thinking level, trust and isolation resolution |
| [pi-harness-docs.mjs](bootstrap/pi-harness-docs.mjs) | Regexes that match Pi's own documentation section in the system prompt |
| [pi-harness-docs.d.mts](bootstrap/pi-harness-docs.d.mts) | Type declarations for `pi-harness-docs.mjs` |
| [bootstrap-utils.test.ts](bootstrap/bootstrap-utils.test.ts) | Persona parsing, discovery precedence, team definitions, task IDs |
| [common-extensions.test.ts](bootstrap/common-extensions.test.ts) | `commonExtensions` in global and project `bootstrap.json` |

### B2. Launch, lifecycle and contracts

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [lifecycle.ts](bootstrap/lifecycle.ts) | `BootstrapService` facade over planning, launch, observation and repair |
| [launch.ts](bootstrap/launch.ts) | Run launch: locks, Host startup, readiness checks, release handoff |
| [launch-evidence.ts](bootstrap/launch-evidence.ts) | Pins evidence at planning time and verifies it at worker admission |
| [node-admission.ts](bootstrap/node-admission.ts) | Admission, release verification and record reading shared by all node kinds |
| [contracts.ts](bootstrap/contracts.ts) | Shared briefs, task inputs, upstream-results index, output contracts |
| [schemas.ts](bootstrap/schemas.ts) | TypeBox schemas for results and output contracts |
| [session-store.ts](bootstrap/session-store.ts) | Durable run state: record types, format versions, atomic IO, run locks |
| [lifecycle.test.ts](bootstrap/lifecycle.test.ts) | Launch preflight, release, host executor behaviour |
| [lifecycle-split-part1.test.ts](bootstrap/lifecycle-split-part1.test.ts) | Module boundary between lifecycle, planning and launch |
| [lifecycle-split-part2.test.ts](bootstrap/lifecycle-split-part2.test.ts) | Facade exports and the read-only observation boundary |
| [briefs-contracts.test.ts](bootstrap/briefs-contracts.test.ts) | Briefs, upstream index, output contracts, verification evidence |
| [core-acceptance.test.ts](bootstrap/core-acceptance.test.ts) | End-to-end release gate across the core features |
| [reliability.test.ts](bootstrap/reliability.test.ts) | Stale locks, idempotent launch, killed launcher recovery |
| [run-fixture.test.ts](bootstrap/run-fixture.test.ts) | A three-node run completing and reporting |
| [docs.test.ts](bootstrap/docs.test.ts) | Checks that docs match the registered tools and behaviour |
| [tools.test.ts](bootstrap/tools.test.ts) | Dispatcher tools, `/boot`, activation and schema size budget |

### B3. Worker (the agent side)

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [worker.ts](bootstrap/worker.ts) | Child-only extension: binds the persona, acknowledges readiness, saves and routes results |
| [usage.ts](bootstrap/usage.ts) | Token usage parsing and the per-attempt ledger (no money figures) |
| [worker.test.ts](bootstrap/worker.test.ts) | Worker startup, allowed skills, completion |
| [token-ledger.test.ts](bootstrap/token-ledger.test.ts) | Usage recording and compatibility with older completions |

### B4. Host backends and wake-up

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [host.ts](bootstrap/host.ts) | Host interface and backend selection |
| [host-backend.ts](bootstrap/host-backend.ts) | Dependency-free backend identity types |
| [host-herdr.ts](bootstrap/host-herdr.ts) | Herdr backend (all `herdr` CLI calls) |
| [host-hc.ts](bootstrap/host-hc.ts) | hc (herdr-core) backend (all `hc` CLI calls) |
| [pane-wake.ts](bootstrap/pane-wake.ts) | Fallback wake-up through the terminal pane when Coms fails |
| [host.test.ts](bootstrap/host.test.ts) | Backend selection, Herdr backend, legacy compatibility |
| [host-contract.test.ts](bootstrap/host-contract.test.ts) | The same semantic checks run against both backends |
| [pane-wake.test.ts](bootstrap/pane-wake.test.ts) | Pane wake-up preconditions and contention |
| [live-herdr.test.ts](bootstrap/live-herdr.test.ts) | Opt-in tests against a real Herdr pane |
| [live-hc.test.ts](bootstrap/live-hc.test.ts) | Operator-only spike against a real hc core |
| [hc-live-isolation.test.ts](bootstrap/hc-live-isolation.test.ts) | Safety checks for the live hc harness |

### B5. Command and delegate nodes (non-Pi)

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [node-runner.ts](bootstrap/node-runner.ts) | Generic Node CLI host for non-Pi node kinds |
| [node-runner-contract.ts](bootstrap/node-runner-contract.ts) | Pure adapter contract and capability declarations |
| [node-runner-capabilities.ts](bootstrap/node-runner-capabilities.ts) | Resolves a runner's capabilities (including the Pi worker's) |
| [node-runner-command.ts](bootstrap/node-runner-command.ts) | Adapter for `command` nodes |
| [node-runner-scope.ts](bootstrap/node-runner-scope.ts) | Process scope containment and stopping for runner executions |
| [command-runner.ts](bootstrap/command-runner.ts) | Compatibility wrapper for command nodes on the generic runner |
| [delegate-adapters.ts](bootstrap/delegate-adapters.ts) | Registry of delegate harnesses and their preflight checks |
| [delegate-config.ts](bootstrap/delegate-config.ts) | Delegate node configuration, capabilities, credential policy |
| [delegate-auth.ts](bootstrap/delegate-auth.ts) | Auth mode of a Claude delegate |
| [delegate-claude.ts](bootstrap/delegate-claude.ts) | Claude Code headless adapter |
| [delegate-codex.ts](bootstrap/delegate-codex.ts) | Codex CLI headless adapter |
| [delegate-antigravity.ts](bootstrap/delegate-antigravity.ts) | Antigravity CLI (`agy`) headless adapter |
| [delegate-stub.ts](bootstrap/delegate-stub.ts) | Opt-in fake adapter that never calls a real harness |
| [delegate-inputs.ts](bootstrap/delegate-inputs.ts) | Materializes a delegate's inputs, including for revisions |
| [delegate-evidence.ts](bootstrap/delegate-evidence.ts) | Delegate result records, error classes, envelope checks |
| [delegate-transcript.ts](bootstrap/delegate-transcript.ts) | Writes delegate event transcripts, refusing symlinks |
| [command-node.test.ts](bootstrap/command-node.test.ts) | Command nodes from planning through execution and recovery |
| [node-runner.test.ts](bootstrap/node-runner.test.ts) | Adapter registry and the runner CLI end to end |
| [delegate-plan.test.ts](bootstrap/delegate-plan.test.ts) | Planning rules for delegate nodes |
| [delegate-runner.test.ts](bootstrap/delegate-runner.test.ts) | Delegate execution on the runner |
| [delegate-consumers.test.ts](bootstrap/delegate-consumers.test.ts) | Features that depend on adapter capabilities |
| [delegate-reporting.test.ts](bootstrap/delegate-reporting.test.ts) | Delegate fields in status and report |
| [delegate-viewer.test.ts](bootstrap/delegate-viewer.test.ts) | Delegate fields in the factory web viewer |
| [delegate-adapters-e2e.test.ts](bootstrap/delegate-adapters-e2e.test.ts) | Claude and Codex adapters end to end with fake executables |
| [delegate-claude.test.ts](bootstrap/delegate-claude.test.ts) | Claude adapter |
| [delegate-claude-live.test.ts](bootstrap/delegate-claude-live.test.ts) | Opt-in smoke test with the real Claude Code |
| [delegate-codex.test.ts](bootstrap/delegate-codex.test.ts) | Codex adapter |
| [delegate-codex-live.test.ts](bootstrap/delegate-codex-live.test.ts) | Fake and opt-in real Codex resume flow |
| [delegate-antigravity.test.ts](bootstrap/delegate-antigravity.test.ts) | Antigravity adapter |
| [delegate-antigravity-live.test.ts](bootstrap/delegate-antigravity-live.test.ts) | Fake and opt-in real Antigravity flows |

### B6. Graphs, handoffs, outcomes and ownership

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [outcomes.ts](bootstrap/outcomes.ts) | Execution states and dependency and join policies |
| [handoff.ts](bootstrap/handoff.ts) | Durable handoffs: offer, claim and rejection records |
| [ownership.ts](bootstrap/ownership.ts) | Read/write path ownership and conflict serialization |
| [graph-view.ts](bootstrap/graph-view.ts) | Pure graph layout and box-drawing renderer |
| [graph-widget.ts](bootstrap/graph-widget.ts) | Live graph widget in the orchestrator |
| [outcomes.test.ts](bootstrap/outcomes.test.ts) | Dependency policy table |
| [outcomes-service.test.ts](bootstrap/outcomes-service.test.ts) | Outcomes and policies through the service |
| [handoff.test.ts](bootstrap/handoff.test.ts) | Handoff delivery versus acceptance in worker hooks |
| [handoff-service.test.ts](bootstrap/handoff-service.test.ts) | Handoffs as the dispatcher sees them |
| [ownership.test.ts](bootstrap/ownership.test.ts) | Path overlap rules, scheduling, failure policies |
| [graph-fanout.test.ts](bootstrap/graph-fanout.test.ts) | Graph validation and fan-out delivery |
| [graph-joins.test.ts](bootstrap/graph-joins.test.ts) | Join policies and blocking |
| [graph-loops.test.ts](bootstrap/graph-loops.test.ts) | Loops inside graphs |
| [graph-view.test.ts](bootstrap/graph-view.test.ts) | Renderer snapshots |
| [graph-widget.test.ts](bootstrap/graph-widget.test.ts) | Widget rendering |

### B7. Review loops, reviews and succession

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [review-loop.ts](bootstrap/review-loop.ts) | Review loop iterations, revision capacity and escalation records |
| [review-plan.ts](bootstrap/review-plan.ts) | Review loop plan types and attempt numbering |
| [review-pairing.ts](bootstrap/review-pairing.ts) | Records which builder attempt each review judged |
| [structured-review.ts](bootstrap/structured-review.ts) | Validation of structured findings and verdicts |
| [non-convergence.ts](bootstrap/non-convergence.ts) | Report-only stall diagnostic for review loops |
| [succession.ts](bootstrap/succession.ts) | Engine that replaces a stopped agent with a successor |
| [succession-store.ts](bootstrap/succession-store.ts) | Durable succession records and helpers |
| [review-loop.test.ts](bootstrap/review-loop.test.ts) | Reject, revise, approve and exhaustion paths |
| [review-pairing.test.ts](bootstrap/review-pairing.test.ts) | Builder and review attempt pairing |
| [structured-review.test.ts](bootstrap/structured-review.test.ts) | Structured review opt-in and verdict rules |
| [non-convergence.test.ts](bootstrap/non-convergence.test.ts) | Stall suspicion rule |
| [stall-evidence.test.ts](bootstrap/stall-evidence.test.ts) | Replays constructed stall histories |
| [succession.test.ts](bootstrap/succession.test.ts) | Successor launch, interruption and fail-closed cases |
| [escalation-fallback.test.ts](bootstrap/escalation-fallback.test.ts) | Fallback persona after an exhausted loop |
| [escalation-capacity.test.ts](bootstrap/escalation-capacity.test.ts) | Capacity reserved for fallback among loops |
| [escalation-recovery.test.ts](bootstrap/escalation-recovery.test.ts) | Recovery of an interrupted fallback |

### B8. Model ladders

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [model-ladder.ts](bootstrap/model-ladder.ts) | Pure ladder decision rules (single source of truth) |
| [ladder-runner.ts](bootstrap/ladder-runner.ts) | Dispatcher-side advancement to the next attempt or rung |
| [ladder-state.ts](bootstrap/ladder-state.ts) | Durable ladder specs, final markers and commit errors |
| [ladder-speaker.ts](bootstrap/ladder-speaker.ts) | Resolves which instance and attempt speaks for a node |
| [ladder-exhaustion.ts](bootstrap/ladder-exhaustion.ts) | Read-only evidence reader for exhausted ladders |
| [model-failure.ts](bootstrap/model-failure.ts) | Classifies terminal model errors (quota, overflow, connection) |
| [model-failure.test.ts](bootstrap/model-failure.test.ts) | Failure classification |
| [model-ladder.test.ts](bootstrap/model-ladder.test.ts) | Ladder resolution and plan validation |
| [model-ladder-run.test.ts](bootstrap/model-ladder-run.test.ts) | Ladder execution, tries, timeouts, cancel |
| [model-ladder-safety.test.ts](bootstrap/model-ladder-safety.test.ts) | Cancel, damaged records and other safety cases |
| [model-ladder-fallback.test.ts](bootstrap/model-ladder-fallback.test.ts) | Persona fallback after a ladder |
| [model-ladder-parallel.test.ts](bootstrap/model-ladder-parallel.test.ts) | Ladder nodes running in parallel |
| [model-ladder-review-loop.test.ts](bootstrap/model-ladder-review-loop.test.ts) | Ladders inside review loops |
| [model-ladder-review-loop-parallel.test.ts](bootstrap/model-ladder-review-loop-parallel.test.ts) | Parallel ladder review loops |
| [model-ladder-metrics-viewer.test.ts](bootstrap/model-ladder-metrics-viewer.test.ts) | Ladder metrics and viewer display |
| [model-ladder-live.test.ts](bootstrap/model-ladder-live.test.ts) | Opt-in two-rung ladder with real Pi |

### B9. Verification, write scope and project guidance

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [snapshot.ts](bootstrap/snapshot.ts) | Bounded byte-exact working-tree snapshots |
| [verification.ts](bootstrap/verification.ts) | Verification checks with before/after evidence |
| [evidence.ts](bootstrap/evidence.ts) | Turns check records into a dependency's evidence status |
| [record-cache.ts](bootstrap/record-cache.ts) | Remembers which saved check and lane records were readable, until they change |
| [write-scope.ts](bootstrap/write-scope.ts) | Write scope modes and violation evaluation |
| [lanes.ts](bootstrap/lanes.ts) | Path-based risk lanes (`contained`, `wide`, `closed`) |
| [checkout-observation.ts](bootstrap/checkout-observation.ts) | Cooperative admission to a physical checkout while attempts are observed |
| [constraints.ts](bootstrap/constraints.ts) | Project learned constraints (`.pi/constraints.json`) |
| [knowledge.ts](bootstrap/knowledge.ts) | Project factory knowledge (`.pi/factory-knowledge/`) |
| [held-out-check.ts](bootstrap/held-out-check.ts) | Human-declared checks run when reviewing a proposal |
| [snapshot-benchmark.ts](bootstrap/snapshot-benchmark.ts) | Manual scale benchmark for snapshots |
| [verification.test.ts](bootstrap/verification.test.ts) | Snapshot identity and evidence applicability |
| [evidence.test.ts](bootstrap/evidence.test.ts) | Evidence statuses |
| [write-scope.test.ts](bootstrap/write-scope.test.ts) | Mode resolution, warnings and blocking |
| [lanes.test.ts](bootstrap/lanes.test.ts) | Lane matching and assessment |
| [snapshot-benchmark.test.ts](bootstrap/snapshot-benchmark.test.ts) | Benchmark fixture is repeatable |

### B10. Status, recovery, cancel, steering and cleanup

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [observation.ts](bootstrap/observation.ts) | Read-only status, reports, direction and steering observation |
| [repair-cleanup.ts](bootstrap/repair-cleanup.ts) | All mutating run operations: repair, cancel, recover, report, cleanup |
| [reporting.ts](bootstrap/reporting.ts) | Formats status, plan, report and recovery text |
| [recovery.ts](bootstrap/recovery.ts) | Recovers interrupted handoff delivery from saved evidence |
| [cancellation.ts](bootstrap/cancellation.ts) | Cancel intent, completion-versus-cancel arbitration, liveness |
| [steering.ts](bootstrap/steering.ts) | File-backed steering notes to running agents |
| [status-assessment.test.ts](bootstrap/status-assessment.test.ts) | Background polls leave the checkout alone; status text and reports still compare with it |
| [recovery-service.test.ts](bootstrap/recovery-service.test.ts) | Recovery through the service |
| [cancellation.test.ts](bootstrap/cancellation.test.ts) | Cancel records and arbitration |
| [cancel-service.test.ts](bootstrap/cancel-service.test.ts) | Cancel through the service |
| [cancel-worker.test.ts](bootstrap/cancel-worker.test.ts) | Cancel as seen by workers |
| [graph-cancel-recovery-report.test.ts](bootstrap/graph-cancel-recovery-report.test.ts) | Cancel, recovery and report on graph runs |
| [automatic-cleanup.test.ts](bootstrap/automatic-cleanup.test.ts) | Automatic cleanup policy |
| [dispatcher-activation.test.ts](bootstrap/dispatcher-activation.test.ts) | Startup discovery and lazy tool activation |
| [steering.test.ts](bootstrap/steering.test.ts) | Steering store and delivery |

### B11. Test tooling and real-Pi runtime tests

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [run-tests.ts](bootstrap/run-tests.ts) | Suite runner: `deterministic`, `runtime`, `live` |
| [test-harness.ts](bootstrap/test-harness.ts) | Isolated Pi state, process supervision, fake model provider |
| [run-tests.test.ts](bootstrap/run-tests.test.ts) | The suite runner itself |
| [test-harness.test.ts](bootstrap/test-harness.test.ts) | The harness itself |
| [runtime-smoke.test.ts](bootstrap/runtime-smoke.test.ts) | Real Pi and Coms startup without model calls |
| [runtime-isolation.test.ts](bootstrap/runtime-isolation.test.ts) | Real Pi with isolated state and a fake provider |
| [runtime-provider-request.test.ts](bootstrap/runtime-provider-request.test.ts) | What a real agent sends to the provider |
| [runtime-thinking.test.ts](bootstrap/runtime-thinking.test.ts) | Thinking level reaches the launched agent |
| [runtime-model-failure.test.ts](bootstrap/runtime-model-failure.test.ts) | Model failure evidence from real Pi |
| [runtime-ownership.test.ts](bootstrap/runtime-ownership.test.ts) | Independent teams reject unsolicited peer prompts |
| [runtime-pane-fallback.test.ts](bootstrap/runtime-pane-fallback.test.ts) | Pane wake-up fallback with real Pi |
| [runtime-dispatcher-activation.test.ts](bootstrap/runtime-dispatcher-activation.test.ts) | Tool activation across real Pi reload and RPC |
| [runtime-coms-reliability.test.ts](bootstrap/runtime-coms-reliability.test.ts) | Coms transport limits and failures |
| [runtime-coms-hygiene.test.ts](bootstrap/runtime-coms-hygiene.test.ts) | Coms registry writes and listener cleanup |

### B12. Factory domain code and factory tests (kept under `bootstrap/`)

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [factory-records.ts](bootstrap/factory-records.ts) | Factory record types, input states, finality rules, table SQL |
| [factory-requests.ts](bootstrap/factory-requests.ts) | Durable human-direction requests of a factory attempt |
| [factory-evidence.ts](bootstrap/factory-evidence.ts) | Task and request IDs, manifest identity, proof that a run never released |
| [factory-settlement.ts](bootstrap/factory-settlement.ts) | Pure settlement observations (cancel, resources, execution, capacity) |
| [factory-index.ts](bootstrap/factory-index.ts) | Index from factory task to its run directory |
| [restart-report.ts](bootstrap/restart-report.ts) | Types and formatting of the previous-run report given to a Restart |
| [constraint-proposals.ts](bootstrap/constraint-proposals.ts) | Learned-constraint proposal records (SQLite) |
| [factory-definition.test.ts](bootstrap/factory-definition.test.ts) | Publishing and versioning definitions |
| [factory-templates.test.ts](bootstrap/factory-templates.test.ts) | Bundled templates |
| [factory-user-templates.test.ts](bootstrap/factory-user-templates.test.ts) | Project and global user templates |
| [factory-launch.test.ts](bootstrap/factory-launch.test.ts) | Admission, launch, stop, discard, migrations |
| [factory-name-queue.test.ts](bootstrap/factory-name-queue.test.ts) | Name addressing, `/factory` autocomplete, queue view |
| [factory-scheduler.test.ts](bootstrap/factory-scheduler.test.ts) | FIFO dispatch after proven settlement |
| [factory-settlement.test.ts](bootstrap/factory-settlement.test.ts) | Settlement observations |
| [factory-cancel.test.ts](bootstrap/factory-cancel.test.ts) | Human-confirmed cancellation |
| [factory-clearance.test.ts](bootstrap/factory-clearance.test.ts) | Clearing a hold with uncertain evidence |
| [factory-superseded-nonrelease.test.ts](bootstrap/factory-superseded-nonrelease.test.ts) | Takeover and retry after pre-release failures |
| [factory-restart.test.ts](bootstrap/factory-restart.test.ts) | Automatic restarts and limits |
| [factory-restart-ui.test.ts](bootstrap/factory-restart-ui.test.ts) | Restart alerts and discard confirmation |
| [factory-deletion.test.ts](bootstrap/factory-deletion.test.ts) | Deleting a factory |
| [factory-intervention.test.ts](bootstrap/factory-intervention.test.ts) | Human direction requests |
| [factory-structured-review.test.ts](bootstrap/factory-structured-review.test.ts) | Structured review in factories |
| [factory-model-ladder.test.ts](bootstrap/factory-model-ladder.test.ts) | Ladders in factories |
| [factory-model-ladder-parallel.test.ts](bootstrap/factory-model-ladder-parallel.test.ts) | Parallel ladder loops in factories |
| [factory-ladder-exhaustion.test.ts](bootstrap/factory-ladder-exhaustion.test.ts) | Ladder exhaustion requests |
| [factory-persona-fallback.test.ts](bootstrap/factory-persona-fallback.test.ts) | Persona fallback in factories |
| [factory-constraints.test.ts](bootstrap/factory-constraints.test.ts) | Learned constraints in briefs |
| [factory-constraint-proposals.test.ts](bootstrap/factory-constraint-proposals.test.ts) | Proposing and confirming constraints |
| [factory-knowledge.test.ts](bootstrap/factory-knowledge.test.ts) | Factory knowledge loading and pinning |
| [factory-metrics.test.ts](bootstrap/factory-metrics.test.ts) | Metrics computation |
| [factory-outcomes.test.ts](bootstrap/factory-outcomes.test.ts) | Human outcome records |
| [factory-release-gate.test.ts](bootstrap/factory-release-gate.test.ts) | Per-node attempt and rollback counts |
| [factory-p2-acceptance.test.ts](bootstrap/factory-p2-acceptance.test.ts) | Acceptance: metrics, outcomes, viewer parity |
| [factory-p3-acceptance.test.ts](bootstrap/factory-p3-acceptance.test.ts) | Acceptance: knowledge and held-out checks |
| [factory-operations-split-part1.test.ts](bootstrap/factory-operations-split-part1.test.ts) | Module boundary: storage and passive reads |
| [factory-operations-split-part2.test.ts](bootstrap/factory-operations-split-part2.test.ts) | Module boundary: workflows and telemetry |

### B13. Web viewer tests (code is in `factory/viewer/`, area F6)

Folder: `bootstrap/`

| File | Description |
| --- | --- |
| [factory-web-viewer-dom-harness.ts](bootstrap/factory-web-viewer-dom-harness.ts) | Fake DOM harness that runs the served client scripts |
| [factory-viewer-command.test.ts](bootstrap/factory-viewer-command.test.ts) | `/factory viewer` start, stop and reuse |
| [factory-web-viewer.test.ts](bootstrap/factory-web-viewer.test.ts) | Server: loopback only, GET only, read-only |
| [factory-web-viewer-assets.test.ts](bootstrap/factory-web-viewer-assets.test.ts) | Served assets, CSP, client hygiene |
| [factory-web-viewer-materialize-guard.test.ts](bootstrap/factory-web-viewer-materialize-guard.test.ts) | Materialize CSS classes and components |
| [factory-web-viewer-navigation.test.ts](bootstrap/factory-web-viewer-navigation.test.ts) | Tabs, redirects, history |
| [factory-web-viewer-overview.test.ts](bootstrap/factory-web-viewer-overview.test.ts) | Overview tab |
| [factory-web-viewer-attention.test.ts](bootstrap/factory-web-viewer-attention.test.ts) | Attention items |
| [factory-web-viewer-factories.test.ts](bootstrap/factory-web-viewer-factories.test.ts) | Factory list summaries from the API |
| [factory-daemon-status.test.ts](bootstrap/factory-daemon-status.test.ts) | Plain-Node `pi-factory status` CLI tests (wrapper, list, detail, graph, queue, requests, attention, damaged/uncertain) |
| [factory-daemon-control.test.ts](bootstrap/factory-daemon-control.test.ts) | Real `pi-factory serve` / `add` daemon control socket tests (permissions, confirmations, stopped preservation, live-manager refusal, down vs lost connection, worker and trust refusals) |
| [factory-run.test.ts](bootstrap/factory-run.test.ts) | Real `pi-factory run` tests with a private manager and fake `hc`: outcomes and exit codes, Restarts, refusals, trust, release, Ctrl-C and signals, `--takeover` after a hard kill, daemon coexistence, `status` advice |
| [factory-run-stops.test.ts](bootstrap/factory-run-stops.test.ts) | Real `pi-factory run` tests of each early stop: Direction requests with and without a terminal, needs you, launch failures, `--timeout`, uncertain evidence |
| [factory-run-stuck.test.ts](bootstrap/factory-run-stuck.test.ts) | Real `pi-factory run` tests of when it keeps waiting and when it gives up: failed nodes beside working ones, a busy watcher, a blocked checkout or launch, a node that waits for a lease or has not started |
| [factory-daemon-discard.test.ts](bootstrap/factory-daemon-discard.test.ts) | Real `pi-factory discard` process tests (numbered lists on a pseudo-terminal, confirmations, cancellation of the running input, refusals) |
| [factory-daemon-submit.test.ts](bootstrap/factory-daemon-submit.test.ts) | Real `pi-factory submit` / daemon unattended execution tests with executable fake `hc` on `PATH` (file/stdin preservation, idempotent receipts, Command node launch/settlement, watcher context isolation, daemon logs, multi-checkout, terminal cleanup behavior) |
| [factory-daemon-monitor.test.ts](bootstrap/factory-daemon-monitor.test.ts) | Plain-Node `pi-factory monitor` process tests (cadence, SIGQUIT/SIGTSTP restoration, cell-width content, bounded queue, retries, arguments) |
| [factory-web-viewer-cards.test.ts](bootstrap/factory-web-viewer-cards.test.ts) | Factory cards and sidebar status |
| [factory-web-viewer-deletion.test.ts](bootstrap/factory-web-viewer-deletion.test.ts) | Deleted and damaged factories |
| [factory-web-viewer-queue.test.ts](bootstrap/factory-web-viewer-queue.test.ts) | Queue and receipts |
| [factory-web-viewer-inspect.test.ts](bootstrap/factory-web-viewer-inspect.test.ts) | Inspect and definition view |
| [factory-web-viewer-live.test.ts](bootstrap/factory-web-viewer-live.test.ts) | Live graph |
| [factory-web-viewer-graph-panel.test.ts](bootstrap/factory-web-viewer-graph-panel.test.ts) | Graph node panel, durations, legend |
| [factory-web-viewer-output.test.ts](bootstrap/factory-web-viewer-output.test.ts) | Attempt output, scrubbing and bounds |
| [factory-web-viewer-requests-proposals.test.ts](bootstrap/factory-web-viewer-requests-proposals.test.ts) | Requests and proposals views |
| [factory-web-viewer-steering.test.ts](bootstrap/factory-web-viewer-steering.test.ts) | Steering notes |
| [factory-web-viewer-stats.test.ts](bootstrap/factory-web-viewer-stats.test.ts) | Stats tab |
| [factory-web-viewer-metrics.test.ts](bootstrap/factory-web-viewer-metrics.test.ts) | Metrics endpoint |
| [factory-web-viewer-sec-fixes.test.ts](bootstrap/factory-web-viewer-sec-fixes.test.ts) | Regressions for review findings (disconnects, budgets) |

### B14. Test support

Folder: `bootstrap/test-support/`

| File | Description |
| --- | --- |
| [chain-fixture.ts](bootstrap/test-support/chain-fixture.ts) | Drives real workers through a fake Herdr |
| [opened.ts](bootstrap/test-support/opened.ts) | Records the files and directories a call opens |
| [delegate-adapter.ts](bootstrap/test-support/delegate-adapter.ts) | Fake delegate adapter doubles |
| [fake-delegate-harness](bootstrap/test-support/fake-delegate-harness) | Scripted fake delegate executable |
| [fake-hc.ts](bootstrap/test-support/fake-hc.ts) | Stateful fake `hc` executor |
| [fake-hc-bin.mjs](bootstrap/test-support/fake-hc-bin.mjs) | Executable fake `hc` binary for process-seam tests (`server status`, `run`, `get`, `ls`, `kill`, `rm`, `send`, detached background launchers) |
| [fake-hc-path.ts](bootstrap/test-support/fake-hc-path.ts) | Test helper placing `fake-hc-bin.mjs` on `PATH` and inspecting recorded calls, terminals, and sent messages |
| [factory-run-fixture.ts](bootstrap/test-support/factory-run-fixture.ts) | Shared fixture of the `pi-factory run` tests |
| [stub-agent-node.ts](bootstrap/test-support/stub-agent-node.ts) | Stands in for an agent node under the fake `hc`: asks for direction, or idles |
| [factory-ladder-helpers.ts](bootstrap/test-support/factory-ladder-helpers.ts) | Shared factory ladder helpers |
| [factory-viewer-fixture.ts](bootstrap/test-support/factory-viewer-fixture.ts) | Proves the viewer leaves state unchanged |
| [factory-viewer-manual-fixture.ts](bootstrap/test-support/factory-viewer-manual-fixture.ts) | Builds a factory fixture for manual viewer acceptance |
| [factory-viewer-live-child.ts](bootstrap/test-support/factory-viewer-live-child.ts) | Child process that runs viewer requests |
| [factory-intervention-child.ts](bootstrap/test-support/factory-intervention-child.ts) | Child process for direction interruption tests |
| [factory-launch-child.ts](bootstrap/test-support/factory-launch-child.ts) | Child process for factory launch |
| [factory-publish-child.ts](bootstrap/test-support/factory-publish-child.ts) | Child process killed around publication commit |
| [factory-submit-child.ts](bootstrap/test-support/factory-submit-child.ts) | Child process for submit, resume and receipt |
| [factory-version-child.ts](bootstrap/test-support/factory-version-child.ts) | Child process for version update and admission durability |
| [launch-child.ts](bootstrap/test-support/launch-child.ts) | Child process for cross-process launch |
| [claim-contender.ts](bootstrap/test-support/claim-contender.ts) | Child process for handoff claim races |
| [lock-contender.ts](bootstrap/test-support/lock-contender.ts) | Child process for run lock races |
| [pane-wake-contender.ts](bootstrap/test-support/pane-wake-contender.ts) | Child process for wake-up races |
| [steering-contender.ts](bootstrap/test-support/steering-contender.ts) | Child process for steering races |
| [capture-provider-request.ts](bootstrap/test-support/capture-provider-request.ts) | Captures the request Pi sends to the provider |
| [claude-auth-status-fixtures.ts](bootstrap/test-support/claude-auth-status-fixtures.ts) | Captured, redacted `claude auth status` output |
| [host-pin.ts](bootstrap/test-support/host-pin.ts) | Pins or clears the Host backend in a test environment |
| [schema-baseline.ts](bootstrap/test-support/schema-baseline.ts) | Measured tool schema size budget |
| [typecheck-suite.ts](bootstrap/test-support/typecheck-suite.ts) | Production type check against an installed Pi |
| [hc-live-core.ts](bootstrap/test-support/hc-live-core.ts) | Live hc: core control and safe teardown |
| [hc-live-env.ts](bootstrap/test-support/hc-live-env.ts) | Live hc: isolated environment and systemd shims |
| [hc-live-findings.ts](bootstrap/test-support/hc-live-findings.ts) | Live hc: records observed behaviour and status shapes |
| [hc-live-terminal.ts](bootstrap/test-support/hc-live-terminal.ts) | Live hc: PTY fixture |
| [previous-session-store.ts](bootstrap/test-support/previous-session-store.ts) | Frozen previous-release reader for compatibility tests |
| [previous-v2-session-store.ts](bootstrap/test-support/previous-v2-session-store.ts) | Frozen reader, versions 1 and 2 |
| [previous-v3-session-store.ts](bootstrap/test-support/previous-v3-session-store.ts) | Frozen reader, graph version 3 |
| [previous-v4-session-store.ts](bootstrap/test-support/previous-v4-session-store.ts) | Frozen reader, fan-out v3 and joins v4 |
| [previous-v5-session-store.ts](bootstrap/test-support/previous-v5-session-store.ts) | Frozen reader from before automatic cleanup |
| [previous-v5-095d12b-session-store.ts](bootstrap/test-support/previous-v5-095d12b-session-store.ts) | Frozen reader from before graph decisions |
| [previous-command-execution-handle.ts](bootstrap/test-support/previous-command-execution-handle.ts) | Version 1 command handle |
| [fixtures/default-provider-prompt.txt](bootstrap/test-support/fixtures/default-provider-prompt.txt) | Expected default provider prompt |
| [fixtures/previous-review-report.json](bootstrap/test-support/fixtures/previous-review-report.json) | Review report in the previous format |
| [fixtures/stall-evidence/genuine-stall-oscillation.json](bootstrap/test-support/fixtures/stall-evidence/genuine-stall-oscillation.json) | Stall history: oscillating blockers |
| [fixtures/stall-evidence/genuine-stall-resubmitted.json](bootstrap/test-support/fixtures/stall-evidence/genuine-stall-resubmitted.json) | Stall history: unchanged resubmission |
| [fixtures/stall-evidence/progress-12-to-1.json](bootstrap/test-support/fixtures/stall-evidence/progress-12-to-1.json) | Stall history: real progress |
| [fixtures/stall-evidence/repeated-text-no-independent-evidence.json](bootstrap/test-support/fixtures/stall-evidence/repeated-text-no-independent-evidence.json) | Stall history: repeated text, no other evidence |
| [fixtures/stall-evidence/repeated-text-with-progress.json](bootstrap/test-support/fixtures/stall-evidence/repeated-text-with-progress.json) | Stall history: repeated text with progress |
| [fixtures/stall-evidence/shrinking-set-without-progress.json](bootstrap/test-support/fixtures/stall-evidence/shrinking-set-without-progress.json) | Stall history: fewer blockers, no progress |

## factory

### F1. Core operations and storage

Folder: `factory/`

| File | Description |
| --- | --- |
| [operations.ts](factory/operations.ts) | `factoryOperations` facade that dispatches to the workflow modules |
| [storage.ts](factory/storage.ts) | Sole SQLite owner: schema, migrations, row decoding |
| [inspection.ts](factory/inspection.ts) | Passive read operations and checkout-hold evidence |
| [authority.ts](factory/authority.ts) | Which Pi session manages a factory |
| [management.ts](factory/management.ts) | Takeover, resume, stop and delete |

### F2. Publishing, admission and launch

Folder: `factory/`

| File | Description |
| --- | --- |
| [draft.ts](factory/draft.ts) | Rejects unknown settings in a draft |
| [publication.ts](factory/publication.ts) | Publish, update and restore definition versions |
| [templates.ts](factory/templates.ts) | Bundled and user blueprint templates |
| [admission.ts](factory/admission.ts) | Submit, validate and discard inputs |
| [editor.ts](factory/editor.ts) | TUI editor for writing a raw brief |
| [launch.ts](factory/launch.ts) | Launch or retry an input |
| [scheduler.ts](factory/scheduler.ts) | Settles finished work, then dispatches the queue head |

### F3. Settlement and follow-up

Folder: `factory/`

| File | Description |
| --- | --- |
| [settlement.ts](factory/settlement.ts) | Settle, cancel, clear holds, redeliver handoffs, restarts |
| [requests.ts](factory/requests.ts) | List and answer human-direction requests |
| [proposals.ts](factory/proposals.ts) | Propose, confirm, reject and retire learned constraints |
| [outcomes.ts](factory/outcomes.ts) | Human outcome records after settlement |
| [restart-report.ts](factory/restart-report.ts) | Builds the previous-run report for a Restart |
| [queue.ts](factory/queue.ts) | Queue view and `/factory queue` table |
| [telemetry.ts](factory/telemetry.ts) | Read-only metrics for inspect and the viewer |

### F4. Templates and test gate

Folder: `factory/`

| File | Description |
| --- | --- |
| [templates/code-droid-fast.json](factory/templates/code-droid-fast.json) | Fast coding blueprint: scout, implementer and command checks (protected-test gate) |
| [templates/code-droid-verified.json](factory/templates/code-droid-verified.json) | Coding blueprint: scout, planner, implementer and reviewer |
| [templates/review-droid.json](factory/templates/review-droid.json) | Review blueprint: context mapper, three reviewers and a synthesizer |
| [templates/shared-code-droid.json](factory/templates/shared-code-droid.json) | Personas and nodes shared by the code-droid blueprints |
| [protected-test-gate.ts](factory/protected-test-gate.ts) | `node:test` gate run before and after the build |
| [protected-test-reporter.mjs](factory/protected-test-reporter.mjs) | Test reporter used by the gate |

### F5. Viewer process

Folder: `factory/`

| File | Description |
| --- | --- |
| [viewer-command.ts](factory/viewer-command.ts) | `/factory viewer`: start, stop and status of the detached server |
| [viewer/cli.ts](factory/viewer/cli.ts) | Entry point of the viewer process |
| [viewer/server.ts](factory/viewer/server.ts) | Loopback-only, GET-only HTTP server |
| [cli.ts](factory/cli.ts) | Entry point of the plain-Node [`pi-factory` CLI](docs/factory-guide.md#pi-factory-command-reference), invoked by the root `pi-factory` wrapper |
| [daemon.ts](factory/daemon.ts) | Daemon control socket server/client, protocol framing, lockfile, `pi --mode rpc` wrapper, confirmation prompt, and worker-session guard |
| [run.ts](factory/run.ts) | `pi-factory run`: private manager, Ctrl-C and signals, release, result and exit code |
| [run-wait.ts](factory/run-wait.ts) | What `run` waits for, and why it stops early |
| [run-prompt.ts](factory/run-prompt.ts) | The terminal question `run` asks for a Direction request |
| [run-manager.ts](factory/run-manager.ts) | What the private manager refuses, and the marker that tells `status` a run manages a factory |
| [status.ts](factory/status.ts) | Read-only terminal status projection reusing the viewer snapshot, and the shared status wording |
| [status-view.ts](factory/status-view.ts) | The one text layout behind `pi-factory status` and `monitor`: list, detail, and which blocks a short pane keeps |
| [terminal-text.ts](factory/terminal-text.ts) | Colour rules, cell-width fitting and wrapping for terminal rows |

### F6. Viewer data and client

Folder: `factory/viewer/`

| File | Description |
| --- | --- |
| [attempt-resolution.ts](factory/viewer/attempt-resolution.ts) | Verified resolution of run, node and attempt evidence |
| [summary.ts](factory/viewer/summary.ts) | Per-factory summary for the factory list |
| [inspect.ts](factory/viewer/inspect.ts) | Inspect view and attention summary |
| [queue.ts](factory/viewer/queue.ts) | Queue and receipt snapshots |
| [live.ts](factory/viewer/live.ts) | Live graph snapshot |
| [output.ts](factory/viewer/output.ts) | Bounded and scrubbed attempt output |
| [requests.ts](factory/viewer/requests.ts) | Requests view |
| [proposals.ts](factory/viewer/proposals.ts) | Proposals view |
| [steering.ts](factory/viewer/steering.ts) | Steering notes view |
| [metrics.ts](factory/viewer/metrics.ts) | Metrics endpoint adapter over telemetry |
| [sanitize.ts](factory/viewer/sanitize.ts) | Path redaction and text sanitizing |
| [assets/index.html](factory/viewer/assets/index.html) | Page shell |
| [assets/app.js](factory/viewer/assets/app.js) | Browser client |
| [assets/safe.js](factory/viewer/assets/safe.js) | Safe rendering, labels and validation helpers |
| [assets/style.css](factory/viewer/assets/style.css) | Local style overrides |
| [assets/vendor/materialize/materialize.min.css](factory/viewer/assets/vendor/materialize/materialize.min.css) | Vendored Materialize CSS |
| [assets/vendor/materialize/README.md](factory/viewer/assets/vendor/materialize/README.md) | Note on the vendored copy |
| [assets/vendor/materialize/LICENSE](factory/viewer/assets/vendor/materialize/LICENSE) | Materialize licence |

## Largest source files

Candidates for splitting. Line counts are a snapshot taken when this index was written.

| File | Lines |
| --- | --- |
| [factory/viewer/assets/app.js](factory/viewer/assets/app.js) | 5851 |
| [bootstrap/observation.ts](bootstrap/observation.ts) | 5194 |
| [bootstrap/worker.ts](bootstrap/worker.ts) | 4536 |
| [bootstrap/repair-cleanup.ts](bootstrap/repair-cleanup.ts) | 3481 |
| [bootstrap/planning.ts](bootstrap/planning.ts) | 2850 |
| [factory/storage.ts](factory/storage.ts) | 2663 |
| [bootstrap/node-runner.ts](bootstrap/node-runner.ts) | 2581 |
| [bootstrap/session-store.ts](bootstrap/session-store.ts) | 2468 |
| [factory/inspection.ts](factory/inspection.ts) | 2454 |
| [factory/viewer/assets/safe.js](factory/viewer/assets/safe.js) | 2400 |
