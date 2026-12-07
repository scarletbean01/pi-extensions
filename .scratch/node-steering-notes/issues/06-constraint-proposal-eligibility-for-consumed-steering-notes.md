# 06: Post-run Constraint proposal eligibility for consumed Steering notes

**What to build:** Extend post-run **Constraint proposal** eligibility verification for **Software factory** runs so that any finished factory run with at least one durably `consumed` **Steering note** qualifies under human-intervention eligibility (`kind: "intervention"`), allowing recurring runtime steering to be proposed as a reusable **Learned constraint** subject to existing human confirmation.

**Blocked by:** 01 (Core steering store, inline `/bootsteer`, and Waiting/Parked delivery)

**Status:** ready-for-agent

- [ ] A finished **Software factory** run that had no revisions and no **Direction requests**, but had at least one durably `consumed` **Steering note**, satisfies `factory_propose_constraint` eligibility under `kind: "intervention"` using a canonical evidence reference (`steering:<note_id>`).
- [ ] Eligibility verification checks the durable steering note and exclusive claim records in the run's session directory (validating `task_id`, `node_id`, `attempt_id`, and valid claim presence) so forged, `pending`, `cancelled`, or `unconsumed` steering references fail closed and never unlock proposal eligibility.
- [ ] Existing `factory_constraint_proposals` SQLite schema version 12, record-digest verification, deduplication, conflict detection, and human-confirmation workflows (`/factory review-proposal`, `/factory retire-constraint`, `/factory resolve-conflict`) continue working with zero schema migration and without modifying any **Factory definition version**.
- [ ] When a run's session directory has been removed (`session_dir_removed`), attempting to propose a constraint referencing a steering note whose durable evidence cannot be verified fails closed cleanly.
- [ ] Factory constraint-proposal tests (`factoryOperations`) verify that consumed **Steering notes** unlock `kind: "intervention"` proposals end-to-end (through confirmation into `.pi/constraints.json`) while `cancelled`, `unconsumed`, mismatched-attempt, or missing-evidence steering references are rejected.
