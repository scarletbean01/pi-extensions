# Run software factories from a daemon and a CLI

Status: ready-for-agent. Prepared 2026-12-29 from a grill-with-docs session, a prototype and a seam check. Vocabulary follows `GLOSSARY.md` (**Software factory**, **Factory definition version**, **Factory input**, **Factory file**, **Factory daemon**, **Factory blueprint**, **Run**, **Run graph**, **Node**, **Direction request**, **Capacity hold**, **Stopped factory**, **Host backend**). Two terms were added, **Factory file** and **Factory daemon**, and ADR 0021 records the decision.

## Problem Statement

An operator can only maintain a **Software factory** by typing `/factory` commands into an interactive Pi session and answering its dialogs. Work moves through the queue only while that session stays open. Scripts and CI cannot publish a factory or submit work to it. A factory is built up one command at a time, so its definition cannot be kept in the repository, reviewed or reapplied.

## Solution

The operator gets one executable, `pi-factory`. `pi-factory serve` runs a **Factory daemon** that manages factories with no interactive session open. The other subcommands talk to it from any terminal or script. A **Factory file** declares what a factory should be, and `pi-factory apply` makes the factory match it. `pi-factory status` and `pi-factory monitor` show the queue, the **Run graph**, node statuses and what is waiting for a person. The existing `/factory` commands keep working for factories the daemon has not been given.

## User Stories

### Install and run

1. As an operator, I want `pi-factory install` to put the command on my `PATH`, so that I can run it from any directory.
2. As an operator, I want install to write the daemon's systemd user unit, so that I do not write one by hand.
3. As an operator, I want install to say which prerequisites are missing (`pi`, `hc`), so that a failure does not surface later as a launch error.
4. As an operator, I want install to tell me about lingering and about keys that only exist in my shell environment, so that the daemon does not silently stop or lack credentials.
5. As an operator, I want the unit to read an optional environment file, so that I can give the daemon keys that are not stored by Pi.
6. As an operator, I want `pi-factory uninstall` to remove the link and the unit without touching factory records, so that removing the tool is safe.
7. As an operator, I want `pi-factory serve` to run in the foreground too, so that I can start it from a Herdr pane or debug it.
8. As an operator, I want a second daemon on the same state directory to refuse to start, so that two daemons never compete.
9. As an operator, I want the daemon to resume its factories after a restart, a crash or a reboot, so that the queue keeps moving without me.
10. As an operator, I want daemon alerts and launch notices in the service log, so that I can see afterwards what happened.

### Hand factories over

11. As an operator, I want `pi-factory add <factory>` to give a factory to the daemon, so that only the factories I choose run unattended.
12. As an operator, I want the daemon to remember added factories, so that I add each one once.
13. As an operator, I want `add` to refuse while a live Pi session manages the factory, so that the daemon never takes it from me without my knowing.
14. As an operator, I want `add` to leave a **Stopped factory** stopped, so that handing it over does not start work I had halted.
15. As an operator, I want `pi-factory remove <factory>` to hand a factory back, so that I can manage it from Pi again while the daemon keeps running.
16. As an operator, I want `remove` to leave queued work, running work and holds as they are, so that handing back is safe at any time.
17. As an operator, I want `remove` to delete nothing, so that it cannot be mistaken for deletion.

### Factory files

18. As a factory author, I want to declare a factory in a file in my repository, so that I can review and version it.
19. As a factory author, I want the file to use the same graph, **Persona** and limit fields as a publish draft and a **Factory blueprint**, so that I learn one format.
20. As a factory author, I want to start a Factory file from a blueprint, so that I do not write a graph from nothing.
21. As a factory author, I want a relative checkout path resolved against the file's own directory, so that the file works on any computer.
22. As a factory author, I want `apply` to publish `v1` when the factory does not exist, so that one command creates it.
23. As a factory author, I want `apply` to add a newly created factory to the daemon, so that it can take work at once.
24. As a factory author, I want `apply` to publish the next version when the resolved definition differs, so that changes take effect.
25. As a factory author, I want `apply` to do nothing when nothing differs, so that I can run it repeatedly from CI.
26. As a factory author, I want `apply` to say which of the three happened and the version, so that I know the result.
27. As a factory author, I want a changed **Persona** file or model alias to count as a difference, so that the published version matches what would run.
28. As a factory author, I want `apply` to refuse when the current version was not published by `apply`, so that my manual tuning is not silently undone.
29. As a factory author, I want that refusal to show the difference, so that I can decide what to keep.
30. As a factory author, I want `--force` to publish anyway, so that the file can win when I say so.
31. As a factory author, I want `apply` never to submit work or delete a factory, so that repeating it is safe.
32. As a factory author, I want an invalid file rejected with a message naming the problem and nothing published, so that I can fix it.
33. As a factory author, I want a file whose agent nodes do not resolve to an explicit model to be refused, so that a version never depends on whatever model the daemon happens to have.
34. As a factory author, I want already accepted **Factory inputs** to keep the version they were accepted under, so that applying does not change queued work.

