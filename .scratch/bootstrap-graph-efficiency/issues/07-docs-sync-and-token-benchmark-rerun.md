# 07: Documentation sync and matched token benchmark rerun (including review loop)

**What to build:** Verify the complete optimization set end-to-end with full deterministic and runtime test runs, update user and skill documentation to match all shipped behavior, and run repeated matched token benchmark trials extending the committed token benchmark doc across all existing workloads (no-op, parallel reads, reads + join, model-dispatched parallel reads) plus a new 2-node review-loop workload (`build` → `review` reject → `build` attempt 2 → `review` approve), recording before/after dispatcher schema tokens, parent turns, worker uncached/cached/output tokens, cache share, and Pi-estimated cost.

Spec: `../spec.md` (user story 41; Testing Decisions: Seam 4; Further Notes).

**Blocked by:** 01: Trim and lazy-activate dispatcher tool schemas, 02: Stable agent prompt prefix, loop-immutable `systemPrompt`, and prompt deduplication, 03: Agent tool gating and optional `bootstrap_complete.detail`, 04: Streamlined dispatcher workflow (staged `plan_id`, `bootstrap_status` settle, `auto_report`, compact text), 05: Isolated Pi agent launches by default, factory version policy, and bounded parallel Host startup, 06: Decision shorthand defaults and command decision nodes with exit-code verdicts

**Status:** ready-for-agent

- [ ] Full deterministic and runtime bootstrap test suites pass cleanly under bounded timeouts with zero leaked home/tmp artifacts.
- [ ] The committed token benchmark doc records before/after dispatcher tool schema sizes (idle and active) and repeated matched runs for no-op, parallel reads, reads + join, model-dispatched parallel reads, and the new 2-node review-loop workload (reporting parent turns, worker uncached/cached/output tokens, cache share, and Pi-estimated cost, with private prompt material redacted per the existing redaction contract if transcripts are retained).
- [ ] The review-loop benchmark demonstrates KV-cache reuse on attempt 2 of the parked loop-body agent compared to the pre-change baseline.
- [ ] Bootstrap documentation, factory version documentation, and the `bootstrap` / `orchestrator` skills accurately document the new persona prompt prefix order, isolated launch default & escape hatch, `decision` shorthand, command decision nodes, staged `plan_id`, `auto_report`, and lazy dispatcher tool activation.
