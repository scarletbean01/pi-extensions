# Choose the lazy institutional-memory model and held-out proposal check

Type: grilling
Status: open
Blocked by: 02, 06

## Question

Coordinating module seams from [Choose module boundaries for decomposing factory operations and run lifecycle](02-choose-module-boundaries-for-operations-and-lifecycle.md) and persisted version-bump batching with [Define two-half factory telemetry and post-settlement outcome recording](06-define-two-half-telemetry-and-outcome-recording.md), project **Learned constraints** (`.pi/constraints.json`, [`bootstrap/constraints.ts`](../../../bootstrap/constraints.ts)) intentionally cap active rules at 32 single-line entries (`<= 512` bytes each, `<= 2,048` bytes combined brief budget) injected into every node's shared run brief. Scaling cross-run repository memory (subsystem architecture maps, invariants, migration playbooks) by injecting larger text into `systemPrompt` would violate [ADR 0005](../../../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) and [ADR 0008](../../../docs/adr/0008-no-ambient-skills-by-default.md). Meanwhile, Pi's native **Skills** (`SKILL.md` gated by **Persona** `skills:`) remain unfrozen at launch (`runtime_assumptions.not_frozen`), and `bootstrap_read_input` in [`bootstrap/worker.ts`](../../../bootstrap/worker.ts) is currently deactivated on simple root nodes (`scout`, `planner`) that lack inbound edges, loops, or truncated briefs.

Decide:

1. Should lazy cross-run subsystem memory be built by **digest-pinning declared project Skills** at factory launch, by introducing a **manifest-pinned `.pi/factory-knowledge/` topic index retrieved on demand via `bootstrap_read_input`** (activating `bootstrap_read_input` on root nodes when a knowledge snapshot is pinned and advertising only a compact topic-ID directory in the shared brief), or by combining both with a strict boundary between procedural **Persona** skills and shared repository facts?
2. Should knowledge entries participate in the human-confirmed **Constraint proposal** lifecycle (`factory_propose_constraint` / `/factory review-proposal`), remain human-curated files only, or share a unified versioned store?
3. How should `/factory review-proposal` support optional **held-out / mechanical verification** (running a declared read-only check or test command against a candidate constraint or knowledge diff before human confirmation commits it) without letting read-only inspection paths execute arbitrary commands?