### Operate

35. As a script, I want to submit a brief from a file or standard input, so that multi-line text survives unchanged.
36. As a script, I want to pass my own submission reference, so that retrying a submit does not create a second input.
37. As an operator, I want `submit` to print the reference, input identity, bound version and queue position, so that I can follow it.
38. As an operator, I want `stop` and `resume` to behave as the `/factory` commands do, so that I learn one set of rules.
39. As an operator, I want `cancel` to cancel a factory **Run** from any terminal, so that I can halt runaway work.
40. As an operator, I want `retry` to retry a launch proven never to have released, so that a blocked queue head can move.
41. As an operator, I want to see each pending **Direction request** with its question, evidence and choices, so that I can decide without Pi.
42. As an operator, I want `respond` to record a choice, or a decline where allowed, with optional guidance, so that the waiting run continues.
43. As an operator, I want `respond` to accept a new brief when the chosen option needs one, so that exhaustion requests can be answered from the CLI.
44. As an operator, I want `clear` to take a reason and evidence, so that the operator clearance record is as complete as today's.
45. As an operator, I want `clear` to need its own acknowledgement that past effects are unknown, so that a general `--yes` cannot clear a **Capacity hold** by itself.

### Confirmations and safety

46. As an operator, I want commands that change something to ask before acting in a terminal, so that I see the consequences first.
47. As a script author, I want those commands to require `--yes` when there is no terminal, so that a missing flag fails instead of hanging.
48. As an operator, I want the confirmation text to carry the same facts as Pi's dialog, so that I decide on the same information.
49. As an operator, I want every command to exit non-zero with the reason when it fails, so that scripts can rely on it.
50. As an operator, I want a command that changes something to fail clearly when the daemon is down, so that I do not believe it happened.
51. As an operator, I want an unclear outcome (lost connection after sending) reported as unclear, so that I check before repeating.
52. As an operator, I want the daemon's control socket readable only by my user, so that other users cannot drive my factories.
53. As an operator, I want the CLI to refuse changing commands from inside a Bootstrap worker session, so that an agent does not casually act on its own factory.
54. As an operator, I want an untrusted project refused with instructions, so that running unattended does not widen trust.

### Monitor

55. As an operator, I want `status` to summarise every factory in one line each, so that I can see at a glance what needs me.
56. As an operator, I want `status <factory>` to show its version, management, queue, Run graph, node statuses and pending items, so that I have the whole picture.
57. As a script, I want `status --json`, so that I can act on the state.
58. As an operator, I want `monitor` to refresh every 3 seconds with `--interval` to change it, so that I can watch progress.
59. As an operator, I want `monitor` to be view-only, so that I can leave it open safely.
60. As an operator, I want both commands to work with the daemon down and to say it is down, so that I can inspect after a failure.
61. As an operator, I want damaged or uncertain records shown as such, so that missing evidence never looks like success.

## Implementation Decisions

