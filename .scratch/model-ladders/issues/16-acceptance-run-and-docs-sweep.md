# 16: Acceptance run and docs sweep

**What to build:** Confirm the whole feature against the spec and leave no document describing the old behaviour. Each earlier ticket updates the docs for what it ships; this one checks the result.

**Spec:** [spec.md](../spec.md). User stories: all.

**Blocked by:** [09: Reviewers and middle nodes climb their own ladders](09-reviewers-and-middle-nodes-climb-their-own-ladders.md), [14: Factories allow persona fallback](14-factories-allow-persona-fallback.md), [15: Per-model metrics and viewer display](15-per-model-metrics-and-viewer-display.md)

**Status:** ready-for-agent

- [ ] Every user story in the spec is matched to a test, or listed with the reason it has none.
- [ ] An opt-in live check runs a two-rung ladder whose first model's server is stopped, and the second rung finishes the work.
- [ ] The README, Host contract, Factory guides, viewer guide, graph spec, orchestration guide and release notes agree with the shipped behaviour. None still says that factories refuse `decision.fallback` or that it is always a single pass.
- [ ] The README explains when to use a ladder, a persona fallback or both, with a worked example and its worst-case attempts.
- [ ] The orchestrator and bootstrap skills are checked, and any stale advice on models or fallbacks is updated or reported.
- [ ] ADR 0020's "not yet implemented" status is removed.
- [ ] Typecheck, deterministic and runtime suites pass, and the results are recorded here.
