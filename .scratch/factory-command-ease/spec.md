# Pick inputs without copying IDs, and read the queue at a glance

Status: done on feat/factory-command-ids (tickets 01–07 implemented and checked off). Prepared 2027-01-01 from a research note (beside this file), a grill-with-docs session and the queue section of the "CLI Status Output Explorer" prototype (v3, layout A, "Refined & Scannable"). Vocabulary follows `GLOSSARY.md` (**Software factory**, **Factory input**, **Submission reference**, **Queue number**, **Factory daemon**, **Launch attempt**, **Restart**, **Capacity hold**, **Operator clearance**, **Direction request**, **Stopped factory**). One term was added, **Queue number**. ADR 0021 still holds and no new ADR is needed.

## Problem Statement

An operator working with `pi-factory` has to find long identifiers and copy them by hand. `status` shows an input as a **Queue number** and a shortened **Submission reference**, but `discard` and `retry` accept only the full input ID, which the queue table does not show. The chooser that `discard` already has is a numbered list, and other commands have none. The `discard` confirmation also shows a different number from the one in `status` under a similar name. `clear` demands three flags before it says whether the hold can be cleared at all.

The queue in `status` and `monitor` is hard to read. The verbose table repeats the factory header, is wider than most terminals, cuts the brief to a few words full of Markdown marks, shows the start of run IDs (which is the same for every run), lists discarded inputs among open ones and ends in two long `Head:` and `Capacity:` lines of internal IDs. The default view lists waiting inputs with no brief at all.

## Solution

The operator can name a **Factory input** by what is on screen: its queue number, its reference, or a unique start of either ID. When a factory or ID is left out in a terminal, an interactive chooser opens: arrow keys move, typing filters, Enter picks and Esc leaves. Every screen uses the same queue number. `clear` checks first and then asks for what it needs. `status` and `monitor` show the open inputs in one short table, with a readable brief and a single line saying who holds the factory and checkout. Scripts keep behaving as they do today and must stay exact.

## User Stories

### Name an input

1. As an operator, I want to discard an input by its queue number, so that I can type what `status` shows me.
2. As an operator, I want to name an input by its full submission reference, so that I can copy it from the queue table.
3. As an operator, I want to name an input by a unique start of its reference, so that the shortened reference in `status` is enough.
4. As an operator, I want to name an input by its full input ID or a unique start of it, so that an ID from a receipt or a log works.
5. As an operator, I want a queue number typed as plain digits, so that my shell does not read it as a comment.
6. As an operator, I want a short form that matches several inputs to list them and change nothing, so that I never act on the wrong one.
7. As an operator, I want a short form that matches nothing to say so and show which forms are accepted, so that I can correct it.
8. As an operator, I want `retry` to accept the same forms for the input, so that I learn one rule.
9. As an operator, I want `retry` in a terminal to fill in the failed launch attempt when I leave it out, so that I do not copy an attempt ID.
10. As an operator, I want the confirmation to show the input and attempt that were matched, so that I can check them before agreeing.

### Scripts

11. As a script author, I want the full input ID and full submission reference to work with `--yes`, so that automation stays exact.
12. As a script author, I want short starts and queue numbers refused with `--yes`, so that an unattended command never acts on a guess.
13. As a script author, I want `retry` with `--yes` to still require the attempt ID, so that a script cannot retry after an attempt it never saw.
14. As a script author, I want commands without a terminal and without a required argument to fail with usage text as today, so that nothing waits for input.
15. As a script author, I want JSON output and exit codes unchanged, so that existing scripts keep working.

### The chooser

16. As an operator, I want to move through choices with the arrow keys, so that I do not type list numbers.
17. As an operator, I want typing to filter the choices, so that I can find an input by a word of its brief.
18. As an operator, I want each input choice to show its queue number, reference, brief and state, so that I can tell them apart.
19. As an operator, I want Esc or Ctrl-C to leave with nothing changed, so that opening the chooser is safe.
20. As an operator, I want my terminal restored however the chooser ends, so that my shell is not left broken.
21. As an operator, I want a long list to scroll within the window, so that I can reach every choice.
22. As an operator, I want briefs and names shown without terminal control characters, so that submitted text cannot rewrite my screen.
23. As an operator, I want a clear message when nothing can be acted on, so that I know why no chooser opened.

### Which commands open it

