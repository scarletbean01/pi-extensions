# One-shot factory runs without a Factory daemon

Research only, 2026-12-31, Pi 1.12.0. No source, test, doc, glossary or ADR file was changed. No model-backed agent was launched.

Labels: **[ran]** reproduced in isolated scratch state (command nodes or the stub delegate, a fake `hc`, no model). **[code]** read from source, not run.

## Short answer

**Yes, today, but only by scripting. There is no one-shot command.**

- A shell script can start `pi-factory serve`, submit one input, poll `status`, release the factory and stop the daemon. **[ran]**
- A client of `pi --mode rpc` can do the same with `/factory` commands, if it answers Pi's dialogs. **[ran]**
- `pi -p "/factory ..."` does **not** work, and fails silently: no output, exit 0, nothing changed. **[ran]**

**Recommendation:** add `pi-factory run <factory> --file <brief>`. It starts a private, single-factory manager (a wrapped Pi, like `serve`), runs one input to its final state, releases management and exits with an outcome code. If a daemon already manages the factory, it submits through the daemon and waits.

## Readings of the request

| Reading | Exists? | How |
| --- | --- | --- |
| One Factory input, command line to result, no daemon | Only scripted | Below |
| Factory driven from an interactive Pi session | Yes **[code]** | `/factory resume <factory>`, `/factory submit <factory>`; the session's watcher launches and settles while it stays open (`docs/factory-launch.md:8`, `bootstrap.ts:840-878`) |
| Factory driven from headless `pi -p` or `--mode json` | No **[ran]** | Silent no-op |
| Factory driven from headless `pi --mode rpc` | Yes **[ran]** | Client script |
| Direct run, no factory | Yes **[code]** | The `bootstrap_generate` tool (`bootstrap.ts:2344`) with `wait_ms`, at most 30 minutes per call (`bootstrap/lifecycle.ts:131`, `bootstrap.ts:2418`). Needs a model to call it. No queue, Capacity holds, Restart or factory record (`GLOSSARY.md:101-102`) |

## 1. What works today

### 1.1 `pi -p` does nothing

```sh
pi -p "/factory resume demo"; echo $?     # prints no factory output, exit 0, factory still unmanaged
```

**[ran]** for `list`, `resume`, `submit`, `launch`, `publish`, `inspect nosuch`, and `--mode json`.

Cause **[code]**: print mode binds no UI (Pi `dist/modes/print-mode.js:74`, `dist/core/extensions/runner.js:133`), so `notify` is a no-op and `hasUI` is false. `resume`, `takeover`, `submit` and `publish` require a UI (`bootstrap.ts:1469`, `1542`, `1556`, `1637`), and the `/factory` handler reports their refusal only through `notify` (`bootstrap.ts:2204-2205`).

### 1.2 Temporary daemon from a shell script

This exact script succeeded twice in scratch state, and a rerun with the same reference returned the same receipt without a second run. **[ran]** (succeeded runs only).

```sh
#!/bin/sh
# usage: oneshot.sh <factory-file> <name> <reference>   (brief on stdin)
file=$1 name=$2 ref=$3
pi-factory status | grep -q '^Daemon: down' || { echo 'a daemon is already running' >&2; exit 1; }
pi-factory serve >"${LOG:-/dev/null}" 2>&1 </dev/null & serve=$!
trap 'kill $serve 2>/dev/null; wait $serve 2>/dev/null' EXIT
until pi-factory status | grep -q '^Daemon: running'; do sleep 0.5; done
pi-factory apply "$file" --yes || exit
pi-factory add "$name" --yes || exit
pi-factory submit "$name" --reference "$ref" || exit
while :; do
	line=$(pi-factory status "$name" --json | jq -r --arg r "$ref" '.queue.inputs[] | select(.reference==$r) | "\(.disposition) \(.run_outcome)"')
	case $line in settled*) break ;; esac
	sleep 1
done
echo "RESULT: $line"
pi-factory remove "$name" --yes >/dev/null
case $line in *succeeded) exit 0 ;; *) exit 1 ;; esac
```

Traps found while writing it:

- `pi-factory add` is needed after `apply`: an unchanged `apply` is a no-op and does not take management back, so `submit` is refused. **[ran]**
- A starting daemon takes over **every** daemon member in the store and may launch their queues (`bootstrap.ts:1109-1180`, `3459`); stopping it leaves them recorded as managed by a dead process. **[ran]** for takeover. Use a separate `PI_FACTORY_STATE_DIR` if that matters.
- Without the first guard, against a running daemon the script's `serve` fails, the commands go to the real daemon, and `remove` takes the factory away from it. **[code]**
- The loop never ends for a run that needs a person or cannot launch, and it does not wait for a pending Restart. **[code]**
- `submit` and `apply` have no daemon-less path: both exit 3, "Factory daemon is not running". **[ran]**

### 1.3 RPC client

```sh
pi --no-extensions --no-skills --no-prompt-templates --no-mcp --no-context-files \
   --offline --no-session --mode rpc -e /home/deplague/.pi/agent/extensions/bootstrap.ts
```

These are the flags `serve` uses (`factory/daemon.ts:787-797`). Keep stdin open and send one JSON line per command:

```json
{"type":"prompt","id":"1","message":"/factory resume demo"}
{"type":"prompt","id":"2","message":"/factory submit demo my-ref"}
```

`submit` asks for the brief as `{"type":"extension_ui_request","method":"editor","id":X}`; answer `{"type":"extension_ui_response","id":X,"value":"the brief"}`. Confirmations (`publish`, `takeover`) take `"confirmed":true`. Poll `pi-factory status demo --json`, then close stdin. **[ran]**: publish, resume, submit, launch, settle, `succeeded`.

Limits:

- Failures arrive only as `notify` messages; the command response still reports success (`.scratch/factory-daemon/spec.md:221`).
- Exiting does **not** release management. The next process gets `is already managed by another session` on `resume` and must `/factory takeover`, which is confirmed. **[ran]** (`factory/management.ts:712`)
- `/factory remove` and `add` exist only inside a daemon (`bootstrap.ts:962`, `1008`), so this route cannot release. **[ran]**

### 1.4 When the driver exits early

Tested by `SIGKILL` of the RPC Pi mid-run, with a two-node command graph and a second input queued. **[ran]**

| What | Result |
| --- | --- |
| Node processes | Kept running; the second node still ran |
| Run | Stays `running` / `released`; no settlement, no outcome |
| Capacity holds | Factory and checkout both stay held |
| Management | Recorded as `managed`, by a dead PID |
| Queued input | Not launched |
| `status` header | `State: ended` although both holds are held |
| Recovery | New process, `/factory takeover`: the watcher settled the first run and launched the second |

A clean exit of Pi leaves the same management record. **[ran]**

## 2. What makes a manager necessary

### What drives what

| Work | Driver | Without a manager |
| --- | --- | --- |
| Node-to-node handoffs, review revisions | The nodes themselves (`docs/adr/0001-agents-drive-graph-execution.md`) | Continues **[ran]** for command nodes |
| Attempt deadlines | Each worker (`bootstrap/worker.ts:1173`) | Continues **[code]** |
| Accepting an input | Manager only (`factory/admission.ts:255`) | Impossible to even queue **[ran]** |
| Launching the FIFO head | Watcher, every 3 s (`bootstrap.ts:878`, `factory/scheduler.ts:60`) | Stops **[ran]** |
| Settlement, hold release, terminal cleanup | Watcher (`factory/scheduler.ts:44-55`) | Stops **[ran]** |
| Model escalation and Persona fallback needing a new process | Watcher's `advance_run` (`factory/scheduler.ts:29`, `factory/settlement.ts:1813`, `bootstrap/repair-cleanup.ts:2511`, `bootstrap/worker.ts:3742`) | The run stalls **[code]** |
| Automatic Restart | Watcher | Stops **[code]** |
| Cancel, clear, retry, respond | Manager only | Refused **[code]** |

Authority is a secret held in one process's memory (`factory/authority.ts:67`) with a record in the store. Each factory has at most one live manager (`docs/factory-guide.md:5`), but one store can have several managers for different factories: an RPC Pi managed one factory while a daemon managed another. **[ran]**

