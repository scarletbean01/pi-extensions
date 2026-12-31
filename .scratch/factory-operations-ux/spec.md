# Show how factory runs ended, make background running and the viewer clear, and run one input without a daemon

Status: ready-for-agent. Tickets 01–15 are in `issues/`. **One-shot runs** (`pi-factory run`, from `../factory-one-shot-runs/research-one-shot-runs.md`) and **Discarding from a list** were added on 2026-12-31, after tickets 01–07. Prepared 2026-12-31 from a research pass (`research-status-and-background-serve.md` in this folder) and a grill-with-docs session. Vocabulary follows `GLOSSARY.md` (**Software factory**, **Factory input**, **Run**, **Run outcome**, **Launch attempt**, **Restart**, **Settlement**, **Operator clearance**, **Direction request**, **Attention item**, **Factory daemon**, **Factory Web Viewer**, **Host backend**). One term was added, **Run outcome**. ADR 0021 was amended for one-shot runs; no new ADR.

## Problem Statement

An operator running factories with `pi-factory` cannot tell whether a **Run** succeeded or failed. The single-factory views say only that the run ended. The list view says `ended (failed, settled)`, where `settled` reads like success but only means nothing from the run can still act. Some failures do not show as failures at all: a launch that fails looks like a busy factory, a launch blocked before it starts leaves the previous success on screen, and a run waiting for a person looks like damaged evidence.

The operator also cannot tell how to keep the **Factory daemon** running in the background. `pi-factory serve` prints nothing when it starts, closing its terminal kills it and leaves a stale lock, and the supported systemd user service is installed without being started or mentioned.

The **Factory Web Viewer** cannot be started from `pi-factory` at all.

There is no command that runs one **Factory input** and reports the result without a **Factory daemon**. It takes a script around `serve`, or a client of `pi --mode rpc`, and `pi -p "/factory ..."` does nothing and exits 0.

Removing work from a queue is awkward: `/factory discard` needs an input ID that the operator has to look up, `pi-factory` has no `discard` at all, and the running input has to be stopped with a different command.

## Solution

`pi-factory status` and `pi-factory monitor` lead with how the last run ended, in the **Run outcome** words. Runs that need a person, launches that failed and launches that could not start each say so, with the reason and, where there is one, the command to run next. The daemon log gets a line when a run ends.

`pi-factory serve` says that it has started and how to run it as a service, shuts down cleanly when its terminal closes, and `status` tells the operator how to start a daemon that is not running.

`pi-factory viewer` starts, checks and stops the web viewer.

`pi-factory run <factory> --file <brief>` runs one input to its final state and exits with a code for the outcome. It starts a private manager for that one factory (a wrapped Pi, as `serve` does) and releases the factory afterwards. If a daemon already manages the factory, it submits through the daemon and waits. "Without a daemon" here means without `pi-factory serve`; the **Host backend**, including an `hc` core, is still needed.

`/factory discard` and `pi-factory discard` show a list of the work that can be removed, including the running input, so the operator picks one instead of typing an ID.

## User Stories

### Knowing how a run ended

1. As an operator, I want `status <factory>` to show the last run's outcome at the top, so that I do not have to find it in the queue table.
2. As an operator, I want that line to name the factory input and when the run ended, so that I know which piece of work it means.
3. As an operator, I want `monitor <factory>` to show the same line, so that both views answer the question the same way.
4. As an operator, I want the list views of `status` and `monitor` to say how each factory's last run ended, so that I can scan all factories at once.
5. As an operator, I want the list views to use the outcome word and drop `settled`, so that I do not mistake settlement for success.
6. As an operator, I want the narrow terminal layout of `monitor` to show the outcome too, so that a small window hides nothing important.
7. As an operator, I want to see the previous run's outcome while a new input is running, so that starting new work does not hide the last result.
8. As an operator, I want the last run line to say that a **Restart** is pending, so that I know a failed run is not the final word on its input.
9. As an operator, I want a run released by **Operator clearance** to be shown as cleared rather than given an outcome, so that clearance is never read as success.
10. As an operator, I want a factory with no finished run to say so, so that absence is not confused with success.
11. As an operator, I want partial, skipped, cancelled and blocked runs shown with their own words, so that only a run where every node succeeded reads as succeeded.
12. As a script author, I want `status --json` to carry the same information as the text views, so that I do not scrape text.

