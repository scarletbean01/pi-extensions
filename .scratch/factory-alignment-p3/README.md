# Factory alignment P3 tickets

Source spec: [`../factory-alignment/spec-p3.md`](../factory-alignment/spec-p3.md). Decisions: [`../factory-alignment/map.md`](../factory-alignment/map.md). Tickets are local markdown under `issues/`, numbered in dependency order; a ticket is takeable when everything in its **Blocked by** is `done`.

**External prerequisite:** the P0 build ([`../factory-alignment-p0/`](../factory-alignment-p0/README.md)) must be merged before tickets 01 and 03 start: ticket 01 needs the module split and capture-outside-the-release-hook seam, and ticket 03 needs the bounded snapshot primitive.

| # | Ticket | Blocked by | Suggested builder |
| --- | --- | --- | --- |
| 01 | Pin factory knowledge at launch | P0 | hydrogen high |
| 02 | On-demand knowledge retrieval for every node | 01 | hydrogen high |
| 03 | Held-out checks in `/factory review-proposal` | P0 | hydrogen high |
| 04 | P3 acceptance and docs sweep | 01, 02, 03 | luna xhigh |

Frontier at start (after P0): 01, 03. Each ticket updates the docs it touches; ticket 04 is the final sweep.

**Schema batching rule:** P3 takes no SQLite change and exactly one manifest and task-input bump, introduced in ticket 01 and used by no other P3 ticket. That bump goes to the version after whatever [P2 ticket 01](../factory-alignment-p2/issues/01-batched-completion-and-store-bump-with-token-ledger.md) shipped. If P2 ticket 01 has not merged when ticket 01 starts, take the next free manifest version, and record in both specs and tickets that P2's completion field rides the following bump. Settle which applies before ticket 01 starts.
