# Choose the lazy institutional-memory model and held-out proposal check

Type: grilling
Status: closed
Assignee: scarlet_bean
Blocked by: 02, 06

## Question

Coordinating module seams from [Choose module boundaries for decomposing factory operations and run lifecycle](02-choose-module-boundaries-for-operations-and-lifecycle.md) and persisted version-bump batching with [Define two-half factory telemetry and post-settlement outcome recording](06-define-two-half-telemetry-and-outcome-recording.md), project **Learned constraints** (`.pi/constraints.json`, [`bootstrap/constraints.ts`](../../../bootstrap/constraints.ts)) intentionally cap active rules at 32 single-line entries (`<= 512` bytes each, `<= 2,048` bytes combined brief budget) injected into every node's shared run brief. Scaling cross-run repository memory (subsystem architecture maps, invariants, migration playbooks) by injecting larger text into `systemPrompt` would violate [ADR 0005](../../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) and [ADR 0008](../../../docs/adr/0008-no-ambient-skills-by-default.md). Meanwhile, Pi's native **Skills** (`SKILL.md` gated by **Persona** `skills:`) remain unfrozen at launch (`runtime_assumptions.not_frozen`), and `bootstrap_read_input` in [`bootstrap/worker.ts`](../../../bootstrap/worker.ts) is currently deactivated on simple root nodes (`scout`, `planner`) that lack inbound edges, loops, or truncated briefs.

Decide:

1. Should lazy cross-run subsystem memory be built by **digest-pinning declared project Skills** at factory launch, by introducing a **manifest-pinned `.pi/factory-knowledge/` topic index retrieved on demand via `bootstrap_read_input`** (activating `bootstrap_read_input` on root nodes when a knowledge snapshot is pinned and advertising only a compact topic-ID directory in the shared brief), or by combining both with a strict boundary between procedural **Persona** skills and shared repository facts?
2. Should knowledge entries participate in the human-confirmed **Constraint proposal** lifecycle (`factory_propose_constraint` / `/factory review-proposal`), remain human-curated files only, or share a unified versioned store?
3. How should `/factory review-proposal` support optional **held-out / mechanical verification** (running a declared read-only check or test command against a candidate constraint or knowledge diff before human confirmation commits it) without letting read-only inspection paths execute arbitrary commands?

## Resolution

The operator confirmed all decisions. This closes the design decision only; no runtime behavior, schema, or command exists yet.

### Lazy subsystem memory: one mechanism

- Tier 3 memory is a **human-curated, git-tracked `.pi/factory-knowledge/`** (`index.json` plus shards), retrieved on demand. Project **Skills** stay persona-procedural and unpinned: P3 does not close `runtime_assumptions.not_frozen` for Skills. The boundary: Skills say how a persona works; knowledge says what is true of the repository for every node.
- Launch reads and validates the index once (like `readProjectConstraints`), **copies the shards into the run's session dir**, and records one canonical digest plus topic IDs. Mid-run edits and parked revisions therefore see identical bytes.
- Caps, validated fail-closed with no symlinks: at most 32 topics, 64 KiB per shard, 1 MiB total.
- New `bootstrap_read_input({ kind: "knowledge", topic, offset, max_bytes })`, served only from the session copy, never the live checkout.
- The shared brief gains one topic-ID directory line (about 512 bytes max, counted in the brief budget). No knowledge text enters `systemPrompt`.
- `bootstrap_read_input` activates on every worker, root nodes included, whenever the pinned set is non-empty. The condition is constant for the run, so each node's tool list and system prompt stay byte-stable across revisions (ADR 0005, ADR 0008).

### Lifecycle

No agent-proposed knowledge in P3 (named follow-up). The **Constraint proposal** lifecycle and `.pi/constraints.json` are unchanged; no `factory_propose_constraint` or dispatcher schema growth.

### Held-out checks

- Commands come only from a **human-declared named allow-list** in project config (argv, no shell). The reviewer picks a declared check in the review dialog; a proposal never names or carries one. (Changed 2026-12-14, operator confirmed: the original let a proposal reference a check by name, which had nowhere to go without the tool schema or SQLite change this ticket rules out.)
- A check runs only inside interactive `/factory review-proposal`, after an explicit "Run check" choice. Never from `proposals`, `inspect`, or the viewer.
- Timeout, output cap, scrubbed environment; runs in the proposal's canonical checkout.
- Result is **advisory, non-blocking, display-only, not persisted**: check name, exit status, duration, bounded output tail. A new run happens on each review. A pass shows what a check printed; it does not prove the rule correct.
- The P0 bounded filesystem snapshot is taken before and after the run. Any change marks the result invalid and is flagged prominently. Docs describe this as **detection, not isolation**; no sandbox is claimed (P4 is out of scope). The primitive makes no single-checkout assumption.

- **Refuse when busy** (added 2026-12-14, operator confirmed): a check takes an exclusive checkout lease without waiting. If a node holds the checkout, "Run check" is refused and names the holding run; the proposal stays pending and can still be confirmed or rejected. This keeps a check's writes out of a node's **Write scope** observation, and a node's writes out of the check's result.

### Schema batching

No SQLite change. P3 takes exactly one manifest and task-input bump for `knowledge: { digest, topic_ids }`: v11 after P2's v10, or v10 if P3 ships first (the P2 spec must say so). Zero dispatcher tool or schema bytes.

### What the P3 spec must test

Launch pins a valid index and fails closed on over-cap, symlinked, or malformed input. A mid-run edit of a shard is invisible to the run. `kind: "knowledge"` serves only session-copy bytes and rejects unknown topics. Root nodes get `bootstrap_read_input` only when the set is non-empty, and the `systemPrompt` and tool list are byte-identical across parked revisions (`runtime-provider-request`). Dispatcher schemas gain zero bytes. Held-out checks never run from read-only paths, command-like proposal text never runs, a check that modifies the checkout is flagged invalid, and the result is not persisted.
