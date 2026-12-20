# 01: Add the `auth` setting, with `api_key` explicit

**What to build:** A Claude **Delegate node** accepts an **Auth mode** setting, `auth`, with the values `subscription` and `api_key`. An explicit `auth: "api_key"` launches exactly as Claude delegates do today. A plan that omits `auth` still behaves as today (the default flips in ticket 04), so this ticket changes nothing for existing plans. See the [spec](../spec.md) (Implementation Decisions: Auth mode is a per-node delegate setting; `api_key` is the current behaviour, unchanged; User Stories 2-5).

**Blocked by:** None (can start immediately)

**Status:** done

- [x] `auth` is validated with the other delegate config fields: only `subscription` and `api_key` are accepted, and an unknown value is rejected at planning with a message listing the allowed values.
- [x] Setting `auth` on a non-Claude harness is a validation error.
- [x] `auth` is an ordinary config setting alongside the permission posture, not plan-only. Whether it can ride the dispatcher's nested delegate declaration within the existing eight-tool schema ceiling is confirmed, and the outcome is recorded in the ticket's notes if it cannot.
- [x] An explicit `api_key` produces the same invocation, environment and preflight as today, including the Bedrock, Vertex and Foundry paths.
- [x] An explicit `subscription` is accepted by validation but not yet runnable: planning fails with a clear `[configuration]` message until ticket 02 lands.
- [x] Tests at the plan-normalization seam cover validation, the non-Claude rejection and the unchanged `api_key` invocation.

## Notes

- `auth` is validated in `normalizeDelegateConfig` (`bootstrap/delegate-config.ts`) as an ordinary setting (not plan-only, so the dispatcher accepts it). It is only written to the normalized config when present; an absent `auth` leaves digests unchanged.
- **Schema ceiling:** `auth` fits the dispatcher's nested delegate declaration and the eight-tool count, but it does *not* fit the old pinned character bound (25,032 = 24,582 + 450; the addition cost 96 characters). The baseline was re-pinned in `bootstrap/test-support/schema-baseline.ts`: 25,110 chars / 25,116 bytes, base 24,582 -> 24,678 (slack 450 and the 18-character headroom unchanged, new bound 25,128), new validation SHA-256, and the sentence in `bootstrap/README.md`. Tickets that add further model-facing schema text must re-pin again.
- Explicit `subscription` is rejected by the Claude adapter (`validateConfig` and `buildInvocation`) with `[configuration] ... auth "subscription" is not runnable yet`; ticket 02 replaces this. The explicit `api_key` equivalence tests were green on first run, since `api_key` is a no-op, so they act as regression guards.
