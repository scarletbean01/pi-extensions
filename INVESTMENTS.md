# Bootstrap investment priorities

**Keep Bootstrap as the control plane. Invest first in making runs easier to operate, then in isolating execution where the use case warrants it.** `pi-dev` is one factory definition, not the platform baseline. This is a proposal based on the local docs, ADRs, and earlier GitHub survey, not a security audit or a fresh benchmark.

## What to preserve

- **A configurable execution engine.** Static DAGs with fan-out and joins, bounded review loops, Pi agents, deterministic commands, and headless delegates already cover most of the workflows in the survey. The managed factory layer adds version-bound input queues, restarts, and human Direction requests without making every direct run a managed factory.
- **Evidence over inference.** Keep delivery separate from acceptance, resource closure separate from execution settlement, and agent-reported success separate from current verification. A missing heartbeat or closed pane is not proof a writer stopped. A request ID deduplicates launch requests; it does not make side effects exactly-once.
- **Explicit trade-offs.** Shared checkouts preserve the local editing workflow. Versioned definitions freeze the resolved workflow and declared policy, not the checkout, installed binaries, or extension contents. Bounded loops, stable prompt prefixes, and deterministic command nodes keep cost and behavior easier to reason about.

## P0 — Make failure recovery routine

Build on the [current status and stuck-run work](.scratch/stuck-run-reporting/spec.md), rather than introducing a second recovery interface. The earlier `pi-dev` inspection showed why this matters: settlement withheld capacity while local execution could still resume. Holding capacity was the correct safe default; identifying the remaining process and the next safe action was the operator's burden.

- For each stuck run, show the first actionable blocker, the exact node and attempt, what is known versus unconfirmed, and one safe next command or what the operator is waiting for. Keep detailed evidence available without burying the action. Reuse the same reasoning across `status`, `monitor`, and machine-readable output.
- Test a small set of complete recovery journeys: interrupted launch before release, result saved but handoff not accepted, daemon restart during a hold, and cancellation with a surviving process. Assert that status is read-only, uncertain work is not replayed, and capacity is not released while a writer may resume. Distinguish a healthy human wait from a stuck run.
- Add one documented smoke path for each supported Host and delegate adapter, with tested runtime versions and explicit gaps. Extend the existing test runner rather than creating a second compatibility suite.

**Measure:** operator steps and elapsed time to find the blocker and reach a safe resolution. Unsafe advice or premature capacity release is a regression even if recovery gets faster.

## P1 — Separate workspace isolation from security isolation

Today, `shared_cwd` is useful for trusted local work. Blocking Write scope detects observable net changes **after** execution; it does not prevent or roll back writes. Checkout-exclusive observation also serializes participating work on the same checkout when blocking Write scope or active Risk lanes require attribution. These are two different reasons to add an opt-in execution mode:

| Need | First experiment | Trade-off |
| --- | --- | --- |
| Protect the operator's checkout and let independent briefs run in parallel | One disposable worktree per run, pinned to a base commit. Start with one builder and one trusted integration step that rejects a moved base or conflicting change. Prove cancellation and cleanup affect only run-owned resources. | More checkout and integration work; a Git worktree does **not** isolate credentials, processes, or the network. Defer per-node worktrees until per-run isolation proves useful. |
| Verify a candidate without trusting the building agent | One fresh, network-disabled verifier with dependencies preloaded, gate policy loaded from a trusted base, and verification bound to the exact candidate and base. Recheck that identity before integration; keep push/merge authority out of the builder when adding remote delivery. | Images and dependency preparation cost time. An offline verifier does **not** sandbox the builder. If untrusted execution is required, separately pilot an OS-enforced runner with scoped mounts, credentials, network policy, and verified process teardown. |

Use the existing [runner](docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md) and [checkout observation](docs/adr/0022-separate-ladder-ownership-from-checkout-observation.md) boundaries. Keep shared checkout as the default. Make workspace and runner policies independently selectable, and never silently fall back from isolation if setup fails. [AgentRail](https://github.com/agentrail-co/software-factory) is a useful reference for the verifier and credential split; its documented guarantees are not a substitute for testing our own boundary.

**Measure:** verified throughput on two independent briefs, integration conflicts, cancellation/cleanup failures, and the time overhead of isolation. A candidate must not be able to weaken the policy that grades it; a different candidate must not inherit approval.

## P1 — Build a repeatable workload baseline

Reuse the [token benchmark](docs/token-benchmark/README.md) and existing factory telemetry. Pin starting commits and use independently checked acceptance criteria. Start with a read-only review, a regression fix, and a multi-file change. Compare a single capable agent, a minimal Bootstrap graph with a command gate, and a cross-harness review loop. Add a separate interrupted-run scenario for recovery.

Record accepted changes out of all submitted briefs, interventions, attempts, elapsed time split into queue/launch/active work, tokens with coverage, and snapshot wall time on representative disk-backed checkouts. Record missing evidence as unavailable, not zero. Use the results to decide whether to optimize startup, snapshotting, or model ladders; do not weaken verification freshness merely to reduce scan time.

## P2 — Reduce adoption friction; defer graph expansion

- Make one starter factory work from a fresh install with a documented `apply → run → status` path, explicit prerequisites, and a no-push default. Let actual onboarding failures determine what belongs in CLI preflight. Keep `pi-dev` as an example alongside a minimal command-gated graph, not the reference architecture.
- Add issue intake or PR delivery only when repeated manual work justifies it. Start with opt-in draft PRs; preserve trusted checks and explicit authority for external writes. [Machinist](https://github.com/owainlewis/machinist) and [Archon](https://github.com/coleam00/Archon) are references for this operator experience, not reasons to replace the runtime.
- Don't add general cyclic routing, arbitrary graph mutation, or overlapping loops to match other products. Revisit [bounded child expansion](docs/adr/0011-bounded-hierarchical-child-expansion.md) only with a real workflow the current model cannot express economically. Treat [Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) as design input until a concrete interoperability need justifies mapping its semantics.

**First move:** finish the stuck-run operator path and use its recovery fixtures as a release gate. Run the workload baseline in parallel with that work. Choose the first isolation pilot by the actual pain: worktrees for checkout interference and throughput; trusted verification or sandboxing for a hard trust-boundary requirement.
