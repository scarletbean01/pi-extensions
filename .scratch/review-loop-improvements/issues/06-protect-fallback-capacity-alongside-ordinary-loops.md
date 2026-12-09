# 06: Protect fallback capacity alongside ordinary loops

**What to build:** Allow ordinary review loops to share a Direct run with one escalating loop. Ordinary revisions use the shared unreserved budget; the fallback keeps capacity for both its builder and its reviewer while escalation is possible. See the [follow-on spec](../spec-follow-ons.md).

**Blocked by:** [04 — Run one planned fallback to a Verdict](04-run-one-planned-fallback-to-a-verdict.md).

**Status:** ready-for-agent

- [ ] Replace the interim refusal of multiple review loops with support for one escalating loop plus ordinary loops permitted by existing topology rules. Reject a second escalating loop. Keep legacy multiple-loop plans unchanged.
- [ ] Dry-run accounts for every initial Attempt and protects the full fallback pass inside the shared cap. Reject a cap that makes escalation unreachable even if all other loops do no revisions; do not require capacity for every other loop's full revision allowance when an explicit cap otherwise fits. Preserve default budget and ceiling rules.
- [ ] A scripted Run shows a competing ordinary loop cannot consume the two protected attempts. If unreserved budget runs out before the escalating loop reaches its revision limit, report `run_budget` and do not launch fallback. A valid rejection at `loop_limit` still gets the full fallback pass when it can reach that limit.
- [ ] A scripted Run shows ordinary approval durably rules out escalation and makes the unused reserve available to another loop. Status and reports distinguish released or committed capacity from actual Attempts. No separate budget or implicit increase to `max_total_attempts`.