### The daemon is not needed for the engine

A 37-line script, outside the repository, imported `BootstrapService`, `factoryOperations` and `createFactoryQueueScheduler`, then published, claimed, submitted, launched, settled and released a factory with **no Pi process and no daemon**, in about 1 s, exiting 0 for a passing command node and 1 for a failing one. **[ran]**

So ADR 0021's reason for deferring a standalone process, that the watcher would have to be pulled out of `bootstrap.ts` (`docs/adr/0021-a-daemon-and-cli-manage-factories.md:22`), is now only partly true. Scheduling is already separate. What still lives in `bootstrap.ts` is the trust check (`bootstrap.ts:171`), confirmations, the decision dialogs (`bootstrap.ts:2069` onward) and alert wording (`bootstrap.ts:758`). The script skipped all of these.

## 3. What a one-shot mode needs

### Manager acquisition and release

- **Unmanaged factory:** claim it. Plain `resume` is wrong as it stands, because it clears a **Stopped factory**'s fence (`factory/management.ts:773`). `add` preserves the fence (`factory/management.ts:601`) but records daemon membership.
- **Dead manager:** `takeover` (`factory/management.ts:287`) or `add` with the dead incarnation confirmed (`factory/management.ts:490`).
- **Live manager:** never take it.
- **Release:** `releaseFactory` (`factory/management.ts:632`, exposed as `release` in `factory/operations.ts:492`) keeps queued work, holds and the stop fence. Call it on every exit path. A `SIGKILL` skips it, so rerunning must handle a dead manager.

### Coexistence

A private manager must **not** call `resumeDaemonMembers`, or it would claim every member factory, and must not take the daemon lock (`factory/daemon.ts:173`, `720`) or socket. A live daemon or Pi session managing the same factory blocks a claim. **[ran]**

### Queue order

The queue is FIFO and a blocked head is never skipped, so a one-shot cannot jump ahead. If other inputs wait or a run holds the slot, it must refuse, or run them first. A pending Restart goes ahead of other inputs (`docs/adr/0019-factory-restarts-a-failed-input-as-a-new-run.md`), so the command must wait for `isInputFinal` (`bootstrap/factory-records.ts:18`), not merely `settled`.

### Restarts, needs_attention, Direction requests

- Restarts happen on their own while the command waits. Report each one. **[code]**
- With a terminal, show a pending Direction request and ask, then send `respond`.
- Without a terminal, print the request ID and the command to run, and exit with a "needs you" code. The node keeps waiting and the holds stay. Answering needs a manager again; a later `serve` took over the member automatically and `pi-factory respond` was accepted. **[ran]**
- An **exhausted review loop** is different: answering records the decision but frees nothing (`bootstrap.ts:2115`). After `respond ... discard` the run still held capacity, `cancel` did not settle it within 10 s, and only `pi-factory clear` released it. **[ran]** A one-shot must treat this as "needs you" and never clear on its own.

### Ctrl-C and crashes

Nodes are started by `hc`, Herdr, or as detached processes (`bootstrap/launch.ts:1106`), so Ctrl-C on the CLI does not stop them. **[code]** Suggested: first Ctrl-C records cancellation (`factory/settlement.ts:1892`) and waits for settlement; second releases management, exits and says what is still running.

After a crash, rerunning with the same `--reference` and brief finds the existing input instead of creating another. **[ran]** for the receipt, on a completed input. The rerun also needs permission to take over the dead manager.

A launch that cannot start stays quiet: the watcher retries and keeps the error in memory, and the input stays `queued`. **[ran]** A one-shot needs that error and a timeout, or it hangs.

### Hosts: what "without daemons" can mean

Only `herdr` and `hc` exist (`bootstrap/host.ts:252`, ADR 0004). **There is no headless Host.**

| Node kind | Needs a Host? |
| --- | --- |
| agent, command, cicd | Yes (`bootstrap/node-runner-command.ts:27`, `bootstrap/launch.ts:693`, `1022`) |
| delegate | No, runs headless (`bootstrap/delegate-config.ts:34`) |

