# 04: Agent context deduplication and `<model>` prompt stripping

**What to build:** Eliminate redundant handoff transport envelopes and empty pre-admission `aborted` assistant entries from downstream **Agent** conversation context, and strip Pi `1.10.0`+'s `<model>...</model>` section alongside `<docs>` in `systemPrompt` while keeping loop prompts byte-immutable.

Spec: `../spec.md` (User Stories 14–18; Implementation Decisions: Section 4; Testing Decisions: Seam 3).

**Blocked by:** None (can start immediately)

**Status:** done

- [x] In the worker extension's `before_agent_start` hook, Pi's `<model>...</model>` section is stripped alongside Pi's harness `<docs>` section while keeping parked loop-body **Agent** `systemPrompt` byte-identical across **Attempt** 1 and subsequent revisions.
- [x] In the worker extension's `context` hook once an **Attempt** is released/admitted, claimed `coms-inbound` `bootstrap-handoff:` transport envelopes and empty zero-usage `stopReason === "aborted"` assistant placeholders from pre-admission dependency waits are filtered from `event.messages`.
- [x] Unclaimed or deferred loop handoffs, non-handoff `coms-inbound` messages, steering notes, `bootstrap-attempt-context`, and normal assistant/tool turns remain intact in conversation context.
- [x] `bootstrap_read_input` remains active whenever `inbound.length > 0` and `bootstrap_complete` keeps its uniform parameter schema across **Agent** **Node**s.
- [x] Worker and real Pi provider-request tests verify `<model>` stripping, loop prompt byte-immutability, and join context filtering.

## Verification (2026-12-22)

Implementation was already on `main`; each criterion was re-checked against current code and tests.

1. `piHarnessModel` in `bootstrap/pi-harness-docs.mjs`, applied in `bootstrap/worker.ts`; `runtime-provider-request.test.ts` `assertWorkerPrompt` (no `<model>` banner on the real Pi wire, checked on Pi 1.11.0) and "real Pi 2-node review loop sends byte-identical wire systemPrompt on attempt 1 and attempt 2...".
2. Implemented in `context_with_system`, not `context`, as the spec's Implementation Decision 4 requires (`context` would collapse mid-conversation system messages). On Pi older than 1.10 the filtering is skipped. `isClaimedHandoffEnvelope` and `isEmptyAbortedAssistant` in `worker.ts`.
3. `worker.test.ts` "join context hook filters claimed coms-inbound bootstrap-handoff envelopes...", "context hook filters empty zero-usage aborted assistant placeholders..." and "context_with_system leaves pre-admission and deferred loop handoffs intact...".
4. `readInputActive` in `bootstrap/contracts.ts`, asserted in `worker.test.ts`. `bootstrap_complete`'s schema has no per-node variation from this change; its only conditional field, `direction_conflict`, depends on the factory intervention policy. No dedicated schema-equality test exists.
5. The tests above; join filtering is covered at the worker hook, claimed-envelope filtering also on the real Pi wire.
