# Spec: command nodes in direct-run review loops, and a widget that survives convoluted graphs

Prepared 2026-12-05. Evidence: `findings/cmd-findings.md` and `findings/widget-findings.md` (diagnoses by an agy planner; spot-checked by the orchestrator, builders must re-verify each cited line before changing it). Vocabulary: `GLOSSARY.md` (**Direct run**, **Loop badge**, **Command node**, **Run graph**). Design contract: `GRAPH-SPEC.md` (§3 plan model, §5 revisions, §9 observability), ADR 0007 (command decision nodes), ADR 0004 (host seam).

## Problem

0. When a command node is first in the graph, the node after it can stall until `dependency_wait_timeout_ms` (a release-barrier race, ticket 00).
1. A **direct run** (launched by `bootstrap`, no factory) accepts command nodes in planning, launch, status, cancel and cleanup, but a command node inside a **review loop** misbehaves there: it crashes on attempt 2 when learned constraints are on, it loses the reviewer's feedback in graph topology, it hangs instead of settling `blocked` when an upstream loop ends, it cannot be restarted while parked, and its handoffs lack the fallbacks an agent worker has. The factory path hides some of these because `isManagedWorker` takes a different branch.
2. The live widget (`/bootgraph`, `bootstrap/graph-view.ts`) falls back to vertical for planar graphs that would fit, overlaps loop text onto connectors, draws a wrong `up_skew` glyph, silently drops nodes in vertical mode, and inverts loop order when it cuts a cycle.

## Decisions (settled in the grilling session, 2026-12-05)

- **Parity rule.** A direct run's command node behaves like a factory run's command node wherever the factory only adds supervision (durable evidence, `/factory` commands, durable publication). Differences are allowed only where the factory itself is the cause (`/factory clear`, durable publication).
- **P2/P3 items are deferred** to one cleanup ticket (06): pure-command plans needing `coms.ts`, session model in the pure-command fingerprint, the Node 26+ floor, `bootstrap_generate` description and `/boot` help, `bootstrap_report` dropping `command_evidence`, `persona` label for command nodes in peer data, mixed legacy `name` + command validation, live `hc` test for a command node.
- **Widget never loses information.** Every node is either drawn or counted in an explicit `+N more`. The vertical fallback wraps rows instead of truncating, keeps colour, and attributes each loop badge to its own node. This is a property test.
- **Visual contract.** Any graph that renders cleanly in horizontal mode today keeps a byte-identical drawing. Only graphs that currently fall back to vertical, or whose horizontal drawing overlaps or is malformed, may change. The 23 snapshots in `bootstrap/graph-view.test.ts` stay unchanged unless a snapshot encodes a defect (then the ticket names it and updates it deliberately). The `GRAPH-SPEC.md` §9 parallel-loops example currently overlaps; it counts as a defect and may change.
- **Loop badge.** A loop-body node shows the compact `↺ n/m`. Only the decision node also shows its latest verdict. When width is tight, the verdict text is dropped before anything else.
- **Cycle cut.** A defensive cycle cut removes the feedback edge (the edge that points back at an ancestor in loop order), never a forward edge.

## Tickets

| # | Ticket | Blocked by |
| --- | --- | --- |
| 00 | A fast root command node's handoff is not dropped by a successor that is not yet released (reported stall) | none |
| 01 | Command nodes in direct-run review loops: attempt-2 input and reviewer feedback | none |
| 02 | Widget correctness: connectors, glyph, vertical losslessness, cycle cut, loop badge | none |
| 03 | Command nodes in direct-run loops: waiting, delivery and restart parity | 00, 01 |
| 04 | Widget layout: stay horizontal for skip edges, planar fan-out and general joins | 02 |
| 05 | Widget width compaction before vertical fallback | 04 |
| 06 | Command-node cleanup (P2/P3) | 03 |
| 07 | Docs, release notes and acceptance | 00–06 |

Ticket 00 is the user-reported stall (a command node first in the graph leaves the next node stuck) and runs first. The others run one at a time (see `ORCHESTRATION.md`).

## Testing decisions

- Command-node behaviour is tested the way `bootstrap/command-node.test.ts` already does (fixture runs, `command-runner.ts` subprocesses, no real model). A direct-run test must run the same graph in direct and factory-managed form where the diagnosis says only one of them worked, and assert identical outcomes.
- Widget behaviour is tested by rendering `GraphViewModel` fixtures through `renderGraph` at widths 60, 100 and 160, with ANSI stripped for structure assertions: each node appears or is counted, every connector glyph connects to its neighbours, no line exceeds the width, and the old snapshots still match. `findings/repro-graph-widget.ts` holds twelve convoluted fixtures to reuse.
- Run the focused test files plus `node bootstrap/run-tests.ts runtime` under a bounded timeout. Known baseline failures (3 in `hc-live-isolation`, 1 in `factory-intervention` as of the previous merge) must be unchanged; a builder who sees a different baseline reports it.

## Out of scope

Full Sugiyama rewrite or a general 2D cell-grid router (rejected: unreviewable in one ticket; tickets 04–05 extend the existing renderer behind the same `renderGraph` interface). Any change to persisted records, manifests or record versions. Changes to `/factory` behaviour.
