# Making `pi-factory` commands easier to use

Research only, 2027-01-01, at `a58d836` plus the uncommitted `factory/help.ts`. No code changed.

**Labels.** **[ran]** = seen by running it here (`help` and `status` against the live `pi-dev`, plus a script using the same read-only reader as `status`). **[code]** = read in the source, not executed. **[inferred]** = my conclusion. Paths are relative to the repository root.

## Short answer

Yes. The biggest problems are not the number of commands or the help pages, which are good. They are that **when something is stuck, the CLI does not say why or what to type**, and that **the identifiers a command wants are not the ones the screen shows**. In order:

1. Show the real error. A real bug hides it after `cancel` (R1).
2. Accept the reference shown on screen in `discard` and `retry` (R2).
3. Stop `submit` from treating a brief typed as an argument as a reference (R3).
4. Make `status` print the next command for a held run (R4).
5. Let `clear` check eligibility first and then ask for what it needs (R5).
6. Then consistency fixes, shell completion, an optional factory name, and human-readable results (R6 to R9).

None of this needs a confirmation to be removed.

## Friction, checked against the code

The five points reported from today's session:

| # | Report | Verdict |
| --- | --- | --- |
| 1 | Stuck run, no next step, real error not shown | **Confirmed**, and one cause is a bug (F1, F2) |
| 2 | `discard` needs the full input UUID | **Confirmed, and worse**: the `sub-<uuid>` on screen is not the input ID (F3) |
| 3 | `clear` wants three flags typed, no prompts, eligibility unknown up front | **Confirmed** for the CLI; Pi's `/factory clear` does prompt (F4) |
| 4 | `Last run: none` and an unhelpful `Reason:` | **Confirmed**; the `Reason:` line shows only with `--verbose` or `--json` (F5) |
| 5 | Factory name required with one factory | **Confirmed** for all but `status`, `monitor` and `discard` (F6) |

### F1. The run's error is not shown

The merger node's error file holds `"Could not connect to the model provider"` and `model_failure_cause: "connection"` (`.pi/agent-sessions/factory_run_plan-implement-independently-09b98802-…/a4-merger.1.error.json`). The daemon's journal had it too: `capacity hold cannot be released: worker errors: merger: Could not connect to the model provider`. `status` printed `Node merger: Node evidence is missing, damaged or contradictory.` **[ran]**

There are two separate causes.

**(a) The resolver drops the error text.** For an error file it keeps `error_message` but sets `reason` to `The node recorded an execution error without a verified outcome.` (`factory/viewer/attempt-resolution.ts:1183-1215`), and `status` prints only `reason` (`factory/status.ts:309-315`). With the cancel record ignored in a scratch copy, the live node resolved to exactly that reason, with the connection error held in `error_message` **[ran]**.

**(b) Bug: after a cancel, a review-plan run reads as "damaged".**

- The writer leaves `attempt_id` out of a node cancel record when the run has a review plan (`bootstrap/observation.ts:569-581`). This run's `a4-merger.cancel.json` has none; its manifest has a review plan. **[ran]**
- The viewer's resolver always expects an `attempt_id` (`factory/viewer/attempt-resolution.ts:1016-1026`), and the check is strict (`bootstrap/cancellation.ts:123-124`).
- It throws `unusable cancel record: cancel identity mismatch (attempt_id undefined, expected "a4-merger.1")`. A bare `catch` replaces that with the generic text (`attempt-resolution.ts:1793-1813`). Seen by logging the exception in a scratch copy run against the live records. **[ran]**
- `bootstrap/recovery.ts:667` already handles this case by not expecting an `attempt_id` under a review plan.

The same resolver feeds the Factory Viewer, so it is affected too **[inferred]**. The cancel record is dated 17:20:49Z; what `status` printed before it was not observed.

### F2. A stuck run offers no command, and a requested cancel is invisible