### Runs that need a person

13. As an operator, I want a run waiting for me to read `needs you`, so that I do not mistake it for damaged evidence.
14. As an operator, I want to see which node is waiting and what it asks, so that I can decide without opening session files.
15. As an operator, I want the `pi-factory respond` command for a pending **Direction request** (including a used-up revision loop) printed with it, so that I can answer from the same terminal.
16. As an operator, I want a run that needs a person but has no pending request to say why and where to look, so that I am never told to run a command that will not work.
17. As an operator, I want damaged or contradictory evidence still reported as uncertain, so that the new wording does not hide real damage.

### Launches that fail or never start

18. As an operator, I want a failed **Launch attempt** to appear as an **Attention item**, so that a failure never looks like a busy factory.
19. As an operator, I want the real cause of the failed launch shown, so that I can fix it without reading daemon logs.
20. As an operator, I want the retry command shown with it when a manual retry is what comes next, so that I know how to unblock the queue.
21. As an operator, I want it to say when an automatic **Restart** will relaunch instead, so that I do not retry work the factory is already handling.
22. As an operator, I want a launch that could not start at all, for example because the **Host backend** preflight failed, shown in `status` with its cause, so that the previous success is not the only thing on screen.
23. As an operator, I want that message to disappear once a later attempt gets through, so that old errors do not linger.

### The daemon log

24. As an operator, I want one log line naming the factory, run and outcome when a run ends, so that the journal tells me what happened.
25. As an operator, I want a run that needs me logged as needing me rather than as failed, so that the log matches `status`.
26. As an operator, I want that line written once per run, so that the log does not repeat itself on every watcher pass.

### Running in the background

27. As an operator, I want `serve` to say it has started, with its own process ID, so that it does not look hung.
28. As an operator, I want the startup message and the `serve` help to show the service commands, so that I find the supported way to run it in the background.
29. As an operator, I want closing the terminal of a foreground `serve` to shut it down cleanly, so that no stale lock or orphaned Pi process is left.
30. As an operator, I want `status` to print how to start the daemon when it is not running, so that I know the next step.
31. As an operator, I want that to be the install command when the service is not installed and the enable command when it is, so that the advice works as written.

### The web viewer

32. As an operator, I want `pi-factory viewer` to start the viewer in the background and print its URL, so that I do not need Pi or a script path.
33. As an operator, I want a second start to reuse the running viewer, so that I do not collect stray processes.
34. As an operator, I want `pi-factory viewer status` and `pi-factory viewer stop`, so that I can manage it from the same place.
35. As an operator, I want the CLI and `/factory viewer` to see the same viewer, so that I can start it from one and stop it from the other.
36. As an operator, I want error messages about the viewer to name the CLI command as well as the Pi command, so that the advice applies where I am.

### One-shot runs

37. As an operator, I want `pi-factory run <factory> --file <brief>` to run one input and return when it is final, so that I need no daemon or script.
38. As a script author, I want the exit code to tell succeeded, not succeeded, needs you and still held apart, so that I can act on it without reading text.
39. As a script author, I want progress on stderr and one result on stdout, with `--json` giving the input ID, run IDs and outcome.
40. As an operator, I want `run` to wait through automatic **Restarts** and report each one, so that the result is the final word on my input.
41. As an operator, I want `run` to use the daemon when it already manages the factory, so that one factory never has two managers.
42. As an operator, I want `run` to refuse, with the reason, when a Pi session manages the factory, when it is stopped or held, or when other inputs are queued, so that it does not take over or reorder work.
43. As an operator, I want the factory released and the private manager stopped when `run` exits, so that nothing is left behind.
44. As an operator, I want a launch that cannot start to end `run` with its cause, so that it never hangs.
45. As a CI author, I want `--timeout`, so that a waiting run cannot block the job for ever.
46. As an operator, I want to rerun with the same `--reference` after a crash and reach the same input, so that the work is not done twice.
47. As an operator without a terminal attached, I want a run that needs me left held, with the command to answer it printed, so that the work is not thrown away.
48. As an operator, I want taking over a dead manager to need an explicit flag, so that it never happens by accident.
49. As an operator, I want Ctrl-C to cancel the run and a second Ctrl-C to exit at once, so that I can stop work I started.
50. As an operator, I want to give `run` a **Factory file**, so that I can publish and run without a daemon.


