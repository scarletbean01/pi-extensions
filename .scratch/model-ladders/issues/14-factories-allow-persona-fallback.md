# 14: Factories allow persona fallback

**What to build:** Published factories can use `decision.fallback`, with or without ladders. The current ban is lifted. See the spec's *Persona fallback* and *Factories*.

**Spec:** [spec.md](../spec.md). User stories: 49, 50.

**Blocked by:** [10: A different persona takes over after the ladder](10-a-different-persona-takes-over-after-the-ladder.md), [12: Factories run ladders](12-factories-run-ladders.md)

**Status:** ready-for-agent

- [ ] Publication accepts `decision.fallback` and freezes the fallback persona with its resolved ladder. The test that asserts it is refused is replaced.
- [ ] The managing session starts the fallback agent through the same succession mechanism.
- [ ] Settlement and Capacity holds cover the fallback's agents.
- [ ] While a fallback is still possible, no exhaustion request is raised. One is raised if the fallback is used up too.
- [ ] The structured-review, two-agent-loop and one-per-run limits are enforced at publication.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