- `status pi-dev --verbose` showed `RUNNING · UNCERTAIN`, both holds held, and no `Action needed` or `Attention` section; `--json` had `attention.total: 0` **[ran]**.
- The daemon knows more: it logs the settlement reason (`bootstrap.ts:830-844`), and inspection can build "operator clearance is available (/factory clear)" (`factory/inspection.ts:2536`). `status` cannot, because its reader deliberately has no settlement methods (`factory/viewer/server.ts:140-152`), so settlement is absent (`inspection.ts:1165`) and eligibility reads "Run settlement evidence is unavailable" (`inspection.ts:1415`) **[ran]**.
- `DaemonStatusInfo` already carries takeover failures and advance errors to `status`, but nothing about held runs (`factory/daemon.ts:93-101`).
- A run cancel had been recorded, yet `status` said nothing about a cancellation **[ran]**. The request time is only used to compute an end time (`factory/status.ts:440-492`).
- Where messages do suggest commands, many are Pi-only: `/factory receipt`, `/factory requests`, `/factory settle`, `/factory takeover`, `/factory clear` (`factory/status.ts:283-295`, `factory/status-view.ts:206-213`, `factory/inspection.ts:1240-1241`, `:1410`, `:2536`). The CLI has no `receipt`, `requests`, `settle` or `takeover` command (`factory/cli.ts:921-972`).

### F3. Identifiers: what is shown is not what is accepted

- `discard` matches the input ID only, by equality (`factory/admission.ts:395-396`). The reference, a prefix and the queue position all fail with `Discard input not found` **[code]**.
- The queue table of `status --verbose` has `REF` and no input ID column (`factory/queue.ts:265`). For the running input it showed `sub-66e3b05f-…`, while the input ID is `00e70e2e-…` **[ran]**. A `sub-<uuid>` is the default *reference* (`factory/cli.ts:824`).
- The input ID appears in the `submit` receipt (`cli.ts:740-748`), in `status --json`, and incidentally inside hold reasons **[ran]**. The guide sends you to `--json` for it (`docs/factory-guide.md:156`).
- `retry` needs factory, input ID and previous attempt ID (`cli.ts:372-375`). `status` prints the whole command when a retry is possible (`help.ts:217`), which helps.
- `respond` needs a request ID and a choice ID (`cli.ts:892-894`); `status` prints the command (`status-view.ts:165`).
- References are unique per factory, and so are queue positions (`factory/storage.ts:764-765`), so either can name an input without ambiguity.
- Pickers: only `discard` has one (`cli.ts:293-322`). Pi's `/factory discard` also completes input IDs (`bootstrap.ts:1515-1549`).

### F4. `clear` is all flags, and refusals come last

- `--reason`, `--evidence` and `--acknowledge-unknown-effects` are checked before anything is sent (`cli.ts:884-890`). There is no prompting, on a terminal or not **[code]**.
- Eligibility is judged by the daemon only after those pass (`bootstrap.ts:2215-2225`, `factory/settlement.ts:1712-1713`). So you write the evidence first and may then be refused.
- Pi's `/factory clear <factory>` asks for the reason, the evidence and the acknowledgement in turn (`bootstrap.ts:2229-2237`). The CLI is the stricter, clumsier of the two.

### F5. Lines that explain nothing

- `Last run:` means the last *finished* run. It is `none` while the first run is still held (`factory/status.ts:526-561`). Documented (`docs/factory-guide.md:179`), but it reads like "nothing has run" **[ran]**.
- `Reason: The run has a verified factory release.` is the fixed text for any running run (`factory/viewer/live.ts:279-282`). The non-verbose view already hides it (`status-view.ts:392-394`).

### F6. The factory name

`submit`, `run`, `respond`, `add`, `remove`, `stop`, `resume`, `cancel`, `retry` and `clear` all require it (`cli.ts:344`, `372`, `400`, `812`, `885`, `892`; `factory/run.ts:620`). `status` and `monitor` without one list everything; `discard` asks, and skips the question when only one factory has something to remove (`cli.ts:311`). Pi's `/factory` commands require it too (`bootstrap.ts:726-733`).

Note `submit`'s grammar is `<factory> [reference]` (`help.ts:28`), so a bare optional factory would be ambiguous there.

### F7. A brief typed as an argument

`pi-factory submit pi-dev "fix the login bug"` takes the sentence as the **reference**, then waits on standard input (`cli.ts:803-825`, `697-704`). Only after Ctrl-D does the daemon reject a reference containing spaces (`factory/storage.ts:1021-1023`). A one-word argument is silently accepted as the reference. **[code]**