### Discarding from a list

51. As an operator, I want `/factory discard` with no input ID to show a list to pick from, as `/bootsteer` does, so that I never look up an ID.
52. As an operator, I want each entry to show the reference, the start of the brief and its state, so that I know which piece of work I am removing.
53. As an operator, I want the running input in the same list, so that I can stop work in progress the same way.
54. As an operator, I want to pick the factory from a list too when I do not name one, so that I need to type nothing but the command.
55. As an operator of daemon-managed factories, I want `pi-factory discard` to do the same in a terminal, so that I do not have to take the factory back into Pi.
56. As an operator, I want to discard an input whose launch failed before anything was released, so that it does not block the queue when I do not want to retry it.

## Implementation Decisions

- **One wording.** Status and monitor use the **Run outcome** words. `settled` remains in the queue table and in JSON, where it means disposition and settlement.
- **Last run** is the most recently finished run of the factory. It is shown apart from the factory's current state, so a running input and the previous outcome are both visible. It reads stored records only, so it works with the daemon down.
- **Needs you** is separated from uncertain in status and monitor. The shared label used elsewhere and the web viewer's wording do not change.
- **Launch failures.** An attempt proven not released keeps the real cause as well as its non-release proof, and raises attention like other failed launches. The exact proof that lets a restart or retry proceed must not be weakened. Stored error text stays bounded and scrubbed as other operator text is.
- **Launches that never start.** The running daemon reports each watched factory's last advance error to `status` and `monitor`, the way takeover refusals are reported today. Nothing new is persisted, so it is not shown with the daemon down.
- **Daemon log.** One line per ended run, written by the daemon's watcher.
- **Daemon process ID.** `status` prints the process ID of `serve`, not of the Pi process it supervises, so that killing it stops the daemon.
- **Exit codes** of `status` do not change.
- **Background.** The systemd user service, using `hc`, is the one supported way. `serve` stays a foreground command; on hang-up it takes the same clean shutdown path as on interrupt and termination.
- **Viewer.** `pi-factory viewer [status|stop]` reuses the launcher behind `/factory viewer`, with the same runtime record, random port unless the existing environment variable sets one, and no browser opened. `serve` does not start it.
- **No storage version change is expected.** If keeping the launch cause turns out to need one, follow the existing versioned, upgrade-on-explicit-write rules.
- Usage text and the operating guide are updated with each behaviour.

### One-shot runs

