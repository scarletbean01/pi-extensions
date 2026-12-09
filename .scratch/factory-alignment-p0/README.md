# Factory alignment P0 tickets

Source spec: [`../factory-alignment/spec-p0.md`](../factory-alignment/spec-p0.md). Decisions: [`../factory-alignment/map.md`](../factory-alignment/map.md). Tickets are local markdown under `issues/`, numbered in dependency order; a ticket is takeable when everything in its **Blocked by** is `done`.

| # | Ticket | Blocked by | Suggested builder |
| --- | --- | --- | --- |
| 01 | Add the `typecheck` suite | none | luna xhigh |
| 02 | Clear the `bootstrap/` type baseline | 01 | luna xhigh |
| 03 | Clear the remaining baseline, gate `all` | 01, 02 | luna xhigh |
| 04 | Split factory operations, part 1 | none | hydrogen high |
| 05 | Split factory operations, part 2 | 04 | hydrogen high |
| 06 | Split lifecycle, part 1 | none | hydrogen high |
| 07 | Split lifecycle, part 2 | 06 | hydrogen high |
| 08 | Snapshot capture and verification v3 | none | hydrogen high |
| 09 | Lane snapshot v2 | 08 | hydrogen high |
| 10 | Per-attempt Write scope, warning-only | 08 | hydrogen high |
| 11 | Blocking Write scope outcomes | 10 | hydrogen high |
| 12 | Freeze mode at publication | 04, 10 | luna xhigh |
| 13 | Checkout-exclusive observation | 06, 10 | hydrogen high |
| 14 | Risk lane loop baseline protection | 09, 13 | hydrogen high |
| 15 | 100k-file benchmark and latency ceiling | 08, 09 | luna xhigh |
| 16 | P0 acceptance and docs sweep | 03, 05, 07, 11, 12, 14, 15 | luna xhigh |

Frontier at start: 01, 04, 06, 08. Each ticket updates the docs it touches; ticket 16 is the final sweep.
