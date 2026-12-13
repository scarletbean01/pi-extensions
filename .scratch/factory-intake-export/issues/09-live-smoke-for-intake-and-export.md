# 09: Opt-in live smoke test for intake and export

**What to build:** Confidence that intake and export work against the real service where a test repository and tokens exist, without ever making the default suite or CI depend on them. See Testing Decisions in the [spec](../../graph-evolution/spec-factory-intake-export.md).

**Blocked by:** 05, 07

**Status:** ready-for-agent

- [ ] The live smoke test is gated on a configured test repository and tokens and skips cleanly otherwise; the default suite and CI need no network or credentials.
- [ ] When enabled it runs one intake of a test issue (including an unchanged re-intake returning the original receipt) and one export onto a test pull request twice (the second a no-op), then cleans up after itself.
- [ ] It records in the ticket evidence what the real service returned that differs from the fake provider (response shapes, rate-limit headers, workflow-trigger detection results).
- [ ] Any divergence found is fixed in the fake or recorded as a finding with a follow-up ticket.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