- A delegate-only factory ran to `succeeded` with zero `hc` calls. **[ran]**, stub harness.
- The same graph in an environment without the user systemd bus ended `needs_attention`, "process group termination could not be confirmed", with holds kept. **[ran]** The fallback scan answers `unknown` when any process environment is unreadable (`bootstrap/node-runner-scope.ts:80`), which is my inferred cause. This matters for CI containers.
- With no reachable Host, a command-node input stayed `queued` with "No Host backend is available". **[ran]**
- `hc` has its own long-running core. `hc` 0.1.23 is installed here, unlike what `.scratch/factory-daemon/spec.md` notes.

### Trust, confirmations, exit codes, output, CI

- **Trust:** launch needs a trusted session and checkout (`bootstrap.ts:171-228`). Reusing Pi keeps the real check. On a fresh CI machine, seed `trust.json` if the checkout has protected project resources. **[code]**
- **Confirmations:** like `submit`, running needs no prompt. Publishing from a file keeps `apply`'s prompt and `--yes`. Taking over a dead manager should need its own flag. Keep the refusal inside Bootstrap worker sessions (`factory/cli.ts:173`, `1059`), which also stops a run from recursively starting runs.
- **Exit codes:** `0` to `4` are taken (`factory/daemon.ts:22-28`). Proposal: `0` succeeded, `1` refused or error, `2` usage, `5` finished but not succeeded, `6` needs you, `7` still held, uncertain or timed out.
- **Output:** progress on stderr, one result on stdout, `--json` with input ID, run IDs and outcome.
- **CI:** needs `pi`, Node, a writable agent directory, model credentials for agent and delegate nodes, and an `hc` core unless every node is a delegate. Set `--timeout`; a Direction request otherwise waits for ever.

### Running from a Factory file without the persistent store

**Do not use a throwaway store.** Checkout holds live in one host-wide coordination database, not in the store (`factory/operations.ts:329`, `bootstrap/lifecycle.ts:159`, `docs/factory-launch.md:19`). I gave up on a run mid-way, let its command finish, deleted its store, and used a second store on the same checkout: it was blocked with `Holder factory database is missing`. **[ran]** I found no command that clears this, since clearance acts through the holding factory's own store. **[code]**

A file argument is still useful: apply it to the persistent store (`factory/publication.ts:101`, `factory/draft.ts:28`), then run. Without a daemon there is otherwise no non-interactive way to publish. File-based publication already requires explicit models for agent nodes.

## 4. Design options

Sizes are relative guesses: S is about one existing ticket, M a few, L many.

| Option | Size | Touches | Main risks | Affects |
| --- | --- | --- | --- | --- |
| **A. Private one-shot manager** | M | `factory/cli.ts`; new `factory/one-shot.ts`; `factory/daemon.ts` (reusable child supervision, private socket); `bootstrap.ts` (one-shot mode: no member takeover, claim and release actions); `factory/management.ts` (claim that preserves stop) | Pi startup cost; release missed on hard kill; RPC child handling | ADR 0021 "the daemon is the manager" and "explicitly handed" factories: needs an amendment |
| **B. In-process, no Pi** | L | `factory/cli.ts`; move trust, confirmations, decision prompts and alerts out of `bootstrap.ts` | Trust reimplemented and drifting from Pi's; two sets of front-end rules | ADR 0021 deferred option; breaks "one handler for both front ends" (`.scratch/factory-daemon/spec.md:221`); `.scratch/factory-daemon/spec.md:129` wanted no standalone daemon without Pi |
| **C. `submit --wait`, daemon required** | S | `factory/cli.ts`, `factory/status.ts` | Does not answer "without daemons" | The "no `wait` command" decision |
| **D. `serve --only <factory> --until-idle`** | S to M | `factory/daemon.ts`, `bootstrap.ts` | Caller still scripts submit, polling and exit code; takes the daemon lock, so it cannot run beside the service | Small ADR 0021 note |

### Recommendation: A, with C as its daemon branch

