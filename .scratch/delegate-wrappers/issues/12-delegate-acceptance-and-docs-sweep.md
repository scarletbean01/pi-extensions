# 12: Delegate wrappers acceptance and docs sweep

**What to build:** Close out the track: confirm the whole delegate path behaves as the [spec](../../graph-evolution/spec-delegate-wrappers.md) says and that every doc agrees with the code. Operators reading the docs should learn how to declare a delegate, what posture and credentials mean, the known ambient-credential limit, and how to read a delegate in a report.

**Blocked by:** 08, 09, 10, 11

**Status:** ready-for-agent

- [ ] A traceability pass maps each spec user story (1 to 59) to a passing test or an explicitly recorded out-of-scope note; gaps become new tickets, not silent omissions.
- [ ] End-to-end scenarios pass through the primary seam for both reference adapters: success, auth failure, rate limit, watchdog hang, closed stdin, schema reject, bypass flagged, resume versus clean-slate, steering between attempts, Write-scope violation, and surviving-descendant settlement.
- [ ] The default suite and CI run with no network, credentials or real harness binaries; live smoke tests skip cleanly when the binary is absent.
- [ ] Strict type-check passes against the zero-diagnostic baseline; the tools-budget test still enforces eight tools and the pinned schema hash.
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md`, `GLOSSARY.md`, `docs/factory-guide.md`, `docs/factory-settlement.md` and `docs/factory-versions.md` are consistent with the shipped behavior, with stale claims removed; the known ambient-credential limit is documented.
- [ ] The Orchestrator skill guides outside the repo (`~/.agents/skills/orchestrator`) are updated for the new node kind, or a note records why not.
- [ ] Release notes record the `v12` extension and its feature-triggered, fail-closed sub-versioning.
