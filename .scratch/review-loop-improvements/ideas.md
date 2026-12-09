# Review-loop improvements (ideas, not yet specced)

Origin: orchestrating the Factory alignment P0 tickets (2026-12-09). Local `qwen4-worker` (Qwen4 35B-A3B, Q5) builder nodes paired with a `reviewer` node (Sol) in a Bootstrap review loop. The reviewer kept returning `changes_requested` (ticket 09's graph went several rounds) and builders degrade over long local-model loops. These are the improvements proposed and how Bootstrap stands against each. Nothing here is a ticket yet.

## Status against current Bootstrap (checked 2026-12-09 against `bootstrap/README.md` and `~/.pi/agent/agents/`)

| Idea | Status today |
| --- | --- |
| Hard iteration limit | Implemented: `decision.max_revisions` (1-10, default 3), per-run `max_total_attempts`, planning ceilings that fail closed. |
| Explicit exit conditions beyond approval | Mostly implemented: `on_exhausted` is `needs_attention` or `failed`; any `partial`, `failure`, blocked or cancelled loop-body node stops the loop immediately. Gaps below. |
| Accumulated feedback history | Implemented: the builder stays on the same live agent (session context kept), gets the reviewer's latest findings once plus compact earlier-attempt history; full detail via `bootstrap_read_input`. The reviewer gets its own earlier verdicts. |
| Two-tier review severity | Prompt-only. `reviewer.md` says to report defects by severity and separate design suggestions from defects, but the loop only sees `verdict: approve \| changes_requested`. |
| Qwen4 on scoped execution, planning on frontier models | Convention only: `qwen4-worker.md` targets the local model and tells it to stay inside assigned paths. Nothing enforces the split. |
| Qwen4 as herder-layer workhorse (parsing, routing, status checks) | Not applicable today: status, routing and parsing are deterministic code with no LLM. Would need a concrete pipeline to benchmark first. |

## Gaps worth a ticket

### 1. Two-tier review verdict (blockers vs minor remarks)

Problem: a reviewer that finds something new each pass keeps the loop alive on polish.

Idea:
- Add a third verdict value (for example `approve_with_notes`), or keep the binary verdict and add a structured `findings[]` output with `severity: blocker | minor`.
- Only `blocker` findings route back (`changes_requested`). `minor` findings are recorded in the run output and delivered to the next node or the operator, but never spend a revision.
- Reviewer persona wording updated to match; the decision contract enforces it (a `changes_requested` verdict with no blocker finding is rejected as a contract error rather than looping).

Open questions: where minor notes are surfaced (report, handoff to downstream nodes, ticket follow-ups); whether the contract check belongs in `decision` planning or in the output-contract validator.

### 2. Non-convergence detection

Problem: the revision budget is the only brake. A builder and reviewer can oscillate (revert and re-apply, or the reviewer re-raises a finding already addressed) and burn the whole budget.

Idea:
- Track a fingerprint of blocker findings per attempt (normalized path plus summary). If an attempt's blockers are the same set as, or a subset repeating, the previous attempt's, exit early with a distinct cause (`no_progress`) instead of continuing to `max_revisions`.
- Optionally also detect a revert: the builder's diff for attempt N reverses attempt N-1.

Open questions: how to fingerprint free-text findings robustly (stable ids supplied by the reviewer vs hashing); false positives when a finding is legitimately raised twice.

### 3. Escalation on exhaustion

Problem: `on_exhausted` can only stop (`needs_attention` or `failed`). For a local-model builder the natural move is to hand the work to a stronger model.

Idea: `decision.on_exhausted: { escalate_to: <persona or node> , budget: n }` that re-runs the loop body once or twice with a frontier-model builder, carrying the accumulated feedback history, before falling back to `needs_attention`. Bounded by `max_total_attempts` like everything else.

Open questions: whether escalation is a new node in the plan (static, planned up front) or a runtime graph mutation (Bootstrap plans are static today, so prefer a pre-declared escalation node that is dead unless triggered).

### 4. Role split enforcement for local models (lower priority)

- Planning and non-linear architectural decisions stay on frontier models; local Qwen4 gets bounded execution (localized codegen, extraction).
- Could be enforced softly: a planning check that warns when a local-model persona is assigned to a node whose `sub_task` or `depends_on` shape looks like open-ended planning, or a persona flag such as `scope: bounded`.
- Herder-layer use of Qwen4 (request routing, status parsing) needs a benchmark on one concrete parsing pipeline before any design.

## Evidence to keep in mind

- Local-model builders lose context over long revision loops, which argues for gap 2 and 3 over a simply higher `max_revisions`.
- Ticket 09's qwen4-worker graph needed multiple reviewer rounds; one follow-up was an out-of-scope change the ticket never asked for. A reviewer that separates blockers from nits would also help catch scope creep as a blocker rather than as noise.
- Nothing here should change persisted formats without a spec; if turned into tickets, follow the P0 pattern (spec decisions first, then tickets with acceptance criteria and a dependency table).
