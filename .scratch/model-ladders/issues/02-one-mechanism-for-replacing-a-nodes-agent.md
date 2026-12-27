# 02: One mechanism for replacing a node's agent

**What to build:** A preparatory refactor. Turn today's persona-fallback launch into one agent-succession mechanism: commit a durable record, prove the previous **Agent** stopped, launch the next one, confirm its identity and model, then deliver the offer. Today only a reviewer's rejection can start it. Allow a succession to start from a node's own failure too, with the committed succession record as the offer's source. No plan uses that second path yet. See the spec's *Starting the next agent*, ADR 0003 and ADR 0020.

**Spec:** [spec.md](../spec.md). User stories: 28, 32, 47 (groundwork).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] The existing `decision.fallback` runs entirely through the shared mechanism, and its fallback, capacity and recovery tests pass without edits to their assertions.
- [ ] A test drives a succession that starts from a failed attempt with no reviewer: the next agent claims the offer exactly once before working.
- [ ] The mechanism supports several successions in a row for one node, each agent having its own instance identity under the same node.
- [ ] If the previous agent can't be proven stopped, or a launch was interrupted, no second agent starts and the node needs attention.
- [ ] Write paths and checkout observation stay held from the first agent through the last.
- [ ] The deterministic and typecheck suites pass.
