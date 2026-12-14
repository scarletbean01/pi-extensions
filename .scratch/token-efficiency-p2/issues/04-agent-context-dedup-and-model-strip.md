# 04: Agent context deduplication and `<model>` prompt stripping

**What to build:** Eliminate redundant handoff transport envelopes and empty pre-admission `aborted` assistant entries from downstream **Agent** conversation context, and strip Pi `1.10.0`+'s `<model>...</model>` section alongside `<docs>` in `systemPrompt` while keeping loop prompts byte-immutable.

Spec: `../spec.md` (User Stories 14–18; Implementation Decisions: Section 4; Testing Decisions: Seam 3).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] In the worker extension's `before_agent_start` hook, Pi's `<model>...</model>` section is stripped alongside Pi's harness `<docs>` section while keeping parked loop-body **Agent** `systemPrompt` byte-identical across **Attempt** 1 and subsequent revisions.
- [ ] In the worker extension's `context` hook once an **Attempt** is released/admitted, claimed `coms-inbound` `bootstrap-handoff:` transport envelopes and empty zero-usage `stopReason === "aborted"` assistant placeholders from pre-admission dependency waits are filtered from `event.messages`.
- [ ] Unclaimed or deferred loop handoffs, non-handoff `coms-inbound` messages, steering notes, `bootstrap-attempt-context`, and normal assistant/tool turns remain intact in conversation context.
- [ ] `bootstrap_read_input` remains active whenever `inbound.length > 0` and `bootstrap_complete` keeps its uniform parameter schema across **Agent** **Node**s.
- [ ] Worker and real Pi provider-request tests verify `<model>` stripping, loop prompt byte-immutability, and join context filtering.
