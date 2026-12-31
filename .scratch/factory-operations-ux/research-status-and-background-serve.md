# pi-factory: run status, background serve, web viewer

Research only, 2026-12-31. No source, test or doc file was changed.

Labels used below: **[ran]** = reproduced by running it (scratch state, command nodes, a fake `hc`, no model). **[code]** = read from source, not run.

## Direct answers

### 1. Did the run succeed or fail?

The information exists, but it is easy to miss, and two kinds of failure do not show as failures at all.

```sh
pi-factory status                    # one line per factory: "ended (succeeded, settled)" or "ended (failed, settled)"
pi-factory status demo-factory       # header says only "State: ended"; read the OUTCOME column in the Queue table
pi-factory status demo-factory --json | jq -r '.queue.inputs[] | [.reference, .disposition, .run_outcome] | @tsv'
```

In Pi: `/factory queue <factory>` or `/factory receipt <factory> <reference>`.

How to read it:

- Only `OUTCOME = succeeded` is success. `settled` only means "finished", for failed runs too.
- `failed`, `blocked`, `partial`, `cancelled`, `skipped` are finished and not successful.
- `needs_attention` is waiting for you.
- `OUTCOME = -` with disposition `queued` or `launching` means it has not run. It may have failed to launch; look in the daemon log.
- The exit code of `status` does not reflect the outcome. It is 0 for success and failure alike.

### 2. Can I run `serve` in the background and disown it?

Yes, with `disown` or `setsid`. **`nohup pi-factory serve &` does not work**: Node resets the ignored SIGHUP, so the daemon dies when the terminal closes. There is no daemonize flag.

Recommended: the systemd user service. It already appears to be installed here (unit file present, currently `disabled`, lingering is on).

```sh
systemctl --user daemon-reload
systemctl --user enable --now pi-factory.service
pi-factory status                                  # expect "Daemon: running"
journalctl --user -u pi-factory.service -f         # logs
systemctl --user disable --now pi-factory.service  # stop
```

Without systemd, from a directory Pi trusts (fish, zsh and bash):

```sh
setsid -f pi-factory serve --service </dev/null >$HOME/pi-factory.log 2>&1
```

Or `disown`: in fish or bash `pi-factory serve >$HOME/pi-factory.log 2>&1 </dev/null & disown`; in zsh end the line with `&!`.

Check and stop:

```sh
pi-factory status | head -1
kill (jq -r .pid ~/.pi/agent/bootstrap-sessions/factories.sqlite.daemon.lock)     # fish
kill $(jq -r .pid ~/.pi/agent/bootstrap-sessions/factories.sqlite.daemon.lock)    # zsh, bash
```

Do **not** kill the PID that `status` prints. It is the wrapped Pi process, and `serve` restarts it.

## What pi-factory is

A `sh` wrapper (`pi-factory:1-42`) around `factory/cli.ts`. `serve` supervises one `pi --mode rpc` process with `bootstrap.ts` loaded (`factory/daemon.ts:786-802`); that process opens a Unix control socket and runs the factory watcher. Other subcommands are clients. `status` and `monitor` read the store directly (`factory/cli.ts:110-164`, `838-930`). Design: `docs/adr/0021-a-daemon-and-cli-manage-factories.md`, `.scratch/factory-daemon/spec.md`.

## Question 1 findings

### States

| Level | Values | Source |
| --- | --- | --- |
| Input disposition | queued, launching, running, blocked, retryable; final: settled, cleared, discarded (a `settled` input with a pending restart is not final) | `bootstrap/factory-records.ts:3-27` |
| Run outcome | succeeded, partial, skipped, cancelled, blocked, failed (terminal); incomplete, needs_attention (not terminal) | `bootstrap/outcomes.ts:127-141` |
| Attempt | reserved, released, proven_not_released, failed_before_release, settled, cleared | `factory/launch.ts:1199-1222`, `factory/viewer/live.ts` |
| Factory live state | running, ended, blocked, waiting, idle, uncertain, deleted | `factory/viewer/live.ts:200-374` |
| Node | pending, waiting, running, succeeded, partial, failed, blocked, skipped, cancelled, needs_attention, parked | `factory/status.ts:522-534` |

