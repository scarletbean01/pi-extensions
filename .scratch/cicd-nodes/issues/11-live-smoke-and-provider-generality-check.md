# 11: Opt-in live smoke test and provider-generality check

**What to build:** Confidence that the GitHub adapter works against the real service where a test repository and token exist, and proof that the seam is genuinely provider-agnostic. A gated live smoke test exercises one check wait and one draft PR upsert end to end; a second, minimal fake-provider adapter in the test suite proves a new provider needs no runner change. See Providers and testing in the [spec](../../graph-evolution/spec-cicd-nodes.md).

**Blocked by:** 07, 08

**Status:** ready-for-agent

- [ ] The live smoke test is gated on a configured test repository and token and skips cleanly otherwise; the default suite and CI need no network or credentials.
- [ ] When enabled it checks one `ci_checks` wait on a known commit and one `draft_pr` upsert twice (second run updates, no duplicate), cleans up after itself, and records observed behaviors (dispatch response shape, rate-limit headers) in the ticket evidence.
- [ ] A second minimal provider adapter exists only in tests; it runs the primary-seam scenarios with zero changes to the runner, and a grep-style test asserts the runner references no provider by name.
- [ ] Any divergence between the real service and the fake provider found by the smoke test is fixed in the fake or recorded as a finding with a follow-up ticket.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
