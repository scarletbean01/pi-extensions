# 16: Acceptance run and docs sweep

**What to build:** Confirm the whole feature against the spec and leave no document describing the old behaviour. Each earlier ticket updates the docs for what it ships; this one checks the result.

**Spec:** [spec.md](../spec.md). User stories: all.

**Blocked by:** [09: Reviewers and middle nodes climb their own ladders](09-reviewers-and-middle-nodes-climb-their-own-ladders.md), [14: Factories allow persona fallback](14-factories-allow-persona-fallback.md), [15: Per-model metrics and viewer display](15-per-model-metrics-and-viewer-display.md)

**Status:** done

- [x] Every user story in the spec is matched to a test, or listed with the reason it has none.
- [x] An opt-in live check runs a two-rung ladder whose first model's server is stopped, and the second rung finishes the work.
- [x] The README, Host contract, Factory guides, viewer guide, graph spec, orchestration guide and release notes agree with the shipped behaviour. None still says that factories refuse `decision.fallback` or that it is always a single pass.
- [x] The README explains when to use a ladder, a persona fallback or both, with a worked example and its worst-case attempts.
- [x] The orchestrator and bootstrap skills are checked, and any stale advice on models or fallbacks is updated or reported. (Skills live outside the worktree at `/home/deplague/.agents/skills/` as symlinks into the Nix store, so all stale passages are reported below for editing in their home-manager source.)
- [x] ADR 0020's "not yet implemented" status is removed.
- [x] Typecheck, deterministic and runtime suites pass, and the results are recorded here. (Round 3 outside-sandbox review results recorded below.)

## Notes

### Docs updated in this ticket
- `docs/adr/0020-climb-a-persona-model-ladder-before-persona-fallback.md`: removed `not yet implemented` from the `Status:` line (now `Status: accepted.`) and updated past-tense intro phrasing.
- `bootstrap/README.md`: added **When to use a ladder, a persona fallback, or both** under `### Model ladders (\`models:\`)` with a worked example (`builder` `fast x2, opus:high x1`, `reviewer` `review x2`, `specialist` fallback `opus:high x2`) giving exact `R = 5`, `builder + fallback = 5`, `reviewer = 6`, default `max_total_attempts` / `worst_case_attempts = 11`, reserved fallback capacity `4`, and explicit floor `10` (verified against `bootstrap/decisions.ts` and `bootstrap/planning.ts`).
- `bootstrap/RELEASE-NOTES.md`: added newest top section `# Model ladders and persona fallback in factories (\`v13\`)` covering authoring, `LADDER_VERSION = 13`, unreachable skips, safe stops, review loops and blind reviewers, `decision.fallback` in both Direct runs and factories (`ESCALATION_LADDER_VERSION = 2`), factory execution/exhaustion/settlement, graph/reports/metrics/viewer visibility, and the opt-in live check.
- `bootstrap/model-ladder-live.test.ts`: added opt-in live check gated by `PI_BOOTSTRAP_LIVE_MODEL_LADDER=1` (skips cleanly when unset, following `delegate-*-live.test.ts`). Launches real Pi + Coms RPC workers via `BootstrapService` with `dead-local/model x2` pointing at a stopped local HTTP server and `live-local/model x1` pointing at a live local fake provider, asserting `model_failure_cause: "connection"`, immediate skip of rung 1 (only 2 agents launched), rung 2 success, `ladder_history.skipped_rungs`, and zero `homeLeaks`.

### Docs checked and confirmed free of stale `decision.fallback` / single-pass / factory-refusal claims
- `bootstrap/README.md` (lines 156–164, 696, 873), `bootstrap/HOST.md`, `bootstrap/RELEASE-NOTES.md`, `GRAPH-SPEC.md`, `ORCHESTRATION.md`, `docs/factory-guide.md`, `docs/factory-publication.md`, `docs/factory-settlement.md`, `docs/factory-direction.md`, `docs/factory-versions.md`, `docs/factory-web-viewer.md`, and `bootstrap/docs.test.ts` (18/18 passed).
- No doc in the worktree still says factories refuse `decision.fallback`, that `decision.fallback` is always a single pass, or that ADR 0020 is not yet implemented.

