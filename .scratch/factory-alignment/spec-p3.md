# Factory alignment P3: digest-pinned lazy factory knowledge and held-out proposal checks

Status: ready-for-agent. Prepared 2026-12-09 from the resolved decision ticket [Choose the lazy institutional-memory model and held-out proposal check](issues/07-choose-lazy-institutional-memory-and-held-out-checks.md#resolution) of the [Factory alignment map](map.md), coordinating with [spec-p0.md](spec-p0.md) (module seams, snapshot primitive) and [spec-p2.md](spec-p2.md) (schema batching). Vocabulary follows `GLOSSARY.md` (**Software factory**, **Run**, **Node**, **Persona**, **Learned constraint**, **Constraint proposal**, **Factory knowledge**, **Held-out check**, **Steering note**). Preserve ADRs 0001–0009, in particular [ADR 0005](../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) and [ADR 0008](../../docs/adr/0008-no-ambient-skills-by-default.md). The decision ticket holds the detail; this spec collapses it into one buildable plan and does not restate rationale.

**Depends on P0, and sequences with P2.** The held-out check reuses P0's bounded snapshot primitive. The manifest version number depends on whether P2 ships first (see Implementation Decisions).

## Problem Statement

Operators who run a **Software factory** on a large repository have nowhere to put what the factory should know about it:

1. **Always-on memory is tiny.** **Learned constraints** are at most 32 single-line rules in a small combined byte budget, injected into every node's brief. Subsystem architecture maps, invariants and migration playbooks do not fit, and pushing them into the system prompt would break the stable prompt prefix and every node's cache reuse.
2. **Skills are the wrong channel.** Skills are persona-gated and unpinned: they can change under a running factory, and only personas that list them see them. Shared repository facts need to reach every node identically.
3. **Root nodes cannot retrieve.** The retrieval tool is off for simple root nodes (such as scouting and planning) that have no inbound edge, loop or truncated brief. Those are exactly the nodes that most need repository context first.
4. **Proposals are confirmed blind.** When a human confirms or rejects a **Constraint proposal**, they see the candidate rule and its provenance but no mechanical evidence about whether the repository agrees with it.
5. **A proposal must never carry an executable.** The obvious fix, attaching a verification command to a proposal, would let agent-authored text choose a command to run on the operator's machine.

## Solution

From the operator's perspective, after P3:

- A project can keep **Factory knowledge** in `.pi/factory-knowledge/`: an index of topics and one shard per topic, human-written and tracked in git. The factory never writes it.
- At launch the factory validates the index once, copies the shards into the run's session directory, and records one digest and the topic IDs. Edits made during the run, and parked revisions, see identical bytes.
- Every node sees a short topic directory in its shared brief and pulls a shard on demand through the existing retrieval tool, which gains a knowledge kind served only from the pinned copy. Root nodes get the tool whenever knowledge is pinned. No knowledge text enters the system prompt, and each node's tool list and system prompt stay byte-stable for the run.
- Skills stay persona-procedural and unchanged. The line is: Skills say how a persona works; knowledge says what is true of the repository.
- During `/factory review-proposal`, a reviewer may explicitly run a **Held-out check**: a named, human-declared verification command. The result is shown beside the candidate rule as advisory evidence, never decides or blocks confirmation, and is not stored.
- A check never shares the checkout with a working node: if the checkout is in use, "Run check" is refused and names the run holding it.
- A check is detected, not sandboxed: the checkout is snapshotted before and after, and a check that modified anything is flagged invalid.
- There is no SQLite change and exactly one manifest bump, no new dispatcher tool, and no added dispatcher schema bytes.

## User Stories

### Authoring and pinning knowledge

1. As a project owner, I want to keep subsystem maps, invariants and playbooks in `.pi/factory-knowledge/`, so that large repository context has a home that is not the system prompt.
2. As a project owner, I want knowledge to be ordinary git-tracked files I edit myself, so that it follows my normal review process.
3. As an operator, I want the factory never to write knowledge files, so that the facts a run relies on are always human-approved.
4. As an operator, I want the knowledge index validated once at launch, so that a bad index fails the launch and not a node halfway through.
5. As an operator, I want an index over the caps (32 topics, 64 KiB per shard, 1 MiB total), a symlink, or a malformed entry to fail launch closed with a message naming the problem, so that I never get a partly pinned run.
6. As an operator, I want the shards copied into the run's session directory at launch, so that editing the checkout mid-run cannot change what the run reads.
7. As an operator, I want one canonical digest and the topic IDs recorded in the run manifest, so that I can later prove which knowledge a run used.
8. As an operator whose project has no knowledge directory, I want launch to behave exactly as it does today, so that the feature is opt-in and costs nothing when absent.
9. As an operator, I want two runs of the same factory, one before and one after a knowledge edit, to record different digests, so that the evidence reflects what each run saw.

### On-demand retrieval

10. As a node, I want a short directory of available topic IDs in my shared brief, so that I know what knowledge exists without loading any of it.
11. As a node, I want to retrieve one topic in bounded slices through the existing retrieval tool, so that I read only what I need.
12. As a maintainer, I want the knowledge kind served only from the pinned session copy and never from the live checkout, so that what a node reads is exactly what was pinned.
13. As a node, I want an unknown topic to fail with a clear error, so that a typo is not mistaken for empty knowledge.
14. As a root node (for example scouting or planning), I want the retrieval tool to be available whenever knowledge is pinned, so that I can load context before anything upstream exists.
15. As a maintainer, I want the tool to stay inactive on root nodes when nothing is pinned, so that nothing changes for factories without knowledge.
16. As a maintainer, I want the directory line capped (about 512 bytes) and counted in the brief budget, so that it can never push the brief over its limit.
17. As a maintainer, I want the activation condition constant for the whole run, so that each node's tool list and system prompt are byte-identical across parked revisions and cache reuse is kept ([ADR 0005](../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md)).
18. As a maintainer, I want no knowledge text ever placed in a system prompt, so that the stable prefix is untouched.

### Boundaries with Skills and constraints

19. As a persona author, I want Skills left exactly as they are, so that [ADR 0008](../../docs/adr/0008-no-ambient-skills-by-default.md) keeps its default.
20. As a project owner, I want a documented rule for what belongs where (rules in constraints, repository facts in knowledge, procedure in Skills), so that content lands in the right place.
21. As a maintainer, I want no agent-proposed knowledge in this phase, so that no new proposal kind, tool or dispatcher schema bytes are needed. Agent-proposed knowledge is a named follow-up.
22. As a maintainer, I want the **Constraint proposal** lifecycle and the constraints file left unchanged, so that shipped behavior does not move.

### Held-out checks

23. As a project owner, I want to declare named checks in project config as an allow-list of commands (argument vectors, no shell), so that only commands I wrote can ever run.
24. As a reviewer, I want to pick which declared check to run in the review dialog, so that agent-authored text has no say in what runs.
25. As an operator, I want a proposal never to name or carry a check, and its text never to be parsed for one or executed, so that the boundary holds even against hostile text.
26. As a reviewer, I want a check to run only inside the interactive `/factory review-proposal` after I explicitly choose "Run check", so that nothing executes by surprise.
27. As a maintainer, I want checks never to run from the proposal listing, inspection, or the viewer, so that read-only paths stay read-only.
28. As a reviewer, I want the dialog to show the check name, exit status, duration and a bounded output tail beside the candidate rule, so that I have mechanical evidence when I decide.
29. As a reviewer, I want the result to be advisory and never block or auto-decide Confirm, so that the human decision stays the human's.
30. As a reviewer, I want the result not persisted and the check run fresh each review, so that there is no stale evidence and no new storage.
31. As a reviewer, I want it stated that a pass shows only what the check printed and does not prove the rule correct, so that I do not over-trust it.
32. As an operator, I want a timeout, an output cap and a scrubbed environment on every check, so that a runaway or leaky command cannot hang or expose the session.
33. As a reviewer, I want a snapshot of the checkout taken before and after the check, and a change flagged prominently with the result marked invalid, so that a check that edited files is not trusted.
34. As an operator, I want the docs to say this is detection and not isolation, so that I never believe a check is sandboxed.

### Schema

35. As a maintainer, I want no SQLite change in P3, so that the store does not change for knowledge or checks.
36. As a maintainer, I want exactly one manifest and task-input bump for the knowledge digest and topic IDs, so that schema churn is paid once.
37. As a maintainer, I want zero added dispatcher tool schema bytes, so that the 8-tool ceiling is not threatened.

## Implementation Decisions

### Factory knowledge (one mechanism)
- Tier 3 memory is a human-curated, git-tracked `.pi/factory-knowledge/` (an index plus shards). Skills are unchanged and unpinned; P3 does not close the "not frozen" assumption for Skills. The boundary: Skills say how a persona works; knowledge says what is true of the repository for every node.
- Launch reads and validates the index once, following the **Learned constraints** precedent (typed, digest-pinned evidence persisted before any Host starts and verified at worker admission, captured outside the release hook per the module-boundaries decision). It copies the shards into the run's session directory and records one canonical digest plus topic IDs. Caps, validated fail-closed with symlinks rejected: at most 32 topics, 64 KiB per shard, 1 MiB total.
- The existing retrieval tool gains a knowledge kind taking a topic, offset and byte limit. It reads only the pinned session copy, never the live checkout, and rejects unknown topics.
- The shared brief gains one topic-ID directory line (about 512 bytes maximum, counted in the brief budget). No knowledge text enters the system prompt.
- The retrieval tool activates on every worker, root nodes included, whenever the pinned set is non-empty. The condition is constant for the run, so each node's tool list and system prompt are byte-identical across parked revisions ([ADR 0005](../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md), [ADR 0008](../../docs/adr/0008-no-ambient-skills-by-default.md)). When nothing is pinned, behavior is unchanged.

### Lifecycle
- No agent-proposed knowledge in P3; it is a named follow-up. The **Constraint proposal** lifecycle and the constraints file are unchanged. No proposal tool or dispatcher schema growth.

### Held-out checks
- Commands come only from a human-declared named allow-list in project config (argument vectors, no shell). The reviewer picks one of the declared names in the review dialog. A proposal never names or carries a check, and its text is never parsed for one or executed, so neither the proposal tool nor the proposal store changes. With no declared checks, the dialog offers no "Run check".
- A check runs only inside the interactive `/factory review-proposal`, after an explicit "Run check" choice, never from the proposal listing, inspection or the viewer. It has a timeout, an output cap and a scrubbed environment, and runs in the proposal's canonical checkout.
- The result is advisory, non-blocking, display-only and not persisted: check name, exit status, duration and a bounded output tail, run fresh on each review. A pass shows what a check printed; it does not prove the rule correct.
- Before the first snapshot, the check takes an exclusive cooperative checkout lease (`checkout-observation.ts`) without waiting. If any node holds a lease on that checkout, "Run check" is refused, naming the holding run and node; nothing runs, the proposal stays pending, and Confirm and Reject remain available. The lease is held until the after snapshot is taken, and is kept while a check process may still be running. A node that starts meanwhile waits for it. The lease covers factory and Bootstrap nodes only, not other processes on the machine.
- P0's bounded filesystem snapshot is taken before and after the run. Any change marks the result invalid and is flagged prominently. The documentation describes this as detection, not isolation; no sandbox is claimed (P4 is out of scope). The primitive makes no single-checkout assumption.

### Schema batching
- No SQLite change. P3 takes exactly one manifest and task-input bump for the knowledge digest and topic IDs: the version after P2's completion/manifest bump, or the first of them if P3 ships before P2. In that case the P2 spec's completion field rides the next bump and the ordering is recorded in both specs. **Resolved ordering:** P2 shipped first (`TOKEN_LEDGER_VERSION = 10` on `WorkerCompletion` and `FACTORY_STORAGE_VERSION = 14` on SQLite); P3 shipped second (`KNOWLEDGE_VERSION = 11` on manifest/config/task-input with no SQLite change). Zero dispatcher tool or schema bytes.

### Cross-cutting
- Update `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` (knowledge layout and caps, the retrieval kind, the memory boundary, declared checks and the detection-not-isolation statement), `GRAPH-SPEC.md` where it describes tool gating, and the orchestrator skill guides outside the repository.

## Testing Decisions

A good test asserts visible behavior (what launch accepts or refuses, which bytes a node can read, which tools a node has, what a reviewer is shown and what ran) and does not pin internals.

1. **Launch evidence and worker admission seam** (following the learned-constraints precedent): a valid index is pinned with a digest and topic IDs; an over-cap, symlinked or malformed index fails launch closed; an absent directory leaves launch unchanged; a mid-run edit of a shard is invisible to the run; admission verifies the recorded digest.
2. **Retrieval and prompt-stability seam** (retrieval tool tests plus the runtime-provider-request test): the knowledge kind serves only session-copy bytes, bounded by offset and limit, and rejects unknown topics; root nodes have the tool only when the set is non-empty; the system prompt and tool list are byte-identical across parked revisions; the directory line stays within its cap and the brief budget.
3. **Review-proposal seam** (existing proposal review tests): a check never runs from the listing, inspection or the viewer; it runs only after an explicit choice; only declared names can be picked; command-like proposal text never runs; with no declared checks there is no "Run check"; a check that modifies the checkout is flagged invalid; a check on a busy checkout is refused without running anything and names the holder; the lease is released after a pass, failure or timeout; the result is not persisted; a failing check does not block confirmation.
4. **Schema budget**: dispatcher tool schemas gain zero bytes (existing tools test), and no SQLite version change.

Prior art: the existing learned-constraints, task-input admission, retrieval-tool, runtime-provider-request and constraint-proposal review tests.

## Out of Scope

- Digest-pinning Skills, and any change to Persona skill gating.
- Agent-proposed knowledge and a knowledge-specific proposal or confirmation lifecycle.
- Persisting held-out check results, or making them a blocking gate.
- Filesystem or OS sandboxing of checks (P4).
- Blueprints and acceptance auditing (P1), telemetry and outcome recording (P2), worktrees and external adapters (P4).
- Automatic knowledge generation or indexing of the repository.

## Further Notes

- Suggested ticket seams for `to-tickets`: the knowledge index validation, copy and digest with the manifest bump (first); the retrieval kind, directory line and root-node activation with the prompt-stability test; the declared-check allow-list and execution with snapshot detection inside `/factory review-proposal`; documentation. The check work depends on P0's snapshot primitive.
- The map's open item on whether **Risk lanes** ever skip nodes does not affect this spec.
- This spec was produced from a resolved decision ticket and did not re-open it.
