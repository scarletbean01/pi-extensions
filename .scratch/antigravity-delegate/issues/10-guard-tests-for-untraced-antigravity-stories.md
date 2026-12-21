# 10: Guard tests for untraced Antigravity stories

**What to build:** Five spec stories had no test and no verified-live note when ticket 09 traced the spec (see the Antigravity section of the [traceability matrix](../../delegate-wrappers/traceability-matrix.md)). Add small deterministic guard tests so each is traced. See the [spec](../spec.md) (User Stories 6, 58, 59, 62, 63).

**Blocked by:** none, but story 58 first needs a small refactor: `bootstrap/planning.ts` (retained-Factory stub path, near line 1871) hardcodes `capabilities: { claude, codex, antigravity }`; build that map from the registry keys before the guard test can pass. The story 59 guard must match import or call syntax, not the substring `spawn` (the adapter legitimately has `spawnError`).

**Status:** ready-for-agent

- [ ] Story 6: a test shows the Antigravity preflight and invocation never open, read or hash a credential file (for example a fake `agy` plus an fs-access check, or an assertion that the adapter module imports no file-reading API for credentials).
- [ ] Story 58: a test asserts `node-runner.ts`, the planning module and the dispatcher contain no `"antigravity"` or `"agy"` string switch (registry-driven only).
- [ ] Story 59: a test asserts `delegate-antigravity.ts` imports no `child_process` and calls no `kill` or `spawn`.
- [ ] Stories 62 and 63: a docs-consistency test asserts ADR 0015, `bootstrap/RELEASE-NOTES.md` and `bootstrap/README.md` name Antigravity as the third adapter and list the scoped-posture known limits (session directory writable, saved hooks/plugins/MCP may apply).
- [ ] Matrix rows A6, A58, A59, A62 and A63 are updated to cite the new tests.
