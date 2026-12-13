# 10: Factory intake and export acceptance and docs sweep

**What to build:** Close out the track: confirm the whole boundary behaves as the [spec](../../graph-evolution/spec-factory-intake-export.md) says and that every doc agrees with the code. An operator reading the docs should learn how to take an item in, what the reference means, how to export and what is checked first, and what stays human.

**Blocked by:** 04, 05, 08, 09

**Status:** ready-for-agent

- [ ] A traceability pass maps each spec user story (1 to 58) to a passing test or an explicitly recorded out-of-scope note; gaps become new tickets, not silent omissions.
- [ ] End-to-end scenarios pass through the factory command layer against the fake provider: issue, pull request and failed run intake, edit and supersede with an explicit discard, settle then export to a pull request, repeat export as a no-op, export refused on a comment-triggered repository for the comment but not the body, and outcome display with the provider-state hint.
- [ ] No path auto-admits, auto-publishes, auto-discards or auto-records an outcome; a test greps the command layer and adapter for unattended triggers (polling, webhook, scheduler) and finds none.
- [ ] The default suite and CI run with no network or credentials; the live smoke test skips cleanly.
- [ ] Strict type-check passes against the zero-diagnostic baseline; the tools-budget test still enforces eight tools and the pinned schema hash.
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md`, `GLOSSARY.md`, `docs/factory-guide.md`, `docs/factory-submission.md`, `docs/factory-controls.md`, `docs/factory-publication.md`, `docs/factory-versions.md` and `docs/factory-web-viewer.md` are consistent with the shipped behavior, with stale claims removed; the untrusted-intake-text limit and the write-token scope limit are documented.
- [ ] The Orchestrator skill guides outside the repo (`~/.agents/skills/orchestrator`) are updated for the two commands, or a note records why not.
- [ ] Release notes record the v15 store bump and its migrate-on-first-write behavior.
