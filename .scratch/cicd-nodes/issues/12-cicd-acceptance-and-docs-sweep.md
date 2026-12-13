# 12: CI/CD nodes acceptance and docs sweep

**What to build:** Close out the track: confirm the whole CI/CD path behaves as the [spec](../../graph-evolution/spec-cicd-nodes.md) says and that every doc agrees with the code. An operator reading the docs should learn how to declare each operation, what is frozen and who approves it, how tokens are supplied, what the known limits are, and how to read a CI/CD node in a report.

**Blocked by:** 06, 08, 09, 10, 11

**Status:** ready-for-agent

- [ ] A traceability pass maps each spec user story (1 to 68) to a passing test or an explicitly recorded out-of-scope note; gaps become new tickets, not silent omissions.
- [ ] End-to-end scenarios pass through the primary seam: red-then-green `ci_checks` loop, `ci_run` with crash recovery, publication chain (`draft_pr` then `ci_checks` on the pushed commit then `review_bundle`), infrastructure failure spending zero revisions, deadline and unconfirmed-cancel keeping the hold, and clearance detach.
- [ ] The default suite and CI run with no network or credentials; the live smoke test skips cleanly.
- [ ] Strict type-check passes against the zero-diagnostic baseline; the tools-budget test still enforces eight tools and the pinned schema hash.
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md`, `GLOSSARY.md`, `docs/factory-guide.md`, `docs/factory-settlement.md`, `docs/factory-publication.md` and `docs/factory-versions.md` are consistent with the shipped behavior, with stale claims removed; the known limits (write token scope, untrusted log text, no OS sandbox) are documented.
- [ ] The Orchestrator skill guides outside the repo (`~/.agents/skills/orchestrator`) are updated for the new node kind, or a note records why not.
- [ ] Release notes record the `cicd_evidence` sub-version and its feature-triggered, fail-closed handling in `v12`.
