# 07: Establish evidence for a stall diagnostic

**What to build:** Produce the evidence needed to tell a genuine review-loop stall from real progress under a recurring Blocker finding. This ticket produces replayable evidence and an agreed rule, not a detector or a routing change. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [03 — Pilot one real review loop with Luna high](03-pilot-structured-review-with-luna-high.md).

**Status:** ready-for-agent

**Evidence record:** [stall-evidence.md](../stall-evidence.md) holds the pilot review, replayable histories, and the proposed (not yet agreed) rule; the gate is still open.

- [ ] Review the pilot's actual Verdicts, saved findings, and available evidence. Distinguish what was observed from cases the pilot did not encounter; do not use one pilot to infer revision savings.
- [ ] Collect or construct replayable structured-review histories for a genuine stall and for a recurring blocker with meaningful progress, such as a failing check dropping from 12 failures to one. Explain what independent evidence makes each example a stall or progress. Include a repeated-text case without evidence of a stall.
- [ ] Record the supported way to recognize a recurring blocker and distinguish meaningful progress from a stall, and get agreement before marking this gate complete. Do not treat wording or repeating or shrinking blocker sets as sufficient, or introduce stable finding IDs or a diff fingerprint without evidence.
- [ ] If the evidence does not support a rule, record what is missing and leave the gate open and ticket 08 blocked. Do not add a detector, threshold, or automatic stop as a substitute for evidence.