24. As an operator, I want `discard` without a factory or input to open the chooser, so that I pick work instead of looking up IDs.
25. As an operator, I want `retry` without a factory or input to offer only failed launches that can be retried, so that I do not pick a dead end.
26. As an operator, I want `respond` without a factory or request to offer the pending Direction requests, so that I can answer without copying a request ID.
27. As an operator, I want `respond` without a choice to offer the request's choices and then ask for guidance, so that I can answer it in one command.
28. As an operator answering an exhausted review loop with a retry, I want to be asked for the replacement brief file, so that the answer is complete.
29. As an operator, I want `cancel` without a factory to offer only factories with a running input, so that the list is short and relevant.
30. As an operator, I want `stop` to offer only managed factories that are not stopped, and `resume` only stopped ones, so that every choice does something.
31. As an operator, I want `add` to offer only factories the daemon does not manage, and `remove` only ones it does, so that I cannot pick a no-op.
32. As an operator, I want the factory step skipped when only one factory qualifies, so that I do not choose from a list of one.
33. As an operator, I want the output to name the factory that was picked for me, so that I know what I am confirming.
34. As an operator, I want a bare `resume` to show the chooser even with one candidate, so that queued work never restarts without a deliberate act.
35. As an operator, I want picking from the chooser to be followed by the usual confirmation, so that it does not make destructive commands easier to fire.
36. As an operator, I want a choice whose state changed while I was reading to be refused or re-confirmed, so that a pick is never turned into a different action.

### Confirmations and clearance

37. As an operator, I want every screen to use the queue number from `status`, so that I see, type and confirm one number.
38. As an operator, I want the `discard` confirmation to show the start of the brief, so that I recognise what I am removing.
39. As an operator, I want `clear` to check eligibility before asking anything, so that I do not write evidence for a hold it will refuse.
40. As an operator, I want a refused `clear` to say why each held factory is not eligible, so that I know what to do first.
41. As an operator, I want `clear` in a terminal to ask for the reason and for what I checked, so that I do not compose flags.
42. As an operator, I want `clear` to make me type the factory name to accept that past effects are unknown, so that clearance stays a deliberate act.
43. As an operator, I want `clear` to keep my flag values and ask only for what is missing, so that both styles work.
44. As a script author, I want `clear` without a terminal to require every flag including the acknowledgement, so that `--yes` alone never clears.

### Pi and upkeep

45. As an operator in Pi, I want `/factory discard` and `/factory retry` to accept the same forms, so that the rules do not differ between tools.
46. As an operator, I want help text and the operating guide to describe the new forms and the chooser, so that I can discover them.
47. As an operator whose daemon still runs the previous version, I want the command to tell me to restart it, so that I do not get a confusing failure.

### The queue in `status` and `monitor`

48. As an operator, I want a queue heading that counts the active and queued inputs against the limit, so that I see the load at once.
49. As an operator, I want each open input on one line with its queue number, shortened reference, state, run, accepted time and brief, so that I can scan the queue.
50. As an operator, I want the running input in the same table as the waiting ones, so that I see the whole queue in order.
51. As an operator, I want the shortened reference to be one that commands accept, so that I can type what I read.
52. As an operator, I want the run shown by the end of its ID, so that two runs look different.
53. As an operator, I want the brief without Markdown marks and using the remaining width, so that I can tell inputs apart.
54. As an operator, I want one line saying which run holds the factory and checkout, or that both are open, so that I know why something waits without reading internal IDs.
55. As an operator, I want that line to say when the factory is stopped or another factory has the checkout, so that a waiting input is always explained.
56. As an operator, I want finished and discarded inputs left out of the table, with their number noted, so that old work does not bury open work.
57. As an operator, I want an empty queue to say so in one line, so that I do not read an empty table.
58. As an operator, I want a pending restart or failed launch still marked in the state column, so that a shorter table hides nothing I must act on.
59. As an operator with a narrow terminal or pane, I want the table to drop the least useful columns first, so that lines do not wrap.
60. As an operator using `monitor`, I want the queue heading and holder line kept when height is short, so that the summary survives.
61. As an operator without colour, I want every state written in words, so that nothing depends on colour.
62. As an operator, I want the chooser and the `discard` confirmation to show the same cleaned brief, so that I recognise an input everywhere.
63. As a script author, I want `status --json` unchanged, so that full references, IDs and timestamps stay available.
64. As an operator whose first run is still going, I want `Last run` to say that none has finished yet, so that it does not read as if nothing had run.

## Implementation Decisions

