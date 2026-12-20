# 01: Add the `auth` setting, with `api_key` explicit

**What to build:** A Claude **Delegate node** accepts an **Auth mode** setting, `auth`, with the values `subscription` and `api_key`. An explicit `auth: "api_key"` launches exactly as Claude delegates do today. A plan that omits `auth` still behaves as today (the default flips in ticket 04), so this ticket changes nothing for existing plans. See the [spec](../spec.md) (Implementation Decisions: Auth mode is a per-node delegate setting; `api_key` is the current behaviour, unchanged; User Stories 2-5).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `auth` is validated with the other delegate config fields: only `subscription` and `api_key` are accepted, and an unknown value is rejected at planning with a message listing the allowed values.
- [ ] Setting `auth` on a non-Claude harness is a validation error.
- [ ] `auth` is an ordinary config setting alongside the permission posture, not plan-only. Whether it can ride the dispatcher's nested delegate declaration within the existing eight-tool schema ceiling is confirmed, and the outcome is recorded in the ticket's notes if it cannot.
- [ ] An explicit `api_key` produces the same invocation, environment and preflight as today, including the Bedrock, Vertex and Foundry paths.
- [ ] An explicit `subscription` is accepted by validation but not yet runnable: planning fails with a clear `[configuration]` message until ticket 02 lands.
- [ ] Tests at the plan-normalization seam cover validation, the non-Claude rejection and the unchanged `api_key` invocation.