### F8. Small inconsistencies

| Behaviour | Evidence |
| --- | --- |
| `resume` rejects `--yes`, which every other control command accepts | `cli.ts:333-336` |
| `--ref` works on `submit` but not on `run` | `cli.ts:785`, `run.ts:601` |
| `monitor --interval=5` is rejected; `submit --file=x` works | `cli.ts:536-547`, `768` |
| A mistyped command prints every usage line, with no suggestion | `cli.ts:970` **[ran]** |
| No `--version` (it is "Unknown subcommand") | `cli.ts:923-971` **[ran]** |
| `apply`, `add`, `remove`, `stop`, `resume`, `cancel`, `discard`, `retry` print raw JSON to a person | `cli.ts:226-228` **[code]** |

An unknown factory already lists the available names (`status.ts:914-917`) **[ran]**.

### F9. Discoverability

Help is strong: grouped overview, per-command pages, a man page and exit codes (`factory/help.ts:350-422`), with a test that keeps them complete (`bootstrap/factory-help.test.ts`). Missing: shell completion for the CLI (none in `factory/`), although Pi's `/factory` completes subcommands, factory names and input IDs (`bootstrap.ts:1466-1578`). `install` does not install the man page (`factory/service.ts:110-150`); the guide gives a manual step (`docs/factory-guide.md:127`).

## Recommendations

Ranked by benefit against size. Sizes are my estimate: **S** = one or two places plus tests, **M** = several files. "After" output is a proposal.

### R1. Show the real error (S, bug fix)

```
before:  Uncertainty: Node merger: Node evidence is missing, damaged or contradictory.
after:   merger failed: Could not connect to the model provider (recorded error, outcome unverified)
```

- Resolver: under a review plan, read the cancel record without expecting `attempt_id` (keep it for the outcome claim, which has one). The filter at `attempt-resolution.ts:1247` already allows a record without it.
- Append the sanitised `error_message` to the reason, and keep the caught exception's text as a bounded detail instead of discarding it.
- Files: `factory/viewer/attempt-resolution.ts`, tests for it and for cancel with a review plan.
- Safety: the identity check stays strict for run, node, persona and instance. Error text comes from a provider, so keep `sanitizeOperatorText` and mark it unverified.
- Breaks: only scripts matching the old reason string.

### R2. Name inputs the way the screen does (S)

```
before:  pi-factory discard pi-dev 00e70e2e-78f8-4695-9b7e-fc5ce83207ac
after:   pi-factory discard pi-dev sub-66e3b05f        # reference or unique prefix
         pi-factory discard pi-dev '#2'                # queue position, terminal only
```

