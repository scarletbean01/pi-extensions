# Say why a run is stuck, what to type, and what happened to an input

Status: ready-for-agent. Prepared 2027-01-01 from a grill-with-docs session and the research note in `.scratch/factory-command-ease/`. Builds on the spec there (short forms for inputs and the interactive chooser), which comes first. Vocabulary follows `GLOSSARY.md` (**Software factory**, **Factory input**, **Submission reference**, **Queue number**, **Factory daemon**, **Run**, **Node**, **Capacity hold**, **Operator clearance**, **Direction request**).

## Problem Statement

A node failed because its model server was down. `status` said its evidence was "missing, damaged or contradictory", printed that twice, and offered no command. The real error was only in the daemon's log and the run's files. The run kept holding the factory and checkout, and the operator had to ask for help to learn what to type. To find out what had happened to an input, a terminal user is sent into Pi or the web viewer, and the queue view hides finished inputs, so there is nothing on screen to name them by.

## Solution

`status` and `monitor` show the recorded error, once, beside the node that hit it. For a run that cannot finish on its own they print the one command to type next, or say what is being waited for. A new read-only command, `pi-factory receipt`, shows what happened to an input. Leaving the input out opens the chooser with every input the factory has had, so nothing has to be looked up first.

## User Stories

### The real error

[Ticket 01: Show the real error](issues/01-show-the-real-error.md) — done on `main` in `2b26694`.

1. As an operator, I want a failed node to show its recorded error, so that I know what to fix.
2. As an operator, I want that error to survive a cancel, so that cancelling does not turn it into "damaged evidence".
3. As an operator, I want a recorded error that is not yet confirmed to be marked as such, so that I do not take it for a settled result.
4. As an operator, I want evidence that really is damaged to keep saying so, with what was wrong, so that a fault is not hidden behind a friendlier message.
5. As an operator, I want error text shown without terminal control characters and cut to a sensible length, so that output from a model provider cannot rewrite my screen.
6. As an operator, I want each cause to appear once, so that a short status stays short.
7. As an operator, I want problems that belong to no node to still appear, so that removing repeats loses nothing.

### The next command

[Ticket 02: One next command for a stuck run](issues/02-one-next-command-for-a-stuck-run.md) — done on `feat/factory-command-ids`.

8. As an operator, I want a stuck run to appear under "Action needed", so that I see it needs me.
9. As an operator, I want one command printed for it, so that I do not have to choose between several.
10. As an operator, I want the least destructive command that can still work, so that `clear` is not my first move.
11. As an operator, I want a requested cancel shown with its time, so that I know it was received but has not settled the run.
12. As an operator, I want `clear` printed only when the hold is eligible, so that I do not run a command that will be refused.
13. As an operator, I want to be told why I have to wait when no command would work, so that I stop trying.
14. As an operator, I want a reminder to check that nothing is still running beside a `clear` suggestion, so that I do not clear live work.
15. As an operator, I want a healthy running run to suggest nothing, so that I am not nudged to cancel good work.
16. As an operator with the daemon down, I want to be told that the next step cannot be judged and how to start the daemon, so that I am not given a guess.
17. As a terminal user, I want hints to name `pi-factory` commands, so that I do not have to open Pi.

### Receipt

18. As an operator, I want `pi-factory receipt` to show an input's brief, state and outcome, so that I know what became of it.
19. As an operator, I want each run of the input listed with its node results and errors, so that I can see where it failed.
20. As an operator, I want to name the input by queue number, reference, input ID or a unique start, so that the same rules apply as for `discard`.
21. As an operator, I want a chooser when I leave the input out, so that I never look anything up first.
22. As an operator, I want that chooser to list every input, including finished and discarded ones, newest first, so that the ones hidden from the queue view are easy to reach.
23. As an operator, I want each choice to show its queue number, outcome and brief, so that I can recognise it.
24. As an operator, I want to filter the chooser by typing a word of the brief or an outcome, so that a long history stays manageable.
25. As an operator, I want the chooser to ask for the factory too when I leave it out and more than one has inputs, so that a bare command works.
26. As an operator, I want the queue view's count of finished inputs to name the command that lists them, so that I know where they went.
27. As an operator, I want the "Attention" list's hint for a failed run to name `receipt`, so that I can follow it directly.
28. As an operator, I want `receipt` to work with the daemon down, so that I can look into a failure that stopped it.
29. As a script author, I want `--json` output and a usage error when no input is given without a terminal, so that a script never waits.
30. As an operator in Pi, I want `/factory receipt` to accept the same short forms, so that the word means the same in both tools.

## Implementation Decisions

- **Fix the cancel-record defect.** For a run with a review loop, a node's cancel record carries no attempt ID, but the status reader requires one and reports the evidence as damaged. The reader must accept what the writer writes, and stay strict about run, node, persona and instance.
- **Keep the error.** The reader already holds the recorded error text and drops it; it is shown, sanitised, bounded and marked unconfirmed. A caught read failure keeps its detail instead of a generic sentence.
- **One place per cause.** A cause shown beside a node is left out of the evidence block.
- **The daemon reports held runs:** for each, why it has not settled, any cancel request, and whether clearance is allowed. The status reader cannot work these out, and must not guess.
- **Order of suggestion:** answer a pending Direction request; retry a launch that never started; cancel a stuck run that has not been cancelled; clear an eligible hold; otherwise say what is awaited. A cancel already requested is stated first.
- **`clear` is printed bare,** never with a reason, evidence or acknowledgement filled in.
- **`receipt` is read-only** and reads stored records as `status` does. It prints readable text by default. The name matches `/factory receipt`; `inspect` is not used because in Pi it describes a factory.
- **The chooser** is the one from the first spec. `receipt` asks no confirmation.
- **`status --json` only gains fields.**
- **Symbols** stay as today: no emoji and no `--ascii` flag.

## Testing Decisions

- A good test makes a real run fail or stick, runs the command, and checks what is printed, the exit code and that nothing changed.
- **One seam: the `pi-factory` command against a real daemon,** with and without a terminal. It covers `status`, `monitor` and `receipt`, including a cancelled run with a review loop, an eligible and an ineligible hold, and the daemon down. Prior art: the daemon status, monitor and clearance tests.

## Out of Scope

- The prototype's new header, its `Next:` footer, emoji, and its boxed and minimal layouts.
- A per-node view (`--node`).
- Settling a stuck run automatically.
- A node retrying or waiting when its model server is down.

## Further Notes

- Choices made while writing this and not discussed in the session: the order of suggestion, marking a recorded error as unconfirmed, `receipt` working with the daemon down, and `/factory receipt` accepting short forms.
- A running daemon has to be restarted to report held runs.