- **One place matches short forms.** The factory operations shared by the daemon CLI and `/factory` turn what was typed into one exact input. Everything below that point, including storage, keeps taking exact IDs.
- **Match order.** An exact input ID or exact reference wins. Otherwise digits only, fewer than eight, are a queue number. Otherwise the text is a start of an input ID or reference. More than one match is refused with the candidates listed.
- **Exact mode.** The command says whether a person will see the matched target. With `--yes` only exact IDs and references match, and `retry` requires the attempt ID.
- **Resolve once.** The input matched for the confirmation is the one acted on; the existing re-confirmation when facts change still applies.
- **Retry attempt.** When left out on screen, the input's latest retryable launch attempt is used and named in the confirmation.
- **The daemon builds the choice lists,** as it does for `discard` now. Only it can judge clearance eligibility, so the CLI does not work it out itself. Each list holds only what the command can act on.
- **The chooser is built into `pi-factory`** with no new dependency and no reliance on `fzf`. It runs only when both standard input and standard error are terminals, draws on standard error, and replaces the numbered list.
- **One factory candidate** skips the factory step and names the factory. `resume` is the exception, because it asks no confirmation.
- **Arguments given explicitly behave as before.** A wrong ID is an error and does not open the chooser.
- **Queue number on screen.** Confirmations and receipts show the permanent queue number, labelled as such. The place among waiting inputs is no longer shown under that name. Field names in JSON stay as they are.
- **Guided `clear`.** Eligibility is checked before any prompt or flag is used. In a terminal the missing reason, evidence and acknowledgement are asked for, the acknowledgement by typing the factory name, with no default text. Without a terminal the current rule is unchanged.
- **Version skew** reuses the existing "restart the daemon" message.
- **Queue section shape,** adapted from the prototype:

  ```
  Queue (1 active · 1/32 queued)
    #  REFERENCE     STATE    RUN        TIME   BRIEF
    1  sub-66e3b05f  running  …a9935372  19:09  15: run accepts a factory file What to build: …
    2  sub-1d2fcdd7  queued              19:19  15: run accepts a factory file What to build: …
    Slots: factory + checkout held by …a9935372 (att-fce2484d)
  ```

- **Default and `--verbose` use the same table.** The default view keeps its current limit of three waiting inputs and a "more waiting" line; `--verbose` lists every open input. The repeated factory header and the `Head:` and `Capacity:` lines leave `status`.
- **Brief cleaning** removes heading marks, emphasis and backticks and joins lines. Terminal control characters are still removed. It changes only what is shown.
- **Shared table.** The queue table is rendered in one place, so `/factory queue` in Pi gets the same columns and cleaning. It keeps its factory heading, and its `--all` still lists finished inputs.
- **Narrow width** drops the time column, then the run column, then shortens the brief.
- **Existing conventions** for symbols and colour stay.

## Testing Decisions

- A good test drives a command the way a person or script does and checks what is shown, the exit code and what changed in the factory. It does not look at how matching or drawing is done.
- **Seam 1, the `pi-factory` command against a real daemon,** both in a pseudo-terminal and without one. It covers the chooser, each command's list, short forms, exact mode, confirmations and guided `clear`. Prior art: the daemon discard tests, which already start a daemon and drive the command in a pseudo-terminal.
- **Seam 2, the `/factory` command handler,** for the same short forms and the queue table in Pi. Prior art: the existing factory handler tests.
- The queue in `status` and `monitor` is tested at Seam 1, including a narrow width. Prior art: the daemon status and monitor tests.
- The existing tests of the numbered `discard` list are rewritten for the chooser; the behaviour they protect (cancel said to be cancel, a pick never turned into another action) stays covered.

## Out of Scope

- A stuck run's real error, the next command, repeated errors and the `receipt` command: see the spec in `.scratch/stuck-run-reporting/`, which follows this one.
- The prototype's new header and `Next:` footer, emoji with an `--ascii` fallback, and its boxed and minimal layouts. These were considered and declined.
- `submit` and `run`: no chooser, and no change to how their arguments are read.
- Short forms for request, choice and attempt IDs.
- A chooser inside Pi, shell completion, a default factory, and readable replacements for JSON results.

## Further Notes

- Two rules were settled while writing this and were not discussed in the session: an exact reference beats a queue number that reads the same, and digits-only text of eight or more characters is treated as the start of an ID.
- The receipt's label changes from "Queue position" to "Queue number", which affects anything parsing that text. JSON output does not change.
- Choices made while adapting the prototype, not discussed in the session: layout A; the column headed `#` instead of `POS`; hiding finished inputs; the three-waiting limit in the default view; which columns a narrow terminal drops; and the brief cleaning rule, which keeps slightly more text than the prototype's hand-written examples.- A running daemon has to be restarted to pick up the change. What a restart does to a run that is holding capacity has not been checked.
