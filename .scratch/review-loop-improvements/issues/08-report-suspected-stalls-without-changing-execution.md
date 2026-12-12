# 08: Report suspected stalls without changing execution

**What to build:** Surface suspected non-convergence with supporting evidence in the existing report path. Leave the Run's routing, ownership, timing, and attempt budget unchanged. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [07 — Establish evidence for a stall diagnostic](07-establish-evidence-for-a-stall-diagnostic.md). Start only once that ticket records sufficient replayable evidence and an agreed rule.

**Gate:** CLOSED 2026-12-12 — the operator agreed the rule in [stall-evidence.md](../stall-evidence.md) §4; constructed histories and pass/fail-only progress are accepted for v1, and the per-attempt repository-state source is a decision this ticket must name.

**Status:** done (commits `2818674`, `f2cd44d`, `eb0afe5`, merges `0b7d572`; independent Opus medium review: round 1 CHANGES REQUESTED (S1 comparable-subset flagging, uncommitted fallback test), round 2 CHANGES REQUESTED (residual "returned" subset path), round 3 delta CLEAN)

- [x] Use the evidence-backed rule agreed in ticket 07. A reported stall is a suspicion with reasons the operator can inspect, not a new Verdict or Run outcome. Insufficient evidence is not proof of a stall.
- [x] Replay the agreed genuine-stall and recurring-blocker-with-progress histories through the scripted review-loop reporting seam. The former shows the suspected stall and its evidence; the latter does not flag a stall. Repeated wording alone does not flag a stall.
- [x] Show that the diagnostic leaves the same Verdicts, admissions, Handoffs, write ownership, timing rules, and attempt spend as the underlying Run. It does not stop or delay work or trigger escalation. No change to Factory behavior or local-model assignments is needed to deliver it.

Verification on merge tip `0b7d572`: deterministic suite 2,026/2,026 (clean full run; the earlier load flakes all rerun green alone); strict typecheck against the Pi 1.8.0 declarations reported the same eight diagnostics as the pinned base. The independent reviewer verified rule fidelity against `stall-evidence.md` §4 with edge-case probes (P1–P12, R1–R3), the report-only guarantee (nothing in routing/admission/ownership/timing/spend/escalation references the diagnostic), real-seam replay of stall/progress/repeated-wording histories, and real-seam fallback pairing (`max_revisions: 1`, fallback attempt 3).

Delegated decisions recorded in `bootstrap/README.md`, `GLOSSARY.md` and `bootstrap/non-convergence.ts`: the per-attempt repository state is the **common-check after-snapshots** (every check recorded in both attempts must have established, same-scope state, and a "returned" match must cover the whole k−1↔k common set, else `undetermined`); the operator-facing term is **non-convergence suspicion** (never "stall" in operator text; the internal enum `suspected_stall` and the evidence record keep the word).

Non-blocking review follow-ups: a structured failure count on `VerificationRecord` so count-based progress (12→1) is recognized (the accepted v1 caveat); real recorded stall and progress histories to replace the constructed ones; a Factory read-only report test for a structured loop with a suspicion; optionally a debug-level note when a pair's evidence was unreadable.