`uncertain` means the records cannot be trusted; it is neither success nor failure. `cleared` means an operator released the holds without settling the run.

### Where a run can be observed

| Surface | Succeeded run | Failed run | Source |
| --- | --- | --- | --- |
| `status` (list) [ran] | `ended (succeeded, settled) ... attention=0` | `ended (failed, settled) ... attention=1` | `factory/status.ts:627-637`, `665-704` |
| `status <factory>` header [ran] | `State: ended` / `Reason: The most recent released run has a durable settlement.` | identical, plus `Attention (1): - Failed run: ref-bad [...]` | `factory/status.ts:775-798` |
| `status <factory>` queue table [ran] | `settled  settled  succeeded` | `settled  settled  failed` | `factory/queue.ts:43-68`, `228-292` |
| `status --json` [ran] | `summary.outcome: "succeeded"`, `live.outcome` | `"failed"` | `factory/status.ts:335-403` |
| `monitor` list [ran] | `ended (succeeded, settled)`; narrow: `ok · ended/succeeded` | same with `failed` | `factory/cli.ts:554-604` |
| `monitor <factory>` [ran] | `State: ended`, `Attention: 0`; **the word "succeeded" is nowhere** | `State: ended`, `Attention: 1`; only the attention item says failed | `factory/cli.ts:651-793` |
| `submit` receipt [ran] | `Disposition: queued`, exit 0. Acceptance only | same | `factory/cli.ts:975-1100` |
| Daemon log / journal [ran] | launch line only; **nothing on completion** | `[warning] Factory <id>: Failed run <run>: run outcome is failed` | `bootstrap.ts:758-813`, `858-866`, `1090-1101` |
| Pi footer status and notifications [code] | launch notice; status line has no outcome | attention warning | `bootstrap.ts:804-812`, `862-864` |
| `/factory list` [ran] | name, version, management; no run state | same | `bootstrap.ts:910-914` |
| `/factory inspect` [code; ran for failed] | large JSON | large JSON | `bootstrap.ts:915-922` |
| `/factory queue` [ran] | OUTCOME `succeeded` | OUTCOME `failed` | `bootstrap.ts:1338-1360` |
| `/factory receipt` [ran for succeeded] | JSON, `runs[].outcome` | same | `bootstrap.ts:1407-1413` |
| `factory_inspect` tool (`list`, `inspect`, `queue`, `receipt`) [code] | JSON of the same data; `queue` has `run_outcome` | same | `bootstrap.ts:537-612` |
| Web viewer [ran: API; code: wording] | `Ended: Finished cleanly` | `Ended: Finished with failures` | `factory/viewer/assets/app.js:415-429`, `safe.js:875-876` |
| Run files `<checkout>/.pi/agent-sessions/<run>/` [ran] | `<node attempt>.result.json` | `.result.json` (holds stderr); launch errors in `.error.json` | |
| CLI exit codes [ran for status] | `status` 0 | `status` 0 | `factory/daemon.ts:22-28`, `factory/cli.ts:155`, `163` |

The CLI uses no colour, so colour-only cues are not a cause.

Read-only run against your real store [ran]: the daemon is down, and `demo-factory` shows `ended (succeeded, settled)`. Its detail view reads `State: ended`, with `succeeded` only in the table.

### Why success and failure are hard to tell apart

1. **The detail views drop the outcome.** The live snapshot carries `outcome` (`factory/viewer/live.ts:331`), but `formatStatusDetail` prints only `detail.state` and `reason` (`factory/status.ts:783-790`), and the monitor detail does the same (`factory/cli.ts:741`). A successful and a failed run produce the same header. [ran]

