# 11: Blocking Write scope outcomes

**What to build:** With blocking mode opted in, an **Attempt** with a proven **Write scope** violation fails with durable evidence, without touching the revision or verdict machinery. See the Write scope decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 10.

**Status:** ready-for-agent

- [ ] A proven violation records node, attempt, offending paths and allowed scope as durable evidence, fails the attempt, blocks its dependants, and settles its review loop under existing failure rules.
- [ ] A violation never fabricates a Decision node reject verdict, reserves no revision and consumes no revision budget, creates no successor handoff, and rolls back no files; the ADR 0007 command decision-routing contract is unchanged.
- [ ] Blocking mode does not credit a passing test, artifact or earlier check in place of passing Write scope evidence; incomplete evidence is `unverified` and cannot authorize success.
- [ ] An ordinary actionable test failure still uses the existing verdict, reservation and handoff path, shown in the same test run as a violation for contrast.
- [ ] Tests cover violation versus expected test rejection in a review loop, dependants blocked, and the durable evidence contents.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