1. Worker-session guard, resolve the factory (or apply the file).
2. If a live daemon manages it: submit through the daemon and wait.
3. If a live Pi session manages it: refuse.
4. Otherwise start the private manager, claim without clearing stop, refuse if stopped, held or queued.
5. Submit with the reference, wait until the input is final, handling requests as above.
6. Release, stop the child, print the result, exit with the code.

Why not B: it is proven feasible and faster, but trust and confirmation rules would exist twice. A reuses Pi's trust, the existing handlers and confirmation digests, and the same watcher. B can replace the child later without changing the command.

Leave out of the first version: ephemeral stores, queue draining, detaching, a headless Host.

### How it fits the seven tickets

| Ticket | Relation |
| --- | --- |
| 01 last run outcome | Build first; reuse its outcome wording for the result |
| 02 needs you | Build first; reuse its detection and printed `respond` command |
| 03 launch failure cause | Needed so a failed launch exits with a cause instead of hanging |
| 04 launches that could not start | Needed for the same reason; its report in `ping` is the channel to read |
| 05 one log line per ended run | The child's log can be streamed as progress |
| 06 background serve | Shares signal handling and child supervision; do it first to avoid conflicts. Its "daemon is down, start it" advice should not suggest a daemon while a one-shot manages the factory |
| 07 viewer | Independent; it can watch a one-shot run |

Suggested order: 01 to 06, then this.

Earlier decisions (`.scratch/factory-operations-ux/spec.md`):

- **No `wait` command, no outcome exit codes** (`spec.md:103`): `run` is both, so this needs reversing for `run` only. `status` can stay unchanged (`spec.md:86`).
- **systemd service as the one background way** (`spec.md:87`, ADR 0021 line 10): unaffected, because `run` is foreground only. Add no `--detach`.

## Where docs and code differ, and other findings

- `docs/factory-launch.md:7` says launch is blocked in non-UI modes. True, but it is silent and exits 0 (1.1). This may deserve a `BUGS.md` entry.
- ADR 0021's standalone rationale is partly outdated (section 2).
- `is already managed by another session; orphaned or active managers are not replaced` (`factory/management.ts:712`) does not mention `takeover`, which is the way out for a dead manager.
- `status` shows `State: ended` for a run whose holds are still held after its manager died (1.4).

## Open decisions for you

1. Does "without daemons" mean without the **Factory daemon** (an `hc` core is fine), or with nothing long-running at all? The second works today only for delegate-only factories.
2. Reverse "no `wait`, no outcome exit codes" for `run`?
3. Daemon already manages the factory: go through it (suggested) or refuse?
4. Other inputs queued: refuse (suggested) or run them first?
5. Needs you with no terminal: leave held and exit (suggested), or cancel?
6. Dead previous manager: explicit flag (suggested) or automatic takeover?
7. Ctrl-C: cancel the run (suggested) or detach and leave it running?
8. Accept a Factory file that publishes into the persistent store (suggested)?
9. Name: `run` collides with the glossary's **Run**, and one `run` can produce several Runs through Restart. ADR 0021 amendment or new ADR?

## Not verified

- Any model-backed node: agent nodes, their coms handoffs, Direction requests raised by agents, real delegate harnesses.
- Real `hc` or Herdr. All Host behaviour used `bootstrap/test-support/fake-hc-bin.mjs`.
- That ladder, Persona fallback and Restart stall without a manager (read from code only).
- A Direct run through `pi -p`.
- Ctrl-C and SIGHUP behaviour of a driver.
- Refusal of an untrusted checkout, and any real CI container.
- Option A itself is not built; the no-Pi script covered command nodes only, without a trust check.
- The failing-run exit path of the shell script (the failing case ran only in the no-Pi script).

## How this was checked

Scratch harness: `/tmp/claude-1000/-home-deplague--pi-agent-extensions/cb85fc91-b596-40d8-a128-19fe01c94e4b/scratchpad/o` (`rpc.py`, `oneshot.sh`, `inproc.ts`; session scratch, not durable), with its own agent, state and coordination directories. All daemons and Pi processes I started have exited. Your web viewer and the older fake-`hc` test processes from a `factory-daemon-10` worktree were left alone.
