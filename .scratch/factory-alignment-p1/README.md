# Factory alignment P1 tickets

Source spec: [`../factory-alignment/spec-p1.md`](../factory-alignment/spec-p1.md). Decisions: [`../factory-alignment/map.md`](../factory-alignment/map.md). Tickets are local markdown under `issues/`, numbered in dependency order; a ticket is takeable when everything in its **Blocked by** is `done`.

**External prerequisite:** the P0 build ([`../factory-alignment-p0/`](../factory-alignment-p0/README.md)), in particular mechanical blocking **Write scope** and shared snapshot evidence, must be merged before ticket 01 starts. The protected-test guarantee does not exist without it.

| # | Ticket | Blocked by | Suggested builder |
| --- | --- | --- | --- |
| 01 | Publish from a bundled template, starting with `review-droid` | P0 | hydrogen high |
| 02 | `code-droid-fast` with protected tests and the acceptance auditor | 01 | hydrogen high |
| 03 | `code-droid-verified` with a gated LLM reviewer | 02 | hydrogen high |
| 04 | P1 acceptance and documentation sweep | 01, 02, 03 | luna xhigh |

Frontier at start (after P0): 01. Each ticket updates the docs it touches; ticket 04 is the final sweep.

**Delivery decision (recorded with the operator):** a template carries its **Persona** definitions inline in the draft, and the publish path resolves them from the draft and freezes them in the retained definition. Nothing is written to `.pi/agents/`, and a template persona never collides with an operator's own persona of the same name. The inline-persona field is optional on the draft and adds no SQLite or manifest version bump.
