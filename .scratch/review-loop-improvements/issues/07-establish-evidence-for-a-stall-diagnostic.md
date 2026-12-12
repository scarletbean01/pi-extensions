# 07: Establish evidence for a stall diagnostic

**What to build:** Produce the evidence needed to tell a genuine review-loop stall from real progress under a recurring Blocker finding. This ticket produces replayable evidence and an agreed rule, not a detector or a routing change. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [03 — Pilot one real review loop with Luna high](03-pilot-structured-review-with-luna-high.md).

**Status:** done (commits `c2b141b`, `dd8005b`, main integrations `f1dc979`/`f78735e`; independent Opus medium review: round 1 CHANGES REQUESTED, round 2 delta CLEAN; gate CLOSED by operator agreement on 2026-12-12)

**Evidence record:** [stall-evidence.md](../stall-evidence.md) holds the pilot review, replayable histories, and the AGREED rule (§4); the gate is closed.

- [x] Review the pilot's actual Verdicts, saved findings, and available evidence. Distinguish what was observed from cases the pilot did not encounter; do not use one pilot to infer revision savings.
- [x] Collect or construct replayable structured-review histories for a genuine stall and for a recurring blocker with meaningful progress, such as a failing check dropping from 12 failures to one. Explain what independent evidence makes each example a stall or progress. Include a repeated-text case without evidence of a stall.
- [x] Record the supported way to recognize a recurring blocker and distinguish meaningful progress from a stall, and get agreement before marking this gate complete. Do not treat wording or repeating or shrinking blocker sets as sufficient, or introduce stable finding IDs or a diff fingerprint without evidence.
- [x] If the evidence does not support a rule, record what is missing and leave the gate open and ticket 08 blocked. Do not add a detector, threshold, or automatic stop as a substitute for evidence.

Verification on combined tip `f78735e` plus done mark: deterministic suite 2,017/2,017 (full run 2,013 pass; the four load flakes — command-node N1, pane-wake B2, factory viewer B1, factory viewer startup diagnostics — rerun alone 154/154); strict typecheck against the Pi 1.8.0 declarations reported the same eight diagnostics as the pinned base; the stall-evidence replay test is 4/4 and docs.test.ts 14/14. The independent reviewer verified rule/oracle agreement step by step and confirmed ticket 08 can implement §4 without re-derivation, except the per-attempt state source, which §4.4 explicitly delegates.

Non-blocking follow-ups: a structured failure count on `VerificationRecord` (or an explicit pass/fail-only acceptance) is the prerequisite slice for recognizing count-based progress such as 12→1; real stall and recurring-blocker histories should replace constructed ones as they occur; the §5.4 open questions remain for real data; ticket 08 must name the per-attempt repository-state source and pick a suspicion term operators will not confuse with the liveness `stalled` status (GLOSSARY entry).