- **One executable.** `pi-factory` lives in this repository as a small wrapper that prefers the Node that Pi installed. `serve` is its daemon subcommand. It is not a `pi` subcommand, because extensions cannot add one.
- **The daemon wraps Pi.** `serve` keeps one `pi --mode rpc` process running with the bootstrap extension, and restarts it if it exits. The existing queue watcher does the scheduling. It needs no model turns to settle and launch.
- **Control lives inside the bootstrap extension.** In daemon mode only, the extension opens a local socket that the CLI talks to. It must be inside this extension because the manager authority is held there; a second extension cannot reach it.
- **One handler for both front ends.** A control request runs the same code as the matching `/factory` command, with the dialog answers supplied in the request. It returns a structured result: success or failure, the data, and the messages from that request only. The rules of the two front ends cannot then drift apart. Prototype finding: over RPC a failed command still reports success and errors arrive only as notifications with no request id, so scraping RPC output is not enough.
- **The watcher keeps its own context.** Today the watcher adopts the latest command's context. A control request's short-lived context must not replace it; watcher alerts go to the daemon log.
- **Releasing management is new.** Today another process can take over only once the managing process is dead, so `remove` needs an operation that durably gives up management while the daemon stays alive. Only the live manager may do it, and afterwards a Pi session can `resume` normally.
- **Adding preserves stop.** Today `resume` clears a stop. `add` must establish management without doing so.
- **After a restart the daemon takes over** each added factory, relying on the existing proof that the previous manager process is gone.
- **Apply.** The daemon resolves the Factory file the way publication does and compares it with the current version's definition. It records which versions `apply` published, which is how it knows whether refusing without `--force` is right. A factory managed by a live Pi session cannot be applied to.
- **Factory file format.** The factory name plus the publish draft, including the checkout path. A relative path resolves against the file's directory.
- **Host backend.** The service launches nodes through `hc`. A daemon started by hand inside a Herdr pane may use Herdr.
- **First command set.** `install`, `uninstall`, `serve`, `apply`, `add`, `remove`, `submit`, `status`, `monitor`, `respond`, `clear`, `stop`, `resume`, `cancel`, `retry`. The aim is to cover every `/factory` command later.
- **Reading without the daemon.** `status` and `monitor` read stored records directly, as the web viewer does, and reuse its snapshot logic, the existing Run graph renderer and the queue table. They never migrate or repair storage.
- **Storage.** Added-factory membership, release of management and apply provenance are persisted. Follow the existing versioned, upgrade-on-explicit-write rules, so that older stores stay readable.
- **Records stay as they are.** Operator actions from the CLI produce the same durable records as the same actions in Pi.

## Testing Decisions

- A good test runs `pi-factory` as a user would and checks only what the user can observe: output, exit status, and what later commands report.
- **One primary seam: the `pi-factory` process.** Each test starts a real daemon (real `pi --mode rpc`) with scratch agent, state and checkout directories, and a fake `hc` program on `PATH` that runs node launchers as background processes. Factories use **Command nodes**, so no model is called.
- **New test asset:** that fake `hc` program. The existing fake simulates `hc` only inside the test process.
- **Fallback seam:** the existing in-process `/factory` command harness, only for cases that are awkward or slow end to end, such as refusal from worker sessions.
- **Prior art:** the runtime dispatcher activation tests (real Pi in RPC mode), the factory launch tests (in-process command harness), the fake `hc` executor and the factory viewer fixtures. The prototype (branch `prototype/factory-daemon`, verdict in its README) drove publish, resume, submit, launch and takeover end to end.
- Cover at least: apply creating, changing, unchanged and refusing; add refusing a live manager; remove followed by resume from Pi; daemon killed and restarted with work queued; a failed command exiting non-zero; a confirmation missing without a terminal; status with the daemon down.
- Real `hc` and systemd are checked by hand.

## Out of Scope

- Running one factory or one **Run** across several computers.
- `discard`, `restore`, `delete`, `update`, `publish`, `intake`, `export`, `outcome`, metrics and receipts from the CLI. Hand the factory back to Pi for these.
- Constraint proposals for daemon-managed factories; producing them needs model turns.
- Notification hooks, `factory export` back to a Factory file, and npm or distro packages.
- Factory files that declare more than one factory, or runtime state such as queued inputs.
- A standalone daemon that does not use Pi.
- Making the CLI a security boundary.

## Further Notes

- **Accepted risk:** any agent with `bash` can run the CLI, including to submit work to its own factory or answer its own Direction requests. Refusing worker sessions is a guard only, and needs a marker the CLI can see from a worker's shell.
- **Check early:** that one daemon can serve factories in different checkouts, since some command paths may use the Pi session's working directory.
- **Check early:** node tabs of the prototype's runs were still open when it ended. Pi had been killed right after each run settled; the cause was not investigated. Confirm that automatic cleanup works under the daemon.
- `hc` is not installed on the author's computer. It is needed for the systemd service.
- Three details were settled while writing this spec and were not part of the session: `add` preserving a stop, the separate acknowledgement for `clear`, and requiring explicit models in a Factory file.
