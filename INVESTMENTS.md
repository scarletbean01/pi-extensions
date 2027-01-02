# Bootstrap investment priorities

**Bootstrap is for configuring a factory graph and managing it. Invest first in making both possible from the terminal, for any factory.** The runtime is well ahead of the tools for defining a graph and operating it.

Status as of 2027-01-02, starting from commit `93862db`. Based on the code, local docs, `BUGS.md`, and local run records. This is not a security audit or a fresh benchmark. The local `pi-dev` factory is temporary: its runs are used here only as evidence about the platform.

## What to preserve

- **A configurable execution engine.** Static DAGs with fan-out and joins, bounded review loops, Pi agents, deterministic commands, and headless delegates. The managed factory layer adds version-bound input queues, restarts, and human Direction requests without making every direct run a managed factory.
- **Evidence over inference.** Keep delivery separate from acceptance, resource closure separate from execution settlement, and agent-reported success separate from current verification. A missing heartbeat or closed pane is not proof a writer stopped. A request ID deduplicates launch requests; it does not make side effects exactly-once.
- **Explicit trade-offs.** Shared checkouts preserve the local editing workflow. Versioned definitions freeze the resolved workflow and declared policy, not the checkout, installed binaries, or extension contents.

## Where the app stands

| Area | State now |
| --- | --- |
| Execution engine | **Strong:** static graphs, joins, bounded loops, three node kinds, versioned definitions, queues, restarts |
| Seeing why a run is stuck | **Shipped:** recorded node errors, one next command, `pi-factory receipt`, retained failure traces ([ADR 0023](docs/adr/0023-retain-bounded-failure-evidence.md)) |
| Configuring a graph | **Weak in the terminal:** `pi-factory apply` is the main path. Templates and previews need Pi |
| Managing a factory | **Split:** everyday commands are in `pi-factory`; several others exist only as `/factory` in Pi |
| Workspace and security isolation | **Not started** |
| Workload baseline | **Partial:** telemetry shipped; the [benchmark](docs/token-benchmark/README.md) covers read-only work only |

## P0: Configure a graph without guesswork

Specified in [Create, validate and review a Factory file](.scratch/factory-file-authoring/spec.md).

Today the [guide](docs/factory-guide.md) tells a terminal user to start from a template by opening `/factory publish --template` in Pi, copying the expanded JSON, and cancelling. `apply` needs a running daemon and does not expand templates. Graph dry runs exist only through the `bootstrap_generate` tool in Pi.

1. **Validate and preview a Factory file without publishing it or needing the daemon.** Show the graph, each node's resolved model, tools, write scope and limits, worst-case attempts, and the first problem in each node, with its place in the file. Reuse the existing planner; do not write a second validator.
2. **Start from a template in the terminal.** Write an expanded, editable Factory file from the built-in and user templates. Add a minimal graph with one agent and one command gate.
3. **Show what an update changes** before `apply` publishes it, by node, including changes that come from a Persona or model alias.

**Measure:** time and attempts from an empty directory to a first accepted run, and errors found by validation rather than by a run.

## P0: Manage every factory from one place

These are Pi-only today: `metrics`, `outcome`, `settle`, `recover-node`, `restore`, `delete`, and constraint proposals. Bring them to `pi-factory` in order of need: first `settle` and `recover-node`, which an operator needs when something is stuck, then `restore` and `metrics`. Keep one implementation behind both interfaces, and keep the same confirmations.

**Measure:** operator tasks that still require opening Pi.

## P1: Let the graph express what real workflows need

Local runs exposed two platform gaps. Each would affect any factory:

- **Environment requirements.** One run passed review and then failed because agents got Node 22 and the tests needed 26. A definition should be able to declare required tools and versions, checked before the first node starts. The local Node install is fixed; the missing check is not.
- **Delegate fallback.** Another run ended on a provider limit. The adapters already classify `rate-limit`, but delegate nodes have no ladder or fallback, and Restart reruns the whole plan. Start with one optional fallback delegate per node.

Also consider a command gate and an agent review that both send work back to the same builder. Overlapping loops are rejected today, so a cheap failing test cannot be caught before paying for a review in the same loop. This needs an ADR, limited to nested loops with one shared target.

## P1: Close the recovery gaps that remain

These open entries in [`BUGS.md`](BUGS.md) can still mislead an operator or hold capacity:

| Bug | Problem | Checked for this review |
| --- | --- | --- |
| BUG-198 | Status shows the first attempt's Write scope after a ladder climbs (the one open P1) | No; `BUGS.md` marks it confirmed at `f7cf6b8` |
| BUG-221 | A crash during node recovery can leave it unable to resume | Yes: the hold is released before the recovery marker is written |
| BUG-202 | A held process group is not explained to the operator | Partly: the kept-hold note names no release steps |
| BUG-49 | Cancel after an interrupted launch releases write paths | No; needs a decision |
| BUG-248, 252, 256 | `--takeover`, `finish_run`, and failed Restart report the wrong thing | No; recorded as unconfirmed |

Confirm each before fixing it. Resolve BUG-49 first as a decision, since releasing a hold while a writer may resume breaks the rule above.

Also put the deterministic and typecheck suites behind an automatic gate, such as a pre-push hook: nine type errors reached `main` without one. The typecheck is ready for that. The deterministic suite still has tests that fail when the machine is busy (BUG-274 and BUG-275), so fix those first or the gate will be ignored. Record the tested Pi, `hc`, Herdr, and delegate CLI versions. The installed Pi is 1.12.0, outside the versions the typecheck accepts (1.5.x–1.8.0 and 1.10.0), although the runtime suite passes on it (100 of 100).

## P2: Isolation and baseline

- **Per-run worktree, as a graph option.** A failed run leaves its changes in the shared checkout for the next run to work around. Pilot one disposable worktree per run, pinned to a base commit, with a trusted integration step that rejects a moved base. Keep the shared checkout as the default. A worktree does **not** isolate credentials, processes, or the network.
- **Trusted verifier or sandbox.** Start only for a real trust-boundary requirement: a fresh network-disabled verifier, gate policy from a trusted base, verification bound to the exact candidate. Never fall back silently if setup fails.
- **Baseline.** Add a regression fix, a multi-file change, and an interrupted run to the benchmark.

## Deferred

- [Issue intake and export](.scratch/factory-intake-export) and [CI/CD nodes](.scratch/cicd-nodes): ticketed and marked ready, but configuring and managing a graph comes first.
- General cyclic routing and graph mutation. Revisit only for a real workflow the current model cannot express.

**First move:** validate and preview a Factory file from the terminal. Templates, update diffs, and environment requirements all build on it.
