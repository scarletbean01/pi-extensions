# 06: Command-node cleanup (P2/P3)

**What to build:** The non-blocking command-node items, kept together so they stay small and independent.

1. Pure-command plans do not require `coms.ts` on disk and do not hash the dispatcher's session model into the plan fingerprint (`lifecycle.ts` ~1301, ~1378, ~1387); `bootstrap_recover retry_delivery` to a command destination does not require the dispatcher's Coms extension (`recovery.ts` ~715-716). Fingerprints of plans that contain an agent node stay identical to the base.
2. The Node 26+ floor (`bootstrap-utils.ts` ~366, ~474-512) produces a diagnostic that names `BOOTSTRAP_NODE` and the detected versions before any tab is created (the floor itself stays; only the message and when it is checked change if it is not already so).
3. `bootstrap_generate`'s description and `/boot` help (`bootstrap.ts` ~1448, ~1795) state `kind: "command"` up front (no persona, `command`/`args`/`working_directory`), without growing the dispatcher tool schema by more than 300 characters (the schema size is a tracked figure, see `bootstrap-graph-efficiency`).
4. Explicit `bootstrap_report` entries keep `command_evidence` (`schemas.ts` ~3-22, `lifecycle.ts` ~4615-4623); peer data labels command nodes as commands, not `persona <id>` (`contracts.ts` ~913, add `kind` to `UpstreamIndexEntry` compatibly).
5. Mixing legacy `name` agents with `kind: "command"` in chain/team is rejected as documented (`lifecycle.ts` ~415-481).
6. One live `hc` test runs a single command node end to end (`live-hc.test.ts`), skipped when `hc` is unavailable like its neighbours.

Spec: `../spec.md`. Findings: `../findings/cmd-findings.md` P2-1, P2-2, P3-1. Re-verify every cited line against the code before editing.

**Blocked by:** 03

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** done — merged to feature/graph-command-and-widget-fixes

- [x] A pure-command `dry_run` and launch succeed with no `coms.ts` and with a changed session model; an agent plan's fingerprint is unchanged (test against a stored fingerprint).
- [x] Node-floor failure message names `BOOTSTRAP_NODE` and the versions found, before tab creation (test).
- [x] Dispatcher tool schema size grew by at most 300 characters (measured, recorded in the verification note) and `/boot` help mentions command nodes.
- [x] Explicit `bootstrap_report` input preserves `command_evidence`; peer data shows `command <id>` for command nodes; older upstream index entries still parse.
- [x] Legacy `name` plus `kind: "command"` in chain/team fails planning with a clear message.
- [x] The live `hc` command-node test passes where `hc` is present and skips cleanly otherwise.
- [x] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.
- [x] Follow-ups from ticket 03 review: bounded waits in the part-3 restart tests; tests for the `retry_delivery` and `executePaneWake` command-destination guards and the own-disposition check each on its own; decide the two remaining restart parity differences (undelivered-result exit vs stay up; ownership release on restart); remove unused imports and the near-duplicate record-outcome helper; split the two bundled subtests.

## Verification note (merged, ticket head 3dbf398, merge 3cbe8b7)

- Builder: pi `builder` template (gpt-6.2-sol, medium), because the agy quota was exhausted; the user chose this. Reviews unchanged (Opus medium).
- Change: pure-command direct runs no longer need `coms.ts` or hash the session model into the fingerprint (agent-plan fingerprints byte-identical to base; stored-fingerprint test; a legacy with-model fingerprint is still accepted for inline `request_id` replay of pure-command plans); `retry_delivery` to a command destination needs no dispatcher Coms; the Node floor diagnostic (already raised before any Host call) is covered by a regression test; `bootstrap_generate` description and `/boot` help state `kind: "command"` (tool schema 24,582 to 24,680 characters, +98 of the allowed +300); explicit `bootstrap_report` keeps `command_evidence`, peer data labels `command <id>`, `UpstreamIndexEntry.kind` added compatibly; legacy `name` agents mixed with command nodes in chain/team are rejected; a live `hc` smoke test for a single command node (skips cleanly without `hc` or `PI_BOOTSTRAP_LIVE_HC=1`, passes outside the hc caller cgroup); ticket 03 follow-ups (bounded waits, each guard tested on its own, unused imports and the duplicate helper removed, bundled subtests split).
- **Restart parity decision (orchestrator):** a command loop member restarted with an undelivered result **exits** (as on base and on its first run) instead of staying live; an agent worker stays parked and refreshes delivery. Reason: command nodes have no session to wake, and the exit keeps the failure visible as `needs_attention` instead of a heartbeating runner that never accepts revisions (round 1 reproduced that hang). Ownership on restart with a saved non-`needs_attention` disposition is left unchanged, as in the worker.
- Review: two Opus medium rounds. Round 1 FAIL (one blocker: the stay-live restart left the run `incomplete` with a heartbeating runner). Round 2 PASS, no blocking or non-blocking findings; 14 mutation checks each caught by its own test.
- Tests: focused 13 files 681/681 (twice); `node bootstrap/run-tests.ts runtime` 60/60. Baselines: `lanes.test.ts:1832`, 3 `hc-live-isolation`.
- Open for ticket 07 (docs/release notes): factory publication and retained definitions still require `coms.ts` for pure-command plans (README says "direct run"); a pure-command run staged but not launched before this change may need a fresh dry-run (historic with-model hashes cannot be recovered without the original model); the dispatcher's needs_attention reason says "parked agent build exited" for a command node (pre-existing wording); `scheduleIdlePoll` is a documented test-only option on `CommandDriverOptions`.
- Ticket 07 documents the dispatcher wording in the release notes rather than changing the shared diagnostic, which can describe multiple dead loop members and is pinned by agent-loop tests.

> Correction (ticket 07): the `lanes.test.ts:1832` failure mentioned above was not a pre-existing baseline; it is a stale fixture exposed by ticket 00 and fixed in ticket 07 (see its final verification note).