### Stale advice found in skills (outside worktree — Nix store symlinks; edit in home-manager source)
1. `/home/deplague/.agents/skills/orchestrator/bootstrap/GUIDE.md`:
   - Version table omits `v13` (`LADDER_VERSION = 13`) for model ladders (stops at `v12`).
   - Line 173: says any failure in a loop body stops the loop immediately (false when that node has a **Model ladder**, or when a ladder builder exhausts into `decision.fallback`).
   - Line 175 (`Escalating loops (decision.fallback)`): still states `"at most ONE escalating loop per Direct run — Factory publication rejects the opt-in"`, `"one fallback pass"`, `"fallback pass (builder + reviewer = 2 Attempts)"`, and references superseded `"ADR 0014"`.
   - Line 181: says `max_total_attempts` is `"valid only with a decision node"` (now also valid in any plan containing a **Model ladder**), and does not account for ladder tries or `2 × fallback_tries`.
   - `Personas` section documents only `model:`, not `models:` ladders (or that `max_revisions` is replaced when the builder has a ladder, or that `graph.ceilings.maxRevisions` caps ladders).
2. `/home/deplague/.agents/skills/orchestrator/factory/GUIDE.md`:
   - Version section omits `v13` (`LADDER_VERSION = 13`) for model ladders.
   - Does not mention `models:` ladders on file/inline personas, frozen `model_ladder` / `fallback_spec`, `decision.fallback` now being allowed in factories, used-up ladders raising exhaustion requests (with Restart applying only when ended unreachable), or `model_ladder` metrics in `/factory metrics`.
3. `/home/deplague/.agents/skills/orchestrator/delegate/GUIDE.md`:
   - No mention of `models:` ladders or `decision.fallback` in planning/supervision guidance (or that `max_revisions` must be omitted when a loop builder has a ladder).
4. `/home/deplague/.agents/skills/orchestrator/widget/GUIDE.md`:
   - `Subagents with a persona` documents only `model:`, not that a persona with `models:` runs on its first rung and notes that the rest of the ladder is ignored.
5. `/home/deplague/.agents/skills/bootstrap/SKILL.md`:
   - `Personas` section documents only `model:`, not `models:` ladders.
   - Does not mention `decision.fallback` or `v13` (`LADDER_VERSION`).
   - Older description of `bootstrap_generate` dry run / tool activation predates ladders.
6. `/home/deplague/.agents/skills/orchestrator/SKILL.md`:
   - Token and model strategy mentions picking a single model per role, with no mention of `models:` ladders or `decision.fallback` in factories.

### User story → test traceability (spec stories 1–57)

- **Authoring**
  - 1 (multiple models with tries): `bootstrap/model-ladder.test.ts` (`resolveModelLadder resolves aliases, full IDs, colon tags, thinking preceden...`)
  - 2 (aliases or full provider/model IDs): `bootstrap/model-ladder.test.ts` (`resolveModelLadder...`)
  - 3 (per-rung thinking level): `bootstrap/model-ladder.test.ts` (`resolveModelLadder...`)
  - 4 (omitted count means 1 try): `bootstrap/model-ladder.test.ts` (`resolveModelLadder...`)
  - 5 (`model:` personas unchanged): `bootstrap/model-ladder.test.ts` (`changed ladder changes plan fingerprint while non-ladder plans keep theirs`), `bootstrap/escalation-fallback.test.ts`
  - 6 (both `model:` and `models:` is error): `bootstrap/model-ladder.test.ts` (`planning rejects invalid ladders naming persona file, field, and offending e...`)
  - 7 (errors name file, field, entry): `bootstrap/model-ladder.test.ts` (`planning rejects invalid ladders...`)
  - 8 (inline Factory draft personas accept ladders): `bootstrap/factory-model-ladder.test.ts` (`inline and file personas share ladder validation, freeze resolved r...`)
  - 9 (`/sub --persona` uses first model and says so): `subagent-widget/subagent-widget.test.ts` (`/sub --persona with a model ladder uses the first rung, notes the...`)