- Resolve at the command boundary: exact input ID, then exact reference, then a unique prefix of either (8 characters or more). Several matches: refuse and list them. Git accepts "a leading substring that is unique within the repository" ([gitrevisions](https://git-scm.com/docs/gitrevisions)); Docker documents a [short identifier](https://docs.docker.com/engine/containers/run/).
- Make `previous-attempt-id` optional for `retry` when exactly one attempt is eligible, and show it in the confirmation.
- Add an `INPUT` column (short) to the verbose queue table.
- Files: `bootstrap.ts` (so Pi gets it too), `factory/queue.ts`, `factory/cli.ts`, `factory/help.ts`, docs.
- Safety: **some of the friction here is deliberate**. Exact IDs mean you act on what you inspected. The durable layer should stay exact. With `--yes`, refuse prefixes and positions (no one reads the resolved target), and keep requiring all three arguments for `retry`. The discard confirmation shows reference and position but not the brief (`bootstrap.ts:1846`); add the brief preview if shorter forms are accepted.
- Breaks: nothing; every current form keeps working. A new table column can break anyone parsing the text, which the help already says to avoid (`help.ts:107`).

### R3. Let a brief be typed, and fail before reading stdin (S)

```
before:  pi-factory submit pi-dev "fix the login bug"    # waits, then: reference cannot contain whitespace
after:   pi-factory submit pi-dev "fix the login bug"
         "fix the login bug" is not a valid reference. To send it as the brief: --message "fix the login bug"
         pi-factory submit pi-dev -m "fix the login bug"
```

- Validate the reference before `readSubmitBrief`; add `-m, --message` to `submit` and `run`, exclusive with `--file`.
- Files: `factory/cli.ts`, `factory/run.ts`, `factory/help.ts`.
- Safety: none. A brief on the command line lands in shell history and `ps`; `--file` and stdin remain.
- Breaks: nothing.

### R4. `status` says what to do next (M)

```
before:  ↳ needs_attention: merger — Node evidence is missing, damaged or contradictory.
after:   Action needed (1)
           ! merger: Could not connect to the model provider. The run holds the factory and checkout.
             Cancel requested 20:20; not settled.
             Clearable by an operator, after checking that nothing is still running:
             pi-factory clear pi-dev
```

- Have the daemon report, per held factory, the settlement reason, clearance eligibility and any cancel request, as it already does for advance errors. Print one next command: `cancel`, `clear`, `retry`, `discard` or "wait".
- When the daemon is down or cannot tell, say that rather than guess. When not eligible, print why and no `clear` command.
- Replace `/factory …` advice with a CLI command where one exists.
- Also: `Last run: none finished yet (one running)`.
- clig.dev: "suggest what command to run next, suggest what to do when there is an error" ([clig.dev](https://clig.dev/)).
- Files: `bootstrap.ts`, `factory/daemon.ts`, `factory/status.ts`, `factory/status-view.ts`, docs.
- Safety: advertising `clear` may make it a reflex. Keep the warning beside it and never print it with `--reason`, `--evidence` or the acknowledgement filled in.
- Breaks: `status --json` only gains fields. The running daemon must be restarted to supply them.

### R5. Guided `clear` on a terminal (S to M)

```
before:  pi-factory clear pi-dev --reason "..." --evidence "..." --acknowledge-unknown-effects
after:   pi-factory clear pi-dev
           Run factory_run_…a9935372, merger: Could not connect to the model provider. Eligible.
           Reason for clearing: _
           What you checked: _
           Clearing does not stop anything and past effects stay unknown. Type pi-dev to accept: _
```

- First ask the daemon whether the hold is eligible, also when flags are given, and refuse at once if not. Then prompt for what is missing.
- Files: `factory/cli.ts`, `bootstrap.ts`, `factory/help.ts`, `docs/factory-settlement.md`.
- Safety: **the flags are deliberate friction.** Without a terminal keep today's rule exactly, including that `--yes` does not acknowledge (`cli.ts:887`). Offer no default text. What is lost: a guided path is easier to walk through carelessly than composing a command. Typing the factory name offsets that; clig.dev suggests it for severe actions and also says "Never require a prompt", so keep the flags ([clig.dev](https://clig.dev/)). `/factory delete` already asks for the name (`bootstrap.ts:2098-2107`).
- Breaks: nothing; a terminal command that now fails with a usage error would start prompting.

### R6. Consistency and error messages (S)

```
before:  pi-factory stauts      ->  Unknown subcommand + 20 usage lines
after:   pi-factory stauts      ->  Unknown command "stauts". Did you mean "status"? See pi-factory help.
before:  pi-factory resume pi-dev --yes   ->  Unexpected flag: --yes
after:   pi-factory resume pi-dev --yes   ->  resumes
```

- One argument parser for all commands (`util.parseArgs`, already used by several), so `--flag=value` and `-y` behave alike; accept `--ref` on `run` and `--yes` on `resume`; add `--version`; on a usage error print that command's usage only.
- Suggest, never run: "You can ask if they want to run the suggested command, but don't force it on them." Also "Be consistent across subcommands" and no arbitrary abbreviations ([clig.dev](https://clig.dev/)).
- Files: `factory/cli.ts`, `factory/run.ts`, `factory/help.ts`.
- Breaks: exit code 2 stays for usage errors. Scripts matching usage text on stderr would change; tests do (`bootstrap/factory-daemon-status.test.ts:588`).

### R7. Shell completion (M)

```
before:  pi-factory discard <Tab>   ->  file names
after:   pi-factory discard <Tab>   ->  pi-dev
         pi-factory discard pi-dev <Tab>  ->  sub-66e3b05f  "# 15: run accepts a factory file…"
```

- `pi-factory completion fish|bash|zsh`, as [`gh completion`](https://cli.github.com/manual/gh_completion) and [`kubectl completion`](https://kubernetes.io/docs/reference/kubectl/quick-reference/) do. Fish first, the login shell here. Commands and flags come from `help.ts`; names and inputs from the read-only reader.
- Have `install` place the completion file and the man page, and `uninstall` remove them.
- Files: new `factory/completion.ts`, `factory/cli.ts`, `help.ts`, `service.ts`, `factory-help.test.ts` (it asserts 18 commands).
- Safety: completion must stay read-only. It does not confirm anything.
- Breaks: existing installs need `install` re-run. Whether Node start-up is fast enough for Tab was not measured.

### R8. Optional factory name (S to M)

```
before:  pi-factory cancel pi-dev
after:   pi-factory cancel          # "Cancel the run of pi-dev (the only factory)? [y/N]"
         PI_FACTORY=pi-dev pi-factory submit --file brief.txt
```

- Resolve in order: argument, `PI_FACTORY`, then the one factory whose checkout is the current directory. Prefer this to "the only factory", which silently stops working when a second one appears. Precedents: [`GH_REPO`](https://cli.github.com/manual/gh_help_environment), [`kubectl config set-context --current`](https://kubernetes.io/docs/reference/kubectl/quick-reference/).
- Infer only on a terminal, and print the factory chosen. For `submit`, infer only when there are no positional arguments.
- Files: `factory/cli.ts`, `factory/run.ts`, `factory/help.ts`.
- Safety: a wrong guess on `stop`, `cancel`, `discard` or `clear` hits the wrong factory. Ignore `--yes` when the factory was inferred, as [`gh repo delete`](https://cli.github.com/manual/gh_repo_delete) ignores it without a repository argument. Keep `clear` and `remove` explicit.
- Breaks: nothing for existing commands. Doing this for scripts would, which is why it is terminal only.

### R9. Human-readable results with a next step (M)

```
before:  pi-factory stop pi-dev    ->  { "factory_id": "…", … }
after:   pi-factory stop pi-dev    ->  pi-dev stopped. Running work continues.
                                       Resume: pi-factory resume pi-dev
```

- clig.dev: "If you change state, tell the user"; human output first, with a machine form available ([clig.dev](https://clig.dev/)).
- Files: `factory/cli.ts`, possibly a formatter module, docs (`apply` is documented to print JSON, `help.ts:145`).
- Safety: none.
- **Breaks scripts** that read this JSON. Keep JSON when stdout is not a terminal, and add `--json` to force it. `run`, `submit` and `status` already have `--json`.

## Not recommended

- Dropping or defaulting to "yes" any confirmation. Only `submit`, `run` by name or ID, and `resume` skip one today (`help.ts:314`), and that is reasonable.
- Letting `discard` or `cancel` clear a hold by itself. The separation is deliberate (`bootstrap.ts:1885-1889`).
- Relaxing `--yes` so that it re-confirms changed facts (`cli.ts:192-197`).
- Abbreviated command names.

## Existing usage and scripts

A daemon and a factory are now live, so compatibility matters. I found no script in the repository that calls `pi-factory` besides the tests; `pi-factory serve --service` is written into the installed unit (`factory/service.ts:131`) and must keep working. Scripts outside the repository were not searched.

| Change | Risk |
| --- | --- |
| R1, R3, R5, R7, R8 | Additive |
| R2, R4, R6 | Human text and usage text change; `--json` gains fields only |
| R9 | Would break JSON readers unless piped output stays JSON |

R2, R4 and R5 change the daemon, so the running service needs a restart. What a restart does to a run that is currently held was not checked.

## Not verified

- Anything that changes state. `discard`, `retry`, `clear`, `submit` and `apply` behaviour is from the code.
- Whether the live hold is eligible for clearance: only the daemon can tell.
- Why the run is still held after the cancel, and what `status` showed before it.
- The Factory Viewer's display of the F1(b) bug.
- The GNU coding standards page could not be fetched, so nothing here relies on it.
