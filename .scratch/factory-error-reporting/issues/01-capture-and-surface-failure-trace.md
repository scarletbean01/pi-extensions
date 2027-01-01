# 01: Capture and surface Failure trace for uncompleted Pi Agents

Spec: `../spec.md` (stories 1–3, 15, 17, 18)

**What to build:** When a Pi **Agent** fails, aborts, hits a provider/context error, or exits without calling `bootstrap_complete`, it captures a bounded, scrubbed **Failure trace** (`last_response` plus sanitized `provider_error`) before closing and surfaces it in `bootstrap_status`, `bootstrap_report`, active-run `pi-factory status <factory>`, and active-run viewer node output.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Worker lifecycle hooks (`message_end`, `agent_end`, `agent_settled`, `session_shutdown`) track the current **Attempt**'s latest assistant text (falling back to the most recent non-empty assistant text block in that **Attempt** if the final turn was tool-call-only) and provider `errorMessage` when `stopReason` is `"error"`
- [ ] Abnormal termination persists bounded, path- and credential-scrubbed `last_response` and `provider_error` (plus optional `captured_at`) on the attempt error record alongside existing `error` and `model_failure_cause` fields, without overwriting an existing **Attempt output** or an earlier more specific error record
- [ ] Recognized `connection`, `authentication`, and `quota` failures preserve their existing `error` label and `model_failure_cause` while attaching the scrubbed **Failure trace**
- [ ] `bootstrap_status` and `bootstrap_report` surface the **Failure trace** on failed and `needs_attention` **Nodes** alongside existing error fields
- [ ] Active-run `pi-factory status <factory>` and viewer node output display the **Failure trace**, and attempts with both a non-executing disposition (`needs_attention` or `cancelled`) and a recorded error file still expose `error_message` and **Failure trace** fields in viewer output
- [ ] ADR `0023` records the **Failure trace** capture and settled-run mounting trade-offs, and `bootstrap` documentation reflects scrubbed provider error capture
- [ ] Covered via the Worker / Pi runtime seam and active-run CLI + viewer tests
