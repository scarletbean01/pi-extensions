# 03: Submitted work runs unattended

**What to build:** `pi-factory submit` puts a brief in a daemon-managed factory's queue, and the daemon launches and settles the **Run** with no interactive session open. This brings in the fake `hc` program that later tickets test against. See the [spec](../spec.md) (user stories 10, 35-37; Testing Decisions; Further Notes) and ADR 0021.

**Blocked by:** 02

**Status:** done

- [x] `submit <factory>` takes the brief from a file or standard input unchanged, accepts an optional reference, and prints reference, input identity, bound version and queue position.
- [x] Submitting the same reference and brief again returns the original receipt.
- [x] A fake `hc` program on `PATH` runs node launchers as background processes and answers the Host backend's calls.
- [x] A submitted input for a Command node factory launches and settles, and `status` shows each step.
- [x] A control request's short-lived context never replaces the watcher's. Watcher alerts and launch notices go to the daemon log.
- [x] One daemon runs factories whose checkouts are in two different directories.
- [x] Node tabs are cleaned up after a run settles, as they are under a Pi session. The cause of the tabs the prototype left open is found and recorded here.

**Prototype tab-leak cause:** The prototype did not leave tabs open because Pi was killed right after settlement. Factory-managed runs intentionally bypassed automatic cleanup under both interactive Pi sessions and the daemon: `evaluateAutomaticCleanup` (`bootstrap/observation.ts`) and `statusWithCleanup` (`bootstrap/repair-cleanup.ts`) return early when `isFactoryManagedRun(...)` is true, direct `bootstrap_cleanup` is refused (`bootstrap/repair-cleanup.ts`), and `settleRun` (`factory/settlement.ts`) previously closed terminals only via `releaseFactoryCheckoutHolds` for no-PID uncertain holds (`never_ready` / `unusable_pgid`). Normal settled runs therefore kept their Host terminals open. Settlement now closes recorded root, fallback, and succession Host terminals post-commit via `closeFactoryRunTerminals` (saving closed pane entries, writing `factory-terminals-closed.json` once every terminal closes, retrying via later `settle_run` calls and the scheduler when a close fails or crashes between commit and close, surfacing live `resource_closure` in `inspect`, keeping `manifest.status: "applied"`, and leaving direct `bootstrap_cleanup` and read-only `statusWithCleanup` blocked/no-op).

**Verification:** Opus medium delta-2 CLEAN at 5744bbb1f945d92f5fcc77fd66ead74828c66301. Orchestrator strict typecheck passed with 0 diagnostics. Deterministic: 3093 pass, 5 skipped, 1 baseline failure at bootstrap/run-tests.test.ts:425; command-node and delegate-flake tests passed in this run. Diff check passed against a40f52a46ca9b06885737458651f28cbdb3da74a. Unverified: real hc/systemd, Node 26 types, and five opt-in live tests.
