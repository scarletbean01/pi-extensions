# Factory alignment P2 tickets

Source spec: [`../factory-alignment/spec-p2.md`](../factory-alignment/spec-p2.md). Decisions: [`../factory-alignment/map.md`](../factory-alignment/map.md). Tickets are local markdown under `issues/`, numbered in dependency order; a ticket is takeable when everything in its **Blocked by** is `done`.

**External prerequisite:** the P0 build ([`../factory-alignment-p0/`](../factory-alignment-p0/README.md)), in particular the factory operations and lifecycle module split, must be merged before tickets 01 and 02 start. The read-only projection seam does not exist without it.

| # | Ticket | Blocked by | Suggested builder |
| --- | --- | --- | --- |
| 01 | Batched v10 completion and v14 store bump with the token ledger | P0 | hydrogen high |
| 02 | Read-only projection, store-only metrics and `/factory metrics` | P0 | hydrogen high |
| 03 | Run-evidence metrics with typed unavailability | 02 | hydrogen high |
| 04 | `/factory outcome` and quality coverage in the report | 01, 03 | hydrogen high |
| 05 | Viewer metrics endpoint and summary card | 04 | hydrogen high |
| 06 | P2 acceptance and docs sweep | 01, 02, 03, 04, 05 | luna xhigh |

Frontier at start (after P0): 01, 02. Each ticket updates the docs it touches; ticket 06 is the final sweep.

**Batching rule:** P2 takes exactly one `WorkerCompletion` bump (v10) and one SQLite bump (v14), both introduced together in ticket 01. No other P2 ticket may add a version bump. If P3 ships before P2, the P3 spec records that P3 takes the v10 manifest bump and P2's completion field rides the next; resolve that ordering before starting ticket 01.