2. **A launch failure can look like a busy factory.** [ran] A command node failed to launch (`listen EINVAL`, caused by my over-long scratch `TMPDIR`). Status showed:

   ```
   ... managed  blocked  queue=1  attention=0 — A launch attempt currently holds this factory's run slot.
   POS  REF     DISPOSITION  ATTEMPT              OUTCOME
   *1   ref-ok  launching    proven_not_released  -
   ```

   - The attempt's stored error is replaced with `release permission was never committed` (`factory/launch.ts:1216-1219`).
   - The "failed run" attention item selects only `failed_before_release` attempts, not `proven_not_released` (`factory/inspection.ts:2381`), so attention stays 0.
   - The real cause was in the daemon log and the run's `.error.json`, not in any factory view.
   - The input stays there until `pi-factory retry <factory> <input-id> <attempt-id>` (retry worked [ran]).

3. **A preflight failure leaves the previous success on screen.** [ran] With a parent terminal that no longer existed, a new submission never launched. The list still said `ended (succeeded, settled)  queue=1  attention=0`, the detail said the head was `eligible`, and only the log had `automatic advance failed: hc preflight (get caller terminal t999) failed`. The watcher keeps this error in memory and sends it to `notify`/`setStatus` (`bootstrap.ts:829-836`); the latter does nothing in the daemon (`bootstrap.ts:1101`).

4. **"Needs you" looks like damaged evidence.** [ran] A review loop that ran out of revisions showed `running (1/2) [uncertain]` and `UNCERTAIN / DAMAGED EVIDENCE: Node review: Review loop exhausted its revision limit`. `needs_attention` is mapped to the text `Uncertain` (`factory/viewer/attempt-resolution.ts:140`), which status treats as an evidence error (`factory/status.ts:143-157`). The daemon log also calls it a `Failed run`.

5. **No completion message.** A success logs nothing after `launched FIFO input ... as run ...`. [ran]

6. **Finished runs fall out of view.** The factory line describes one run: the active one, else the last settled one (`factory/viewer/live.ts:312-332`), so earlier results are only in the queue table. [code] Node statuses disappear once a run settles (`Run graph: not applicable`, `Nodes: 0`). [ran] Failed-run attention is kept only for the 5 most recently finished inputs (`factory/viewer/assets/safe.js:2098`, `2143`). [code] `cancelled` and `skipped` runs raise no attention item (`bootstrap/factory-settlement.ts:95`). [code]

7. **Wording.** `settled` reads like success but is not. `State: ended`, `Stopped: active`, and `blocked` (which covers both "busy launching" and "stuck") do not help.

Minor: the daemon also logged `Uncertain evidence ... a1-check has surviving local execution processes` for a node that was simply still running. [ran]

## Question 2 findings

| Topic | Behaviour | Source |
| --- | --- | --- |
| Arguments | only `--service` and `--help`; no daemonize flag | `factory/cli.ts:402-424` |
| `--service` | forces `PI_BOOTSTRAP_HOST=hc`, removes `HC_TERMINAL_ID` and `HERDR_*`; absent from the usage text | `factory/cli.ts:416-422`, `51-71` |
| Foreground | stays attached; **prints no "started" line** (only Pi warnings), so it looks hung [ran] | `factory/daemon.ts:699-860` |
| Signals | handles SIGINT and SIGTERM; **not SIGHUP** | `factory/daemon.ts:779-782` |
| Stdin | not read; no TTY needed [ran] | `factory/daemon.ts:786-810` |
| Logs | stderr only, no log file; broken-pipe errors ignored | `factory/daemon.ts:807-809`, `factory/cli.ts:1185-1186` |
| Single instance | lock `factories.sqlite.daemon.lock` (PID, boot, start time) and socket probe; a second `serve` exits 1 [ran]; a stale lock is reclaimed [ran] | `factory/daemon.ts:173-175`, `626-716` |
| Socket | `daemon.sock` beside the store, mode 0600, path at most 107 bytes | `factory/daemon.ts:139-160`, `565-585` |
| Alive check | `status` pings the socket; the printed PID is the child's [ran] | `bootstrap.ts:1189-1205`, `factory/status.ts:658-663` |
| Restarts | child Pi restarted after 250 ms to 5 s [ran]; `serve` itself is restarted only by systemd (`Restart=on-failure`) | `factory/daemon.ts:840-850`, `factory/service.ts:125-134` |
| State location | `FACTORY_STATE_PATH`, else `PI_FACTORY_STATE_DIR`, `PI_BOOTSTRAP_STATE_DIR`, `~/.pi/agent/bootstrap-sessions` | `factory/daemon.ts:123-137` |

