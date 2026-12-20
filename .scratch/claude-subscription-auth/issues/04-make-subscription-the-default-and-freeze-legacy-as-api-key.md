# 04: Make `subscription` the default, and freeze legacy as `api_key`

**What to build:** A new plan that omits `auth` runs on the subscription, while everything published or retained before this change keeps running, digest and billing path unchanged, on the API key. Publication now states how a node bills. See the [spec](../spec.md) (Implementation Decisions: defaulting is split by provenance; User Stories 1, 26-30).

**Blocked by:** 01, 03

**Status:** done

- [x] A new authoring declaration or direct-run plan without `auth` resolves to `subscription`.
- [x] A frozen Factory definition version or retained plan without `auth` resolves to `api_key` and produces the same definition digest and invocation it did before.
- [x] Publication always stores the resolved `auth` explicitly in the Factory definition version, and changing a node's `auth` changes the definition digest.
- [x] Re-publishing an unchanged old blueprint does not silently flip its Auth mode: the author sees the resolved value and must choose it.
- [x] Tests at the plan-normalization and Factory publication seams cover each case, following the existing tests that freeze the permission posture and change the digest with it.

## Notes

- **Provenance option:** `DelegatePlanOptions.provenance` (`"authored" | "frozen"`, `bootstrap/delegate-config.ts`). `normalizeAgents` (new authoring: dispatcher plans, direct runs and Factory publication drafts, both `source` values) sets `authored`, which resolves a missing Claude `auth` to `subscription` and writes it. The default is `frozen` (fail-safe), used by every other reader: retained definitions in `prepareFromRetainedDefinition`, `session-store` worker-config reads, and adapter `validateConfig`. Codex/Antigravity never get an `auth`.
- **Frozen reads are not rewritten.** A frozen Claude config without `auth` stays byte for byte as stored (so the plan fingerprint used for replay detection and the definition digest are unchanged) and reads as `api_key` through one resolver, `resolveDelegateAuth` (also used for the planning preflight settings, which now always carry the resolved mode). Deviation from "normalization always writes the resolved value": writing `api_key` into retained configs would have changed their fingerprint for no behavioural gain. Evidence (ticket 05) and the adapter already read an absent value as `api_key`, so the end-to-end mode is the same.
- **Publication:** the definition is the normalized plan, so `auth` is stored explicitly and hashed like `permission_posture`; stating the default explicitly (`subscription`) is the same digest as omitting it, and `api_key` is a different digest. Restoring a legacy version reuses its payload verbatim, so its digest is unchanged.
- **Re-publishing an old blueprint:** a Factory update is always a full draft supplied by the author (there is no draft-from-version editor; `factory/editor.ts` is only the brief text editor). `updateOrRestoreFactory` now compares the draft with the current version: if a Claude delegate node that is stored without `auth` (so it runs on `api_key`) is declared again in the draft without `auth`, the update is refused with a message naming the node, its current mode `api_key`, what omission would resolve to (`subscription`) and that `auth` must be stated either way. Stating `api_key` or `subscription` is accepted. Renamed or new nodes take the default. First publication has no old billing path, so it just takes the default.
- **Tests updated to the new provenance rules (not weakened):** the plan-normalization defaults and the factory-definition/viewer assertions that expected an unstated `auth` to show `api_key` now expect the resolved `subscription` for newly published definitions; `delegate-adapters-e2e.test.ts` plans with fake `claude` binaries signing in by API key now declare `auth: "api_key"` explicitly (`apiKeyAuth`), since a new plan without `auth` runs on the subscription login and would be preflighted with `claude auth status`.
- No schema change, so the dispatcher schema baseline is unchanged. Docs sweep stays with ticket 06.