- **Planning**
  - 10 (dry run shows resolved ladder): `bootstrap/model-ladder.test.ts` (`dry run shows resolved ladder rungs, worst-case attempts, and accepts offli...`)
  - 11 (dry run shows worst-case attempts): `bootstrap/model-ladder.test.ts` (`dry run shows resolved ladder rungs, worst-case attempts...`)
  - 12 (unresolvable model fails planning): `bootstrap/model-ladder.test.ts` (`planning rejects invalid ladders...`)
  - 13 (unreachable model does not fail planning): `bootstrap/model-ladder.test.ts` (`dry run shows resolved ladder rungs, worst-case attempts, and accepts offli...`)
  - 14 (over-limit ladders rejected, not trimmed): `bootstrap/model-ladder.test.ts` (`planning rejects invalid ladders...`, `maxRevisions ceiling caps ladders...`)
  - 15 (existing revision ceiling caps ladders): `bootstrap/model-ladder.test.ts` (`maxRevisions ceiling caps ladders counting N tries as N-1 revisions without...`)
  - 16 (lower explicit run-wide attempt cap): `bootstrap/model-ladder-run.test.ts` (`explicit max_total_attempts cuts ladder short and names the cap...`)
  - 17 (builder ladder + `max_revisions` error): `bootstrap/model-ladder-review-loop.test.ts` (`planning: builder ladder replaces max_revisions, ignores defaul...`)
  - 18 (changed ladder changes plan fingerprint): `bootstrap/model-ladder.test.ts` (`changed ladder changes plan fingerprint while non-ladder plans keep theirs`)
