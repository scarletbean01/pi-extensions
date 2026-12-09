# 02: On-demand knowledge retrieval for every node

**What to build:** Every node in a run with pinned knowledge sees a short topic directory in its shared brief and can pull one shard on demand, in bounded slices, through the existing retrieval tool, which gains a knowledge kind served only from the pinned session copy. Root nodes (scouting, planning) that have no inbound edge get the tool whenever knowledge is pinned, since they most need repository context first. No knowledge text enters any system prompt, and each node's tool list and system prompt stay byte-identical for the run, across parked revisions, so cache reuse is kept ([ADR 0005](../../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md), [ADR 0008](../../../docs/adr/0008-no-ambient-skills-by-default.md)). See the Factory knowledge decisions in the [P3 spec](../../factory-alignment/spec-p3.md).

**Blocked by:** 01 (Pin factory knowledge at launch).

**Status:** ready-for-agent

- [ ] The retrieval tool accepts a knowledge kind with a topic, offset and byte limit, and returns bounded slices.
- [ ] The knowledge kind reads only the pinned session copy, never the live checkout, and rejects an unknown topic with a clear error that cannot be mistaken for empty knowledge.
- [ ] The shared brief carries one topic-ID directory line, capped at about 512 bytes and counted in the brief budget, so it can never push a brief over its limit.
- [ ] The retrieval tool is active on every worker, root nodes included, whenever the pinned set is non-empty. When nothing is pinned, tool availability on root nodes is unchanged.
- [ ] The activation condition is constant for the whole run, so each node's tool list and system prompt are byte-identical across parked revisions.
- [ ] No knowledge text appears in any system prompt. Skills and Persona skill gating are unchanged.
- [ ] No new dispatcher tool, no proposal kind for knowledge, no SQLite change, and zero added dispatcher schema bytes.
- [ ] Tests: the knowledge kind serves only session-copy bytes within offset and limit; an unknown topic is rejected; a root node has the tool only when the set is non-empty; the system prompt and tool list are byte-identical across parked revisions (runtime-provider-request test); the directory line stays within its cap and the brief budget; a live checkout edit never reaches a node; the tools-budget test passes.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` (including the rule for what belongs in constraints, knowledge or Skills) and `GRAPH-SPEC.md` (tool gating) is updated where this ticket changes it, and stale claims are removed.
