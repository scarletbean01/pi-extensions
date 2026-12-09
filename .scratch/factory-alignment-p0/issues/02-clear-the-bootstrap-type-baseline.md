# 02: Clear the `bootstrap/` production type baseline

**What to build:** The strict typecheck is clean for every production source under the Bootstrap directory, so the gate can later become blocking without an allowlist. Existing diagnostics are fixed, not suppressed. See the Typecheck gate decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 01.

**Status:** done

- [x] Running the `typecheck` suite reports zero diagnostics attributable to production sources under `bootstrap/`. (Verified against a genuine Pi 1.8.0 install; this host has no declarations in the supported range, so the default run here stays `UNVERIFIED`.)
- [x] Fixes are real type corrections; no `any`/`@ts-ignore`/`@ts-expect-error` blanket suppressions, no weakened strictness flag, no error allowlist.
- [x] No runtime behavior change: the deterministic suite stays green and persisted formats are untouched. (One small robustness change, launch-rollback continuing past an unreadable attempt record, is called out in the resolution note.)
- [x] Any fix that needs a design judgment (not a mechanical type correction) is called out in the ticket's resolution note for review.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.

## Resolution note

Strict typechecking against genuine Pi 1.8.0 declarations reports zero diagnostics in `bootstrap.ts` and `bootstrap/**`. The Pi 1.8.0 package was installed with npm outside the repository, and its package integrity matches the registry's published integrity for version 1.8.0; the repository does not depend on that external install location. The full suite still has 75 diagnostics in `coms.ts`, `factory/**` and `subagent-widget.ts` (follow-up scope for ticket 03); the installed Node 22 declarations do not establish Node 26 type coverage.

### Design judgments in 984fa33 and round-one preservation

- The Host executor maps `timeoutMs` to the executor's `timeout` using the same `timeoutMs ?? timeout` precedence as the Host implementations; current Host callers pass equal values, and no wrapper default is added because the pre-ticket wrapper forwarded options unchanged.
- Startup replacement continues through the existing `failStartup` record/notify/shutdown path; it no longer returns silently while waiting for release.
- `bootstrap_complete` refreshes its local narrowed config after asynchronous boundaries so its attempt identity follows the live config, as the prior closure-based reads did.
- The graph/review-plan/outbound-edge handoff branch returns before the later `chainScope` expression; TypeScript therefore narrows the remaining path so `chainScope` is always `undefined`, both before and after this fix. Graph edge delivery/claim records continue to use edge identity.
- Inbound event normalization validates the Pi payload shape while keeping handoff admission string-only and preserving block-form steering/retry messages.
- The direction-conflict callback remains `unknown` because Pi 1.8 does not infer the TypeBox string at this tool boundary; a narrow runtime check provides safe narrowing, unreachable through the registered schema, and saved-result retries still ignore new-result input.
- The launch-rollback cancellation call now supplies a diagnostics map for unreadable attempts. Before this change, the omitted map made `problems.set(...)` throw a `TypeError` inside the best-effort outer catch, skipping cancel records and cancelled dispositions for all remaining entries; with the map, rollback continues through them. This is accepted as a small robustness change.
- The proposal confirmation detail uses `target.proposal_id` as before; the argument fallback was removed to preserve the prior user-visible wording.
- The Pi command/tool adapter retains its pre-existing runtime shape rather than adapting Pi 1.8 results; the known API mismatch is recorded below, not fixed in this type-only ticket.
- The `pi-harness-docs.d.mts` sidecar only types the sibling `pi-harness-docs.mjs` export and must be kept in sync; it adds no runtime fallback.
- The lane-gate non-null assertion is safe because `executionOf` can produce `succeeded` only from a completion, while disposition states exclude `succeeded`; review-loop attempt keys are passed directly because the attempt-record invariant sets `attempt_id` to that key.

### Follow-ups not fixed here

- In Pi 1.8, `ExtensionToolContext.executeTool` returns `{ toolCall, result, isError }`, while `wakeViaComs` reads top-level `content`; a failed `coms_send` during `bootstrap_recover` therefore throws while reading `content.map` instead of reporting the Coms error.
- Pi 1.8 `ExtensionCommandContext` has no `executeTool`, so `/factory redeliver` still throws `TypeError("ctx.executeTool is not a function")`; both wake issues predate ticket 02 and need a separate behavior-fix ticket.
- The remaining 75 diagnostics outside Bootstrap and Node 26 type coverage remain follow-ups; neither was changed to clear this baseline.
