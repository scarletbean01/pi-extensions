# 03: A failed attempt says when its model was unreachable

**What to build:** When an **Agent** can't start on its model, or its turn ends without a result because of a connection, authentication or quota error, the attempt records that cause and the report shows it. Today it says only that the worker settled without a result. This is useful without ladders and is the evidence ticket 07 relies on. See the spec's *Ladder rules in one place* and *Further Notes*.

**Spec:** [spec.md](../spec.md). User stories: 26 (groundwork).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Real evidence is captured first: what Pi reports to an extension, after its own retries, for a stopped local endpoint, a rejected credential and a quota error. Any case that can't be reproduced is named in the ticket's notes along with the source used instead.
- [ ] The recorded cause separates connection, authentication and quota errors from every other provider error, including context overflow.
- [ ] Unclear evidence is never classified as unreachable.
- [ ] An error that Pi's own retries recover from leaves no failure cause on a successful attempt.
- [ ] Status and the report show the cause in plain words, with no secrets, tokens or raw provider payloads.
- [ ] The run's outcome is unchanged: the node still fails as it does today.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
