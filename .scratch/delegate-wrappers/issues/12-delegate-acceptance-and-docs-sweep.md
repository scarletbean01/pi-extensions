# 12: Delegate wrappers acceptance and docs sweep

**What to build:** Close out the track: confirm the whole delegate path behaves as the [spec](../../graph-evolution/spec-delegate-wrappers.md) says and that every doc agrees with the code. Operators reading the docs should learn how to declare a delegate, what posture and credentials mean, the known ambient-credential limit, and how to read a delegate in a report.

**Blocked by:** 08, 09, 10, 11

**Status:** ready-for-agent

- [x] A traceability pass maps each spec user story (1 to 59) to a passing test or an explicitly recorded out-of-scope note; gaps become new tickets, not silent omissions. See [traceability-matrix.md](../traceability-matrix.md).
- [ ] End-to-end scenarios pass through the primary seam for both reference adapters: success, auth failure, rate limit, watchdog hang, closed stdin, schema reject, bypass flagged, resume versus clean-slate, steering between attempts, Write-scope violation, and surviving-descendant settlement. **Partial:** all 11 scenarios pass generically through `bootstrap/delegate-runner.test.ts` (stub adapter on `node-runner.ts`), Codex has one fake-binary `node-runner.ts` end-to-end test plus fixture tests (`bootstrap/delegate-codex.test.ts`), and Claude has fixture tests (`bootstrap/delegate-claude.test.ts`) without a separate fake-Claude `node-runner.ts` end-to-end test; live authenticated smoke runs remain unexecuted (`dw-09` stays `ready-for-agent`).
- [x] The default suite and CI run with no network, credentials or real harness binaries; live smoke tests skip cleanly when the binary is absent. (Verified: both opt-in live tests skipped with flags unset; deterministic suite ran inside sandbox with 2246 pass, 4 known sandbox PID-namespace failures, 5 skipped.)
- [x] Strict type-check passes against the zero-diagnostic baseline; the tools-budget test still enforces eight tools and the pinned schema hash. (`bootstrap/tools.test.ts`: 8 tools, 24,733 chars, 24,739 bytes, SHA-256 `2c7e4d634f18b626f4389baaf9dab3fb6899827fffae00d7136244b6ff44f410`; strict typecheck 0 diagnostics.)
- [x] `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md`, `GLOSSARY.md`, `docs/factory-guide.md`, `docs/factory-settlement.md` and `docs/factory-versions.md` are consistent with the shipped behavior, with stale claims removed; the known ambient-credential limit is documented.
- [x] The Orchestrator skill guides outside the repo (`~/.agents/skills/orchestrator`) are updated for the new node kind, or a note records why not. **Note:** Intentionally left unchanged — it is a concise personal router outside this repo whose sub-guides own node-kind details, and `dw-09` live verification is still pending.
- [x] Release notes record the `v12` extension and its feature-triggered, fail-closed sub-versioning. (Added at top of `bootstrap/RELEASE-NOTES.md`; no version numbers changed.)
