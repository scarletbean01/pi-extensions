# 06: A ladder stops safely

**What to build:** Cancelling, closing Pi or losing an agent mid-climb never leaves two agents working as the same node, and never loses the run without explanation. See the spec's *Starting the next agent* and ADR 0020.

**Spec:** [spec.md](../spec.md). User stories: 25, 27–29, 45–48.

**Blocked by:** [05: A node climbs its ladder after its own failures](05-a-node-climbs-its-ladder-after-its-own-failures.md)

**Status:** ready-for-agent

- [ ] Cancelling the run or node before, during or after a succession step prevents any further agent from starting, and never uses up a try.
- [ ] A **Write scope** violation in blocking mode ends the ladder as `needs_attention` instead of starting another agent. In warning-only mode the ladder is unaffected.
- [ ] If the previous agent can't be proven stopped, the ladder ends as `needs_attention` and write paths stay held.
- [ ] With the dispatcher closed, no agent starts. When it returns, the climb continues from the durable records without repeating or skipping an attempt.
- [ ] Tests interrupt the dispatcher at each succession step. Every case either continues safely or needs attention; none starts a second writer.
- [ ] Recovery can resend an unclaimed handoff to the current agent without using up a try, and refuses once it has been claimed.
- [ ] Cleanup closes the terminals of every agent the ladder started.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