### Terminal-close experiments [ran]

Each shell ran in a pseudo-terminal that was then closed. Shells were started without user configuration (`fish --no-config`, `zsh -f`, `bash --norc`).

| Command | Daemon survived |
| --- | --- |
| foreground (fish) | no |
| `&` alone (fish, zsh, bash) | no |
| `nohup ... &` (fish, zsh, bash) | **no** |
| `& disown` (fish, bash), `&!` (zsh) | yes, also with no redirect, including a later log write |
| `setsid -f` (fish) | yes |

Why `nohup` fails: under `nohup`, `sleep` keeps SIGHUP ignored (`SigIgn ...0007`), but Node 22 and 26 both reset it (`SigIgn ...1001000`) and die on `kill -HUP`. When `serve` died this way the wrapped Pi exited too and the lock file was left behind; the next start reclaimed it.

systemd: a transient user unit running `serve --service` started, answered `status`, logged to the journal, and stopped cleanly. `hc server status` works from a user service, and the `hc` core reports `keeps_running_after_logout: true`.

### Herdr, hc and where workers run

- Node terminals are created by the Host backend, `hc` or Herdr, not as direct children of `serve`. With real `hc` or Herdr they should therefore survive a daemon restart. [code; not tested with a real Host]
- Selection order: `PI_BOOTSTRAP_HOST`, then `HC_TERMINAL_ID`, then `HERDR_ENV=1` with `HERDR_PANE_ID`, then a reachable `hc` core (`bootstrap/host.ts:224-261`).
- A foreground `serve` keeps those variables. If you `disown` it and then close the pane or terminal they named, later launches try to use something that is gone (`bootstrap/host-hc.ts:285-291`, `bootstrap/host-herdr.ts:218-228`). This fails as in cause 3 above ([ran] for `hc` with the fake; [code] for Herdr). So use `serve --service` for background runs. If you want Herdr tabs, keep that pane alive and run `serve` in it.
- A manual `serve` does not load `~/.config/pi-factory/daemon.env`; only the systemd unit does (`docs/factory-guide.md:54`, `factory/service.ts:131`).
- The unit sets no working directory, so the daemon's Pi session starts in your home directory (`factory/service.ts:125-134`). Takeover and apply require the session and checkout to be trusted (`bootstrap.ts:171-228`); refusals appear in `status`.

## Web viewer

Read-only, loopback only. Stop it without affecting factories.

```sh
# Inside Pi (simplest; detached, survives the Pi session)
/factory viewer            # start, prints the URL
/factory viewer status
/factory viewer stop

# From a shell, foreground (Ctrl-C to stop). Needs Node 26+.
node /home/deplague/.pi/agent/extensions/factory/viewer/cli.ts

# From a shell, background
setsid -f node /home/deplague/.pi/agent/extensions/factory/viewer/cli.ts </dev/null >$HOME/factory-viewer.log 2>&1
cat $HOME/factory-viewer.log          # the URL
pgrep -af factory/viewer/cli.ts       # find the PID to kill; a Pi-started viewer is listed too
```

- There is no `pi-factory viewer` subcommand (`factory/cli.ts:51-71`, `1151-1183`).
- The port is random unless you set it: prefix with `env FACTORY_VIEWER_PORT=8765`.
- `nohup` does not protect it either; `& disown` and `setsid` do. [ran]
- It handles only SIGINT and SIGTERM (`factory/viewer/cli.ts`). `/factory viewer` starts it detached (`factory/viewer-command.ts:487`).
- A shell-started viewer writes no `factory-viewer.json`, so `/factory viewer status` and `stop` do not see it. [code]
- At the time of writing your viewer runs at `http://127.0.0.1:35861` (PID 325264) and was left running.

