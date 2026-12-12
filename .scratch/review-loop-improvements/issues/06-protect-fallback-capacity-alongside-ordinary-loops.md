# 06: Protect fallback capacity alongside ordinary loops

**What to build:** Allow ordinary review loops to share a Direct run with one escalating loop. Ordinary revisions use the shared unreserved budget; the fallback keeps capacity for both its builder and its reviewer while escalation is possible. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [04 — Run one planned fallback to a Verdict](04-run-one-planned-fallback-to-a-verdict.md).

**Status:** done (commits `0087dba`, `d540676`, merge `04029d8`; independent Opus medium review: round 1 CLEAN on Standards and Spec, round 2 delta CLEAN on the nit fixes)

- [x] Replace the interim refusal of multiple review loops with support for one escalating loop plus ordinary loops permitted by existing topology rules. Reject a second escalating loop. Keep legacy multiple-loop plans unchanged.
- [x] Dry-run accounts for every initial Attempt and protects the full fallback pass inside the shared cap. Reject a cap that makes escalation unreachable even if all other loops do no revisions; do not require capacity for every other loop's full revision allowance when an explicit cap otherwise fits. Preserve default budget and ceiling rules.
- [x] A scripted Run shows a competing ordinary loop cannot consume the two protected attempts. If unreserved budget runs out before the escalating loop reaches its revision limit, report `run_budget` and do not launch fallback. A valid rejection at `loop_limit` still gets the full fallback pass when it can reach that limit.
- [x] A scripted Run shows ordinary approval durably rules out escalation and makes the unused reserve available to another loop. Status and reports distinguish released or committed capacity from actual Attempts. No separate budget or implicit increase to `max_total_attempts`.

Verification on merge tip `04029d8`: deterministic suite 2,013/2,013; strict typecheck against the Pi 1.8.0 declarations reported the same eight diagnostics as the pinned base, with no new diagnostics. The independent reviewer verified all four criteria with its own probes (`review-probes/` under the ticket scratch), confirmed the `released_attempts` addition is additive with a byte-identical digest when absent/0, and confirmed no other consumer depended on the lifted "one review loop per run" restriction.

Non-blocking review follow-ups: when an escalating loop is ruled out by `run_budget`, status still shows the ticket-04 `phase=not_needed` wording — a distinct `ruled_out` phase might read better for budget exhaustion than for approval. Persisted multi-loop review plans through recovery and cancel paths beyond the three scripted runs were not exercised separately. The loop_limit test's competitor `run_budget` check stays a computed illustration by judgment (the live competing case is covered by the first scripted run).