- **Built after tickets 01–06.** It reuses the outcome words (01), needs-you detection and the `respond` command (02), launch failure causes (03, 04), the ended-run log line as progress (05) and the signal handling and child supervision (06).
- **Private manager.** It manages only the named factory. It does not take over daemon member factories, and does not take the daemon lock or socket. It reuses Pi's trust check, the existing handlers and the same watcher.
- **Acquiring and releasing.** Claiming does not clear a **Stopped factory**'s fence. A live manager is never replaced. Release runs on every exit path; a hard kill skips it, so a rerun has to handle a dead manager.
- **Final, not settled.** `run` waits until the input is final, because a pending **Restart** goes ahead of other inputs.
- **Needs you.** With a terminal, `run` shows a pending **Direction request**, asks, and sends the response. An exhausted review loop stays "needs you" even after a response, and `run` never performs **Operator clearance**.
- **Exit codes**, for `run` only: `0` succeeded, `1` refused or error, `2` usage, `5` finished but not succeeded, `6` needs you, `7` still held, uncertain or timed out.
- **No new confirmation** to run an input, as with `submit`. `run` is refused inside Bootstrap worker sessions, so a run cannot start runs.
- **Persistent store only.** A throwaway store deleted mid-run can leave the checkout blocked.
- While a one-shot manages a factory, the daemon-down advice does not suggest starting a daemon for it.
- **Without a daemon** means without `pi-factory serve`; an `hc` core may be running.
- **Waiting and exit codes** reverse the earlier "no `wait`, no outcome exit codes" decision for `run` only.
- **Needs you with no terminal:** `run` leaves the run held, prints the command to answer it and exits `6`.
- **Dead manager:** `run` takes it over only with an explicit flag.
- **Ctrl-C:** the first cancels the run and waits for settlement; the second releases management, exits and says what is still running.
- **Factory file:** `run` also accepts one, published into the persistent store with `apply`'s prompt and `--yes`.
- **Name:** the command is `run`, although one `run` can produce several **Runs** through Restart. The glossary term does not change.

### Discarding from a list

- **Pickers as in `/bootsteer`:** skip the factory list when only one factory has something to remove, cancel on Esc, and complete IDs while typing. Passing an input ID keeps working.
- **One list, two actions.** A queued input or a pending **Restart** is discarded, as today. The running input is cancelled, as `cancel` does today, and the confirmation says so. It is not called a **Discarded input**.
- **Cancel is not instant.** Capacity stays held until the run settles. If it cannot settle, the operator is told that **Operator clearance** is needed; discard never clears on its own.
- The existing confirmations and commit-time checks stay.
- **Failed launches.** An input whose launch failed can be discarded when the launch is proven not released, with no **Restart** pending. Its holds are released and the queue moves on. Without that proof it is still refused.
- **One entry at a time.**

## Testing Decisions

- A good test runs `pi-factory` as a user would and checks only what the user can observe: output, exit status, signals, files left behind, and what later commands report.
- **One seam: the `pi-factory` process**, as in the daemon spec: a real daemon with scratch agent, state and checkout directories, the fake `hc` program on `PATH`, and **Command nodes**, so no model is called. Launch and advance failures are provoked through the fake `hc`. The daemon-down advice is tested with a scratch systemd configuration directory, with and without the unit file.
- **`run`** is tested at the same seam, including its exit codes, release after an interrupt, rerun after a hard kill, and refusal to disturb a live manager.
- **Discard** is tested at the same seam for `pi-factory`, and with the existing `/factory` command tests for the Pi pickers.
- **Prior art:** the existing daemon status, monitor, submit, control and service tests, and the factory viewer command tests.
- The existing `/factory` command tests stay and cover the Pi side.
- Real `hc`, real systemd and a real terminal window are checked by hand.

## Out of Scope

- `serve --detach`, or making `nohup` keep the daemon alive.
- A separate `wait` command, outcome-based exit codes for commands other than `run`, and notification hooks.
- Discarding several entries at once.
- For `run`: more than one input (for many, start `serve` and submit them to the queue), temporary stores, draining the queue, detaching, a headless Host and an in-process manager without Pi.
- Changing the web viewer's wording or views.
- Showing Herdr node terminals for daemons run as a service.
- Recording advance errors so that they show with the daemon down.
- Having `install` start or enable the service.

## Further Notes

- The research reproduced the hidden failures with command nodes and a fake `hc`. Its report cites the code paths, and line numbers in it may drift.
- Tickets are in `issues/`. Several change the same status rendering, so building them one at a time avoids merge conflicts.
- The one-shot research used command nodes, a stub delegate and a fake `hc`. Model-backed nodes, a real `hc` or Herdr and Ctrl-C behaviour are not verified, and `run` itself has not been prototyped.
