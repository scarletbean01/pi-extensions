# 06: Investigate suspected lost second handoff race in `reads-plus-join`

**What to build:** Reproduce and determine the origin of the single `after/reads-plus-join/trial-2` timeout where the second inbound handoff arrived in the same millisecond as `outbound_response` for the first pre-admission aborted turn, then fix the root cause with a regression test without altering historical benchmark evidence.

Spec: `../spec.md` (User Story 21; Testing Decisions: Seam 4).

**Blocked by:** none

**Status:** unconfirmed (open follow-up — not reproduced)

**Origin / attribution:** **Unconfirmed.** `HEAD` failed 1/4 (`after/reads-plus-join/trial-2`, plus supplementary `trial-4` succeeded); `BEFORE` failed 0/4. While `coms.ts` is unchanged between `d1c82db` and `fff60de`, `bootstrap/worker.ts` changed in the join path (including `rememberClaim`, `rehydrateClaims`, and `context_with_system` filtering), so a regression introduced by `HEAD` is **not** ruled out until reproduced on `BEFORE` or isolated in a targeted test.

## Evidence (existing, read-only)

- Failing trial: `docs/token-benchmark/evidence/token-efficiency-p2/after/reads-plus-join/trial-2/` (`outcome=incomplete`, `90,825 ms`, recorded in `docs/token-benchmark/evidence/token-efficiency-p2/metadata.json`).
- Documented timeline in `docs/token-benchmark/README.md` (Limitations item 2):
  - In `a3-join`, the first handoff (`a2-orch`, `bs-360f32e7`) arrived at `21:07:10.541Z`, triggering `assistant stop=aborted` at `.552Z` while waiting for `a1-glossary`.
  - The second handoff (`a1-glossary`, `bs-81dc10dc`) arrived at **`.567Z`** — the **exact same millisecond** as `outbound_response` for `bs-360f32e7` (`.567Z`).
  - `custom_msg:coms-inbound` was never written for `bs-81dc10dc`, and `a3-join` idled until timeout (`90,825 ms`).
  - `a2-orch` logged `orphan_response` at `.567Z` and shut down at `.648Z`; this also happens in all 6 original join trials across both variants and is normal for the first sender.
- Comparison against passing trials:
  - In the 5 original passing join trials, the second `inbound_prompt` arrived `37–1,036 ms` *after* `outbound_response`.
  - In the supplementary `trial-4` pair (`docs/token-benchmark/evidence/token-efficiency-p2/supplementary/reads-plus-join-t4/`), the gaps were `165 ms` (`HEAD`) and `439 ms` (`BEFORE`). Both succeeded and did **not** reproduce the race.

## Reproduction scope

- Target the `reads-plus-join` handoff window where the second `inbound_prompt` arrives concurrently with (same millisecond / before completion of) `outbound_response` logging for the first aborted pre-admission turn.
- Compare both `BEFORE` (`d1c82db`) and `HEAD` (`fff60de` or current branch) to determine whether the race is pre-existing in `coms.ts` / `hc` delivery or introduced by the `bootstrap/worker.ts` join-path changes.
- Suggested ways to reproduce cheaply without burning live trials first:
  1. Inspect `bootstrap/worker.ts` and `coms.ts` around pre-admission abort, `outbound_response`, and concurrent `inbound_prompt` handling.
  2. Write a deterministic concurrency/interleaving test firing the second inbound handoff before the first `outbound_response` finishes logging, against both `BEFORE` and `HEAD`.
  3. Only if needed, run repeated `P2_WORKLOADS=reads-plus-join` interleaved runs using `docs/token-benchmark/scripts/run-p2-benchmark.mjs` with a fresh temp `P2_OUTPUT_DIR`.

## Acceptance criteria

- [ ] Root cause identified with a deterministic reproduction (or explicit evidence proving whether `BEFORE` shares the race).
- [ ] Fix implemented with a regression test covering concurrent second-handoff arrival during first-handoff `outbound_response`.
- [ ] Original `after/reads-plus-join/trial-2` evidence remains untouched (do not overwrite historical benchmark artifacts).
