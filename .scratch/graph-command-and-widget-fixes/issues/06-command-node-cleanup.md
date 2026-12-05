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

**Status:** not started

- [ ] A pure-command `dry_run` and launch succeed with no `coms.ts` and with a changed session model; an agent plan's fingerprint is unchanged (test against a stored fingerprint).
- [ ] Node-floor failure message names `BOOTSTRAP_NODE` and the versions found, before tab creation (test).
- [ ] Dispatcher tool schema size grew by at most 300 characters (measured, recorded in the verification note) and `/boot` help mentions command nodes.
- [ ] Explicit `bootstrap_report` input preserves `command_evidence`; peer data shows `command <id>` for command nodes; older upstream index entries still parse.
- [ ] Legacy `name` plus `kind: "command"` in chain/team fails planning with a clear message.
- [ ] The live `hc` command-node test passes where `hc` is present and skips cleanly otherwise.
- [ ] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.
- [ ] Follow-ups from ticket 03 review: bounded waits in the part-3 restart tests; tests for the `retry_delivery` and `executePaneWake` command-destination guards and the own-disposition check each on its own; decide the two remaining restart parity differences (undelivered-result exit vs stay up; ownership release on restart); remove unused imports and the near-duplicate record-outcome helper; split the two bundled subtests.

## Builder verification note

- The tracked eight-tool serialization in `bootstrap/tools.test.ts` measures 24,582 characters on base `272c0d4` and 24,680 after the changes (+98 of the allowed +300). The dispatcher parameter-schema digest did not change.
- The stored mixed agent/command fingerprint on base and head is `0ef064fd0496c5decb25a838a4507e50e5b164d5a4b974da73f78f697b2913bd`. Existing agent-only fingerprint fixtures still pass.
- Focused tests: 696 passed, 2 opt-in live tests skipped; runtime: 60 passed. The full deterministic batch had 1,800 passes and only the four known baseline failures (`hc-live-isolation` ×3 in the hc caller cgroup, `lanes.test.ts:1832`). The new live command smoke test passed from a separate user service (outside the hc caller cgroup) and skipped cleanly when `hc` was removed from `PATH`.
- Each of the four guard tests failed when only its corresponding guard was disabled, with the other production guards intact.
