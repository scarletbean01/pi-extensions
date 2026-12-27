# 10: A different persona takes over after the ladder

**What to build:** When a Direct run's builder has used up its **Model ladder**, `decision.fallback` hands the work to a different **Persona**, once, using that persona's own ladder. If it doesn't succeed either, `on_exhausted` applies. See the spec's *Persona fallback* and *Run-wide budget*.

**Spec:** [spec.md](../spec.md). User stories: 38–44.

**Blocked by:** [07: Unreachable rungs are skipped](07-unreachable-rungs-are-skipped.md), [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** ready-for-agent

- [ ] The fallback fires whether the builder's ladder ended in a rejection, a failure or an unreachable model.
- [ ] The fallback persona gets every try its ladder allows, or one if it has a single model. Failures, rejections and unreachable rungs follow the same rules as for the builder.
- [ ] With a single-model builder, the fallback fires exactly when it does today: on a valid rejection at the revision limit.
- [ ] One builder/reviewer pair is reserved for each fallback try. Other loops can't spend it, and it is released once the fallback can no longer be reached.
- [ ] An explicit cap that can't cover the builder's full tries plus the reserved attempts is rejected at planning.
- [ ] After the last fallback try, `on_exhausted` applies to a rejection. No second fallback is possible.
- [ ] The dry run, status, graph and report show the fallback persona and its rungs.
- [ ] The structured-review, two-agent-loop and one-per-run limits still apply to the fallback, with errors that say so.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
