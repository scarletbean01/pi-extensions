# 02: Stable agent prompt prefix, loop-immutable `systemPrompt`, and prompt deduplication

**What to build:** Reorder the bootstrap agent's `systemPrompt` strictly from most static to most volatile (`basePrompt` with harness docs stripped → static Bootstrap contract with no run/node/attempt IDs → `persona` → shared run brief → node-static assignment) and keep `systemPrompt` byte-identical across attempt 1 and every revision attempt of a parked loop-body agent (ADR 0005). Deliver all per-attempt and per-handoff dynamic context (`Run`/`Attempt`/`Instance` identity, accepted handoff metadata, revision directives, review history, and peer results) in the turn's trigger or revision message. Eliminate prompt duplication: omit `Goal:` when identical to `task`, send `sub_task` once, replace the full run roster with a compact 1-line neighbor orientation in `independent` mode (omitted for isolated roots, while preserving the bounded roster in `collaborative`/`legacy` modes), filter `upstream-index` to strict graph ancestors excluding direct predecessors already shown, render predecessor results concisely without redundant hashes/session paths, and present revision findings once cleanly.

Spec: `../spec.md` (user stories 9–11, 13, 17–19; Implementation Decisions: Track 1 — Stable prompt prefix and loop-immutable `systemPrompt`, Roster and upstream evidence deduplication; Testing Decisions: Seams 2 & 3). Related ADR: ADR 0005.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Agent `systemPrompt` begins with Pi's default prompt (harness docs stripped), followed by the static Bootstrap contract (free of run/node/instance/attempt IDs and omitting Coms API prose in `independent` mode), then `persona`, then shared run brief, then node-static assignment.
- [ ] In a review loop, a parked loop-body agent sends the exact same byte-for-byte `systemPrompt` on attempt 2 (and later revisions) as on attempt 1; per-attempt identity, accepted handoff metadata, revision directives, compact review history, and peer results are appended in the turn's trigger or revision message.
- [ ] When `goal` is omitted or identical to `task`, only `Overall run task:` is emitted (no duplicate `Goal:` line); `sub_task` appears once rather than being repeated across roster, brief, and initial trigger message.
- [ ] In `independent` mode, the full run roster is omitted from prompts and replaced by at most a 1-line neighbor orientation (`Upstream: ... | Downstream: ...`, omitted for isolated roots), while full task input remains persisted for on-demand retrieval; `collaborative` and `legacy` modes keep the bounded run roster.
- [ ] Downstream and join agents receive only strict graph ancestors in the `upstream-index` section, excluding direct predecessors already rendered in the predecessor-results block; predecessor results are rendered concisely without repeating already-shown fields or raw 64-character SHA-256 digests / full session paths.
- [ ] Revision attempts present the reviewer's latest findings once in the revision message without repeating them across system prompt, upstream index, history, and message.
- [ ] Deterministic worker/contract tests and real-Pi provider-request runtime tests (including a real 2-node review loop verifying identical wire `systemPrompt` bytes on attempt 1 and attempt 2) pass under a bounded timeout.
