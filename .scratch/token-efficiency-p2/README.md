# Bootstrap Token Efficiency P2 tickets

Source spec: [`./spec.md`](./spec.md). Tickets are local markdown under `issues/`, numbered in dependency order; a ticket is takeable when everything in its **Blocked by** is `done`.

| # | Ticket | Blocked by |
| --- | --- | --- |
| 01 | [Clean dispatcher status, report, and dry-run plan formatting](./issues/01-clean-dispatcher-status-and-plan-formatting.md) | — |
| 02 | [Cache-safe lazy tool activation and blocking `bootstrap_generate` (`wait_ms`)](./issues/02-lazy-activation-and-blocking-bootstrap-generate.md) | 01 |
| 03 | [Stat-only pre-check for oversized write-scope snapshots](./issues/03-stat-only-snapshot-precheck.md) | — |
| 04 | [Agent context deduplication and `<model>` prompt stripping](./issues/04-agent-context-dedup-and-model-strip.md) | — |
| 05 | [Interleaved token benchmark verification and docs sweep](./issues/05-interleaved-benchmark-and-docs-sweep.md) | 01, 02, 03, 04 |

State on 2026-12-22: 02, 03 and 04 are `done`; 01, 05 and 06 ([join lost-handoff race](./issues/06-investigate-join-lost-handoff-race.md), opened by 05) are `done with exceptions`. Each ticket ends with its evidence.
