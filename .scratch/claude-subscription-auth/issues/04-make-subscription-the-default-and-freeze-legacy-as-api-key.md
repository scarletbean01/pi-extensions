# 04: Make `subscription` the default, and freeze legacy as `api_key`

**What to build:** A new plan that omits `auth` runs on the subscription, while everything published or retained before this change keeps running, digest and billing path unchanged, on the API key. Publication now states how a node bills. See the [spec](../spec.md) (Implementation Decisions: defaulting is split by provenance; User Stories 1, 26-30).

**Blocked by:** 01, 03

**Status:** ready-for-agent

- [ ] A new authoring declaration or direct-run plan without `auth` resolves to `subscription`.
- [ ] A frozen Factory definition version or retained plan without `auth` resolves to `api_key` and produces the same definition digest and invocation it did before.
- [ ] Publication always stores the resolved `auth` explicitly in the Factory definition version, and changing a node's `auth` changes the definition digest.
- [ ] Re-publishing an unchanged old blueprint does not silently flip its Auth mode: the author sees the resolved value and must choose it.
- [ ] Tests at the plan-normalization and Factory publication seams cover each case, following the existing tests that freeze the permission posture and change the digest with it.
