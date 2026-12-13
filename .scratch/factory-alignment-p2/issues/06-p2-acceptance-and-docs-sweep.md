# 06: P2 acceptance and documentation sweep

**What to build:** Confirm the whole P2 behavior against the [P2 spec](../../factory-alignment/spec-p2.md) on one realistic fixture factory, and finish the documentation so no claim contradicts what shipped. An operator reading the docs can learn the new command, the meaning of each unavailable reason, and how outcomes and usage appear in the report.

**Blocked by:** 01, 02, 03, 04, 05.

**Status:** done

- [x] One end-to-end check on a fixture factory exercises the spec's acceptance behavior: store-only and run-evidence metrics with a removed-session run and an uncertain run, a v9 completion reading usage-unavailable, `/factory outcome` for a settled input and its rejection for an unsettled one, and the viewer endpoint with a `405` for non-`GET`.
- [x] The persisted change is confirmed to be exactly one `WorkerCompletion` version bump and one SQLite version bump, and no new dispatcher tool, `factory_inspect` action or dispatcher schema bytes exist; the tools-budget test passes.
- [x] `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` describe the new command, outcome semantics, usage ledger and each unavailable reason; `docs/factory-web-viewer.md` describes the endpoint and card. Stale claims are found and removed (search for references to the old store and completion versions).
- [x] `GLOSSARY.md` terms (**Outcome record**, and any metric vocabulary introduced) match how the code and docs use them; ADRs 0001–0009 are respected and unchanged.
- [x] The orchestrator skill guides in `~/.agents/skills/orchestrator` (outside the repo, not in git) are updated for the new command and outcome workflow, and the change is noted in the ticket's completion notes.
- [x] The full deterministic suite and strict production typecheck pass; the first deterministic run hit the documented pane-wake B2 flake and the full deterministic suite then passed pinned to CPUs 0–5. An additional `all --strict` run also passed deterministic + typecheck but remains red on the supplied pre-existing runtime Pi prompt test (see report).
- [x] Tickets 01–05 are marked done with their verified acceptance criteria ticked.

## Completion notes

- **Fixture:** `bootstrap/factory-p2-acceptance.test.ts:36-260` builds one realistic factory, installs three v9 pre-ledger completions plus a queued input, removes one settled session, corrupts one settled attempt's settlement evidence, drives the real `/factory outcome` and `/factory metrics` handlers, and exercises the viewer `GET` / non-GET endpoints. Assertions cover store-only/run-evidence denominators, `not_released`, `not_settled`, `session_dir_removed`, `uncertain`, `usage_unavailable/pre_ledger_version`, settled/unsettled outcome behavior, and projection parity.
- **Version/schema evidence:** `bootstrap/usage.ts:7` sets completion usage version 10; `bootstrap/session-store.ts:42` exposes it as `TOKEN_LEDGER_VERSION`; `bootstrap/factory-records.ts:17` sets SQLite v14; `factory/storage.ts:1120` contains the single v13→v14 migration. Diff/grep of P2 ticket 01–05 commit ranges found no later version assignments/migrations. `bootstrap/tools.test.ts:118-123` asserts exactly 24,591 characters / 24,597 UTF-8 bytes and eight tools. `bootstrap.ts:452,525` retains the existing `factory_inspect` action allowlist; no tool/action registration diff in P2.
- **Docs/glossary/ADRs:** Updated the four required docs, `GLOSSARY.md`, the roadmap/map, and corrected ticket 01's dormant-table claim. `git diff 2b11756..ddaca8f -- docs/adr` is empty. Spot-checks confirm graph execution remains agent-driven (ADR 0001), deletion retains data (0002), offers remain the handoff authority (0003), Host selection remains backend-neutral (0004), prompts remain immutable (0005), isolation defaults (0006), command decisions (0007), no ambient skills (0008), and steering remains file-backed/read-only to telemetry (0009; `factory/telemetry.ts:787`). Detailed stale-claim table is in `/home/deplague/.cache/review-loop-work/p2/t06-report.md`.
- **Orchestrator guides outside git:** `~/.agents/skills/orchestrator/SKILL.md` gained the human-only outcome workflow and metrics endpoint; `README.md`'s factory summary now includes settlement, outcomes and metrics; `factory/GUIDE.md` gained the outcome gate/superseding/coverage/token-ledger/viewer workflow and `/factory metrics` + `/factory outcome` command-reference rows (and read-only/worker-fence entries).
- **Tickets 01–05:** all show `**Status:** done`; the unchecked-checkbox search returned no matches.
- **Verification:** see the report for exact commands/output. Focused factory glob: 718/718; strict typecheck: zero diagnostics; docs test: 16/16; tools test: 65/65 with the 24,591-character diagnostic; exact acceptance test: 1/1; pinned deterministic suite: 2,119/2,119, zero skips. The additional `taskset -c 0-5 env PI_BOOTSTRAP_TYPECHECK_PI_ROOT=... node bootstrap/run-tests.ts all --strict` passed deterministic (2,119/2,119) and typecheck, then reported 63/64 runtime tests because `runtime-provider-request.test.ts:68` expects pre-1.10.0 Pi prompt text; this is the supplied known baseline environment issue and was not changed.

## Follow-ups (recorded, not fixed)

- Ticket 01: batching-rule JSDoc duplication; usage resets on mid-attempt session replacement.
- Ticket 02: `/factory inspect` uses its own non-passive `status()` call.
- Ticket 03: NF1 `human_intervention_rate` is not gated on terminal attempts; NF2 corrupt/symlinked manifest can be labelled `corrupt_steering_evidence` for intervention; NF3 non-terminal removed-run reason can disagree (`not_settled` vs `session_dir_removed`); NF4 defensive code is not covered by killing tests.
- Ticket 04: D-N1 coordination-DB snapshot is a no-op in the fixture; D-N2 mid-loop partial-total discard is untested; D-N3 `runs_without_evidence` wording for in-flight runs; `factory_inspect` exposes outcome notes/`recorded_by` to the LLM (deferred decision).
- Ticket 05: P1 note cap is guarded only for caps below approximately 60 chars; N3 viewer/`readPassiveStatus` parity decision remains deferred; no browser/Playwright visual check has been done.
- Pre-existing environment: `runtime-provider-request.test.ts:68` fails against system Pi 1.10.0 because it adds a `<model>` prompt block; reproduced on the pre-P1 base and not chased.
