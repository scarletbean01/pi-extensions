# 08: Report suspected stalls without changing execution

**What to build:** Surface suspected non-convergence with supporting evidence in the existing report path. Leave the Run's routing, ownership, timing, and attempt budget unchanged. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [07 — Establish evidence for a stall diagnostic](07-establish-evidence-for-a-stall-diagnostic.md). Start only once that ticket records sufficient replayable evidence and an agreed rule.

**Status:** ready-for-agent

- [ ] Use the evidence-backed rule agreed in ticket 07. A reported stall is a suspicion with reasons the operator can inspect, not a new Verdict or Run outcome. Insufficient evidence is not proof of a stall.
- [ ] Replay the agreed genuine-stall and recurring-blocker-with-progress histories through the scripted review-loop reporting seam. The former shows the suspected stall and its evidence; the latter does not flag a stall. Repeated wording alone does not flag a stall.
- [ ] Show that the diagnostic leaves the same Verdicts, admissions, Handoffs, write ownership, timing rules, and attempt spend as the underlying Run. It does not stop or delay work or trigger escalation. No change to Factory behavior or local-model assignments is needed to deliver it.