- **Climbing the ladder**
  - 19 (failed/crashed/timed-out/resultless retried on same rung): `bootstrap/model-ladder-run.test.ts` (`x3, x2 ladder keeps failing through 3 tries on model 1 and 2 on model 2`, `Finding 1 & 9: task timeout consumes a try...`, `Findings 5, 6, 7... pre-admission crash`)
  - 20 (output contract / required checks refusal): `bootstrap/model-ladder.test.ts` (`pure ladder module table: classifyAttemptOutcome and decideLadderStep`), `bootstrap/model-ladder-run.test.ts` (`story 20: completion refused for output contract consumes one try only after agent ends without an accepted result`, `Finding D: required checks on rung-2 winner pass admission and status e...`)
  - 21 (`partial` uses up a try): `bootstrap/model-ladder-run.test.ts` (`partial uses up a try while retaining hold; last-try partial stands`)
  - 22 (last try's `partial` stands): `bootstrap/model-ladder-run.test.ts` (`partial uses up a try while retaining hold; last-try partial stands`), `model-ladder-run.test.ts` (`dispatcher-finalized standing partial...`)
  - 23 (rejection charges only revised node): `bootstrap/model-ladder-review-loop.test.ts` (`reviewer and middle ladders retry their own iteration...`, `mixed failure + 2 rejections on x3 rung...`)
  - 24 (successful re-runs of middle/reviewer free): `bootstrap/model-ladder-review-loop.test.ts` (`reviewer and middle ladders retry their own iteration and retai...`)
  - 25 (cancellation and human wait never use up a try): `bootstrap/model-ladder.test.ts` (`pure ladder module table`), `bootstrap/model-ladder-safety.test.ts` (`Run cancel before, during (committed), and after succession step prevents further agents and never uses a try`), `bootstrap/factory-model-ladder.test.ts` (`human wait in a factory chain is read from the ladder's current age...`)
  - 26 (unreachable rung skipped at once): `bootstrap/model-ladder-run.test.ts` (`unreachable rungs (connection, auth, quota) skip remaining tries witho...`), `bootstrap/model-ladder-live.test.ts` (opt-in live check)
  - 27 (blocked Write scope violation stops ladder for attention): `bootstrap/model-ladder-safety.test.ts` (`Write scope violation: blocking mode ends ladder as needs_attention; warning-only climbs normally`, `Finding 6: blocking Write scope violation stays needs_attention...`)
  - 28 (unproven stopped previous agent stops ladder for attention): `bootstrap/model-ladder-safety.test.ts` (`Previous agent unproven stopped ends ladder as needs_attention and k...`)
  - 29 (run cancel stops further rungs): `bootstrap/model-ladder-run.test.ts` (`Finding 2 & 13: service.cancel during attempt 1...`), `bootstrap/model-ladder-safety.test.ts` (`Run cancel before, during (committed), and after succession step...`)
  - 30 (downstream waits until ladder and fallback finish): `bootstrap/model-ladder-run.test.ts` (`Finding 3`, `Finding 4`, `Findings 8, 10, 11: dependent waits past timeout`, `r3 Finding 2: third step of a chain defers...`)
  - 31 (`fail_fast` reacts only to final failure): `bootstrap/model-ladder-run.test.ts` (`x3, x2 ladder keeps failing...` asserts `readFailFast` undefined until attempt 5)
  - 32 (write paths held across every change of agent): `bootstrap/model-ladder-run.test.ts` (`x3, x2 ladder keeps failing...` asserts `acquireCheckoutObservation` rejects between attempts), `bootstrap/model-ladder-safety.test.ts` (`Round 5 Blocking 1...`)
- **What each agent sees**
  - 33 (rejected agent continues in own session): `bootstrap/model-ladder-review-loop.test.ts` (`mixed failure + 2 rejections on x3 rung...`), `bootstrap/model-ladder-fallback.test.ts` (`regression (11): in-session revision prompt on fallback agent...`)
  - 34 (fresh agent gets assignment, reports, findings): `bootstrap/model-ladder-run.test.ts` (`x3, x2 ladder keeps failing...`), `bootstrap/model-ladder-review-loop.test.ts` (`mixed failure + 2 rejections on x3 rung...`)
  - 35 (fresh agent told earlier changes remain and may rewrite): `bootstrap/model-ladder-run.test.ts` (`Earlier changes remain in the checkout and may be rewritten`), `bootstrap/model-ladder-review-loop.test.ts`, `bootstrap/model-ladder.test.ts`
  - 36 (reviewer keeps session when builder changes model): `bootstrap/model-ladder-review-loop.test.ts` (`mixed failure + 2 rejections on x3 rung...`, `T09 r1 Finding 6`)
  - 37 (reviewer not told builder's model): `bootstrap/model-ladder-review-loop.test.ts` (`mixed failure + 2 rejections on x3 rung...` lines 465–466, 481)
- **Persona fallback**
  - 38 (different persona takes over after builder ladder): `bootstrap/model-ladder-fallback.test.ts` (`builder ladder exhausted by rejection hands off to fallback once (v2 escalation)`)
  - 39 (fallback persona's own ladder honoured): `bootstrap/model-ladder-fallback.test.ts` (`fallback persona with its own ladder climbs failures and rejections...`), `bootstrap/factory-persona-fallback.test.ts` (`ladder builder + ladder fallback in a factory climbs fallback r...`)
  - 40 (fallback fires on rejection, failure, or unreachable): `bootstrap/model-ladder-fallback.test.ts` (`...by rejection`, `...by failure (no review)`, `...ended unreachable`)
  - 41 (at most one persona fallback per loop): `bootstrap/escalation-fallback.test.ts` (`fallback rejection applies on_exhausted without starting a second fallback`), `bootstrap/model-ladder-fallback.test.ts` (`planning: fallback limits...`)
  - 42 (fallback attempts reserved): `bootstrap/model-ladder-fallback.test.ts` (`reserved capacity protects one pair per fallback try from competing loops and releases...`), `bootstrap/escalation-capacity.test.ts`
  - 43 (single-model builder `decision.fallback` unchanged): `bootstrap/escalation-fallback.test.ts`, `bootstrap/model-ladder-fallback.test.ts` (`single-model builder still never...`)
  - 44 (`on_exhausted` applied after last fallback try): `bootstrap/model-ladder-fallback.test.ts` (`fallback persona with its own ladder climbs failures and rejections, then applies on_e...`)
- **Interruption and recovery**
  - 45 (waits while dispatcher / managing session closed): `bootstrap/model-ladder-safety.test.ts` (`Interruption at each succession step...` asserts no agent starts while dispatcher is closed), `bootstrap/factory-model-ladder.test.ts` (`managing session drives ladder succession under authority checks...`)
  - 46 (status says waiting for next agent to start): `bootstrap/model-ladder-run.test.ts` (`waiting_for_next_agent: true`, `waiting for next agent`), `bootstrap/factory-model-ladder.test.ts`
  - 47 (interrupted launch surfaces `needs_attention`): `bootstrap/model-ladder-safety.test.ts` (`Interruption at each succession step (including N4 dead launch owner...)`)
  - 48 (recovery resends unclaimed handoff without spending a try): `bootstrap/model-ladder-safety.test.ts` (`Finding I & succession recovery: resend unclaimed offer without spen...`), `bootstrap/model-ladder-fallback.test.ts` (`regression (6)...`)
- **Factories**
  - 49 (ladders and persona fallback in published definitions): `bootstrap/factory-model-ladder.test.ts`, `bootstrap/factory-persona-fallback.test.ts`
  - 50 (resolved ladder frozen into definition version): `bootstrap/factory-model-ladder.test.ts` (`inline and file personas share ladder validation, freeze resolved r...`), `bootstrap/factory-persona-fallback.test.ts` (`publication freezes fallback persona and its resolved ladder in...`)
  - 51 (used-up ladder raises exhaustion request): `bootstrap/factory-ladder-exhaustion.test.ts` (`standalone used-up ladder raises exhaustion request, blocks Re...`, `t12 r1-5 (rejection exhaustion)...`)
  - 52 (Restart still applies when ended unreachable): `bootstrap/factory-ladder-exhaustion.test.ts` (`unreachable rungs: all unreachable or last remaining unreachab...`, `review loop with unreachable builder ladder allows Restart...`)
  - 53 (settlement accounts for every agent started): `bootstrap/factory-model-ladder.test.ts` (`settlement keeps capacity holds while any ladder agent (root or suc...`), `bootstrap/factory-persona-fallback.test.ts` (`Finding 4...`)
- **Visibility**
  - 54 (graph shows current model, try, rung): `bootstrap/graph-view.test.ts` (`model ladder annotation shows model, try, rung...`), `bootstrap/graph-widget.test.ts` (`graph widget renders a ladder node as one node with model, try, rung...`)
  - 55 (report lists attempts with model, outcome, move reason): `bootstrap/model-ladder.test.ts` (`buildLadderReportHistory orders attempts, derives move reasons, marks skip...`), `bootstrap/model-ladder-metrics-viewer.test.ts` (`standalone ladder node exposes full attempt history...`)
  - 56 (skipped rungs shown as unavailable): `bootstrap/model-ladder.test.ts` (`buildLadderReportHistory...`), `bootstrap/model-ladder-run.test.ts` (`unreachable rungs...`), `bootstrap/model-ladder-metrics-viewer.test.ts` (`r1 F2 & F3...`)
  - 57 (factory per-model metrics): `bootstrap/model-ladder-metrics-viewer.test.ts` (`model ladder metrics count finished, passed_up, unreachable...`, `viewer Stats DOM renders Model ladder metrics table...`)

### Round 1 review fixes applied
- **Finding 1 (Blocking):** Updated `bootstrap/model-ladder-live.test.ts` to (a) follow `runtime-smoke.test.ts` startup sequence for `--allowed-skills none` (wait for `coms ready` on stdout, send `/bootstrap-launch <msg>`, wait for ready record, send `<msg>`), (b) read `readJson<WorkerCompletion>(...).result.status`/`.summary`, and (c) capture and print worker stdout/stderr on assertion failure.
- **Finding 2 (Blocking):** Updated `GRAPH-SPEC.md` (lines 70, 81, Section 5 steps 6 & 8, ending-the-process model failure bullet, Section 12 defaults & decisions) and `bootstrap/README.md` (review-loop items 4–6 and `Limits and bootstrap.json` bullets for `max_revisions`, `max_total_attempts`, ladder-aware default, and dry-run floor).
- **Finding 4 (Non-blocking):** Updated `bootstrap/RELEASE-NOTES.md` "Known limits and live check" with BUG-08 (Codex plain-text usage limit), BUG-09 (HTTP-status `code` echo), and exclusive checkout holds across ladder attempts.
- **Finding 5 (Non-blocking):** Added review-loop `allow_partial` + `ended_unreachable` behavior (BUG-131) to `bootstrap/README.md` and `bootstrap/HOST.md`, and corrected `standing_attempt` → `standing_attempt_id`/`standing_instance_id` (BUG-132) in `.scratch/model-ladders/issues/11-see-the-climb-in-the-graph-and-reports.md`.
- **Finding 6 (Non-blocking):** Added service-level test `story 20: completion refused for output contract consumes one try only after agent ends without an accepted result` in `bootstrap/model-ladder-run.test.ts`.
- **Finding 7 (Non-blocking):** Added missed lines 173 & 181 and corrected line 175 in the stale skills list above, noting Nix store symlinks / home-manager source.
- **Finding 8 (Non-blocking):** Fixed `bootstrap/factory-clearance.test.ts` teardown bug where `expectationFor(manifest, entry)` was overridden with `attempt_id: key` (`a1-producer` vs `a1-producer.1`), causing `parseCommandProcessGroupRecord` to throw silently and skip `stopExecution`; teardown now asserts `stopped === true` and `executionState(handle) === "empty"`.

### Round 2 review fixes applied
- **Finding 1 (Blocking):** Updated `bootstrap/model-ladder-live.test.ts` startup sequence to wait for `tab.stdout.includes('"id":"launch"')` after `.ready.json` appears (matching `bootstrap/runtime-smoke.test.ts`) before sending `startupMsg`, so the worker never drops the startup prompt while still inside `/bootstrap-launch` waiting on `release.json`.
- **Finding 2 (Blocking):** Fixed `bootstrap/README.md` ("How `decision` works", item 6) and `GRAPH-SPEC.md` (Section 5, step 7) so only exhausting the loop's own limit (`max_revisions` or the builder's **Model ladder**) runs `decision.fallback` first; exhausting `max_total_attempts` goes straight to `on_exhausted` without launching `decision.fallback`, naming the run budget.
- **Finding 3 (Non-blocking):** Added `"when no decision.fallback is declared"` to the review-loop `partial` + `ended_unreachable` bullet in `bootstrap/README.md` and the matching sentence in `bootstrap/HOST.md:66`.
- **Finding 4 (Non-blocking):** Dropped untracked `BUG-08` and `BUG-09` references from `bootstrap/RELEASE-NOTES.md` `## Known limits and live check`.
- **Finding 5 (Non-blocking):** Replaced round-1 test results below with round-2 outside-sandbox results and post-r2-fix sandbox checks; left live-check box unticked and `Status: ready-for-review` until the real file is executed with `PI_BOOTSTRAP_LIVE_MODEL_LADDER=1` outside the sandbox.

### Test results (outside the sandbox, real `pi` 1.12.0 on `PATH`, round 3 review — `VERDICT: APPROVE`)

| Check | Result |
|---|---|
| Live ladder check, `PI_BOOTSTRAP_LIVE_MODEL_LADDER=1`, real file | Passed 10 of 10 (about 1.5 s each), and 5 of 5 with 12 busy-loop processes running |
| Deterministic suite | 2997 tests: 2992 passed, 0 failed, 5 skipped (4 baseline skips and the opt-in live check) |
| Typecheck | Passed, no diagnostics |
| Runtime suite | 100 tests: 100 passed, 0 failed, 0 skipped |