## Candidate improvements

Options, not a decision. Sizes: S = hours, M = a day or two. `demo-factory` now exists in your default store, so the earlier "no factories yet" no longer holds; none of these needs a definition change.

### Run status, by value

| # | Option | Size | Files |
| --- | --- | --- | --- |
| 1 | A result line in both detail views, e.g. `Last run: FAILED (ref-bad, run ..., 13:16)` | S | `factory/status.ts`, `factory/cli.ts`, status and monitor tests |
| 2 | Show launch failures: raise attention for `proven_not_released` and keep the real error | S to M | `factory/launch.ts`, `factory/inspection.ts`, tests |
| 3 | Show watcher advance errors (preflight) in `status`, as takeover refusals already are | M | `bootstrap.ts`, `factory/daemon.ts`, `factory/status.ts`, `factory/cli.ts` |
| 4 | Show `needs_attention` as "needs you", not "uncertain" | S | `factory/viewer/attempt-resolution.ts` or `factory/status.ts`; check viewer tests |
| 5 | Log one line with the outcome when a run finishes | S | `bootstrap.ts`, `factory/scheduler.ts` |
| 6 | `pi-factory wait <factory> <reference>` (or `status --input`) with exit codes by outcome | M | `factory/cli.ts`, `factory/status.ts`, `factory/daemon.ts`, docs |

### Background serve and viewer, by value

| # | Option | Size | Files |
| --- | --- | --- | --- |
| 1 | `serve` prints a ready line with its own PID, socket and log hint; `status` shows that PID | S | `factory/daemon.ts`, `bootstrap.ts`, `factory/status.ts` |
| 2 | Handle SIGHUP deliberately: ignore it (so `nohup` works) or shut down cleanly | S | `factory/daemon.ts` |
| 3 | `serve --detach` (log file, PID) plus a `stop-daemon` command | M | `factory/cli.ts`, `factory/daemon.ts`, docs, tests |
| 4 | Document background use: `setsid`/`disown`, the `nohup` trap, `--service`, how to stop | S | `docs/factory-guide.md`, usage text in `factory/cli.ts` |
| 5 | Add `pi-factory viewer [status\|stop]` | S | `factory/cli.ts`, `factory/viewer-command.ts`, new test, docs |

For option 5: `startFactoryViewer`, `stopFactoryViewer` and `getFactoryViewerStatus` (`factory/viewer-command.ts:605`, `687`, `731`) take plain options. The coordinating session reports that start and status run from plain Node outside Pi; I did not run them. Error texts at `factory/viewer-command.ts:627` and `636` name only `/factory viewer stop` and would need the CLI form too.

## Not verified

- Anything with a real `hc` or Herdr node, or a model-backed agent node.
- Starting the installed `pi-factory.service`: home-directory trust, model credentials (`daemon.env` defines no keys), logout and reboot.
- Closing a real terminal emulator or Herdr pane, and whether your shell configuration changes hang-up behaviour.
- `partial`, `blocked`, `cancelled`, `skipped` outcomes and automatic restarts.
- The web viewer's rendered pages and the interactive Pi status line.

## How this was checked

- Scratch harness and state: `/tmp/claude-1000/-home-deplague--pi-agent-extensions/cb85fc91-b596-40d8-a128-19fe01c94e4b/scratchpad/x` (session scratch, not durable).
- On your real setup: `pi-factory status` (read-only), listing of state and service files, `hc server status`. Your viewer, store and disabled service were not changed.
- All daemons, viewers and the transient unit `pf-research-scratch` that I started are stopped.
- Seen in passing, not mine and left alone: fake-`hc` test processes from a `factory-daemon-10` worktree, running since 11:50.
