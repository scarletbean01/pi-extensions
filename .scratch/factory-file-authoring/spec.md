# Create, validate and review a Factory file from the terminal

Status: ready-for-agent. Prepared 2027-01-02 from a grill-with-docs session and the first P0 in `INVESTMENTS.md`. Vocabulary follows `GLOSSARY.md` (**Factory file**, **Factory blueprint**, **Factory definition version**, **Run graph**, **Node**, **Command node**, **Persona**, **Model alias**, **Write scope**, **Factory daemon**, **Host**). Two terms were added: **Definition validity** and **Machine readiness**. [ADR 0021](../../docs/adr/0021-a-daemon-and-cli-manage-factories.md) still holds and no new ADR is needed.

## Problem Statement

A person who wants to configure a factory graph cannot do it properly from the terminal. To start from a Factory blueprint they have to open Pi, run an interactive publish, copy the expanded JSON and cancel. There is no way to see what a Factory file means, or whether it is correct, without a running daemon and an attempt to publish it. Errors arrive one at a time. Updating a factory asks them to approve "v1 to v2" without saying what changed. Long instructions have to be written as one-line JSON strings.

An agent asked to write the file has the same problem: it has no read-only command that tells it what is wrong and where.

## Solution

The person describes a workflow, an agent or the person writes the Factory file, and the person approves a readable preview. Four things make that possible, all in the terminal:

- `pi-factory validate [file]` says whether the definition is valid, whether this machine is ready to run it, and what the graph will do. It changes nothing.
- `validate` and the `apply` confirmation show what differs from the published version.
- Long instructions can live in Markdown files beside the Factory file.
- `pi-factory new [blueprint]` writes a complete, editable Factory file to start from.

## User Stories

### Validate a definition

1. As an author, I want to validate a Factory file without publishing it, so that I can work on it safely.
2. As an author, I want validation to work without the daemon and without opening Pi, so that I can use it anywhere.
3. As an author, I want `.pi/factory.json` used when I name no file, so that the usual case is short.
4. As an author, I want the first problem in every node reported together, so that I do not fix them one run at a time.
5. As an author, I want the first graph-wide problem reported too, so that wrong dependencies or overlapping loops are found.
6. As an author, I want each problem to name the node and the field in the file, so that I can find it.
7. As an author, I want a problem that only follows from another one left out, so that I am not misled.
8. As an author, I want a missing Persona or Model alias named with the node that uses it, so that I know what to define.
9. As a script author, I want an invalid definition to exit 1 and a usage mistake to exit 2, so that I can tell them apart.
10. As an agent, I want `--json` to give every problem with its node, field and message, so that I can repair the file without reading prose.
11. As an author, I want a file that `validate` calls valid to be accepted by `apply` on the same machine and configuration, so that I can trust the answer.

### Machine readiness

12. As an author, I want readiness reported separately from validity, so that a missing tool does not look like a mistake in my file.
13. As an author, I want an unready machine to be only a warning by default, so that I can validate a file meant for another machine.
14. As a script author, I want `--ready` to make an unready machine exit non-zero, so that I can gate on it.
15. As an operator, I want readiness judged by the daemon when it is running, so that the answer reflects the environment that will do the work.
16. As an operator, I want to be told whether the daemon or my shell was judged, so that I know what the answer covers.
17. As an operator with an older daemon, I want my shell judged and a hint to restart the daemon, so that validation still works.
18. As an author, I want to validate a checkout Pi does not trust yet, with the missing trust listed under readiness, so that I can review it before trusting it.
19. As a cautious user, I want validation never to run the graph's commands, call a model or load code from the checkout, so that looking is safe.

### Preview

20. As an author, I want to see the graph drawn as `status` draws it, so that I recognise it later.
21. As an author, I want one line per node with its kind, Persona, model, Write scope and what it waits for, so that I can review the workflow without reading JSON.
22. As an author, I want review loops and their limits shown, so that I know when work goes back and when it stops.
23. As an author, I want worst-case attempts and time limits shown, so that I can judge the cost.
24. As an author, I want planning warnings shown, so that I see risks that are not errors.
25. As an author, I want `--verbose` to add instructions, tools and output contracts, so that I can review everything.
26. As a script author, I want `--json` to hold the full preview, so that other tools can use it.
27. As an author, I want a file with problems to still show what could be resolved, where that is reliable, so that I keep my bearings.

### What changed

28. As an operator, I want `validate` to list how the file differs from the current published version, so that I know what `apply` would do.
29. As an operator, I want the `apply` confirmation to show the same list, so that I approve a change I have seen.
30. As an operator, I want changes grouped by node, with added and removed nodes named, so that the list is readable.
31. As an operator, I want changes that come from an edited Persona, Model alias or instruction file included, so that nothing changes silently.
32. As an operator, I want to be told when the factory is not published yet or nothing differs, so that silence is not ambiguous.
33. As an operator, I want a long list cut with a note that says so, so that my terminal stays usable and I am not misled.

### Instructions in Markdown

34. As an author, I want a node to take its instructions from a Markdown file, so that I can write and review them as text.
35. As an author, I want an inline Persona to take its system prompt from a Markdown file, for the same reason.
36. As an author, I want those paths to be relative to the Factory file, so that the folder can move as a whole.
37. As an author, I want an error when I give both the text and a file, so that it is never unclear which one counts.
38. As a cautious user, I want a path that leaves the checkout refused, including through a symlink, so that a shared file cannot read my other files.
39. As an operator, I want the text frozen into the published version, so that editing the file never changes queued or running work.
40. As an operator, I want an edited instruction file to publish a new version at the next `apply`, so that text changes are versioned like others.
41. As a blueprint author, I want blueprints to support the same fields, so that my own blueprints can be readable.

### Start a new factory

42. As a new user, I want `pi-factory new` to list the available blueprints with a short description and recommend one, so that I know where to start.
43. As a new user, I want a small blueprint in which an agent changes the code, a command runs my tests and failures go back to the agent, so that I can see what Bootstrap does.
44. As a new user, I want to be asked only for the factory name and the test command, so that starting is quick.
45. As a script author, I want `--name` and `--test-command`, and a usage error instead of a question when there is no terminal, so that nothing waits.
46. As an author, I want the whole graph written out, so that I can edit it and later blueprint changes do not alter my factory.
47. As an author, I want long texts written as Markdown files beside the Factory file, so that the JSON stays short.
48. As an author, I want `new` to refuse to overwrite any file and to write nothing in that case, so that I never lose work.
49. As an author, I want the written file to hold no path from this machine, so that I can commit and share it.
50. As a new user, I want the new file validated at the end, with a missing Model alias named and the next command shown, so that I know what is left to do.
51. As a user with my own blueprints, I want `new` to find project and global ones by the existing rules, so that they work as they do in Pi.

### Help

52. As a user, I want `pi-factory help validate` and `help new` with options and examples, so that I can learn them in the terminal.
53. As a user, I want the overview, its getting-started steps and the manual page to include the new commands, so that I find them.
54. As a user, I want help for `apply` and `run` to mention the change list and the Markdown fields, so that help matches behaviour.

## Implementation Decisions

- **One planner.** Validation and preview use the planner that publishing uses. It already loads and runs in plain Node. No second validator.
- **Problems are collected per node.** The planner stops at the first problem today. Node-level resolution is attempted for each node and its first problem kept; graph-wide planning runs only when every node resolved, and contributes its first problem. Reporting every problem is not attempted.
- **A problem is data:** node (when it has one), field path in the Factory file, and message. Text and JSON output come from the same list. Existing error wording is kept where it is already clear.
- **Validity and readiness are split.** Checks that depend on the machine (executables, versions, delegate command-line tools, Node for Command nodes, a Host, trust) move to readiness. `apply` keeps refusing for both, exactly as today.
- **Persona and Model alias resolution belongs to validity,** because the published definition contains the result. `validate` therefore answers for this machine's configuration.
- **Readiness over the control socket.** The daemon gains one read-only request that returns readiness for a resolved definition. When there is no daemon, or it does not know the request, the command judges its own environment and says so. The daemon request never publishes or takes management.
- **Validation is read-only.** It opens the factory store read-only, creates no store, session or lock, and runs no command from the graph. Asking an installed tool for its version is allowed.
- **Exit codes:** 0 valid, 1 invalid or unreadable, 1 unready with `--ready`, 2 usage.
- **`validate --json`** holds validity, problems, readiness with its source, the preview, and changes. Output that did not exist before has no compatibility constraint; `apply`'s JSON and exit codes stay unchanged.
- **Change list.** The existing definition comparison is reused and grouped by node. In `apply`, the list is part of the confirmation, so a definition that changes between asking and publishing is refused as other changed facts are. The refusal to replace a manual version without `--force` stays.
- **Markdown fields** are `sub_task_file` on a node and `system_prompt_file` on an inline Persona. They are read and replaced by their text when the Factory file or blueprint is loaded, before planning, so stored definitions and their format do not change. Existing length limits apply to the text. Files must be regular UTF-8 files inside the checkout; for a global blueprint, inside its own blueprint folder.
- **The launch tool agents use does not gain these fields.** Its schema budget is nearly full.
- **Interactive publish in Pi** receives blueprints with the text already filled in, since its editor has no folder to resolve against.
- **The protected-test gate placeholder** stays in the written file and is resolved when a Factory file is loaded for `validate`, `apply` and `run`. Published versions freeze the real path, as now.
- **`new`** writes `.pi/factory.json` and its Markdown files in the current directory. All target paths are checked first, and a failure part-way removes only what this command created. It records no link to the blueprint.
- **The `build-and-test` blueprint** has a builder agent using the `build` alias and a Command node that rejects back to it, with at most 3 revisions. The test command is split into an executable and arguments without a shell; input that needs a shell is refused with the way to write it. It never pushes or commits.
- **Help has one source** for command pages, overview and manual. Each step updates it together with the operating guide and release notes.

## Testing Decisions

- A good test runs the real command on a real Factory file, then checks the output, the exit code and that nothing else changed. It does not call planner functions directly.
- **One seam: the `pi-factory` command,** with and without a terminal, on isolated Pi state. Most cases need no daemon. Readiness from the daemon and the `apply` change list run against a real one. Prior art: the daemon apply tests, the terminal chooser tests and the help tests.
- **Broken-file set.** A folder of broken Factory files, each with its expected problems as JSON, covers stories 4 to 10. It includes several broken nodes at once, a graph-wide problem, and a missing Persona and alias.
- **Repairable from JSON alone.** For each broken file, a test applies a correction at exactly the node and field the JSON names and validates again with success. No model is called.
- **From nothing to published.** One test starts in an empty project and uses only `new`, `validate` and `apply` to reach a published `v1`.
- **Agreement.** Every bundled blueprint and every valid fixture that `validate` accepts is accepted by `apply`.
- **Nothing runs.** A fixture whose command would leave a marker file proves validation does not run it, and store files are compared before and after.
- Help tests already require every command to have a page; they also cover the new options and the manual.

## Out of Scope

- A graphical or web graph editor; the viewer stays read-only.
- YAML or any second format, and comments in JSON.
- Declaring required tools and versions in a definition. It is a planned follow-up that adds to Machine readiness.
- Bringing Pi-only management commands (`settle`, `recover-node`, `restore`, `metrics`, `outcome`, `delete`) to the terminal.
- Reporting every problem in a node at once.
- Guessing a project's test command.
- Updating a Factory file when its blueprint changes.
- Any change to how graphs run.

## Further Notes

- Delivery order, each step useful alone: `validate` with preview; the change list; Markdown fields; `new` with the blueprint.
- Choices made while writing this and not discussed in the session: leaving out problems that follow from another, comparing the change list as part of the confirmation, the blueprint-folder rule for global blueprints, refusing test commands that need a shell, and cleaning up after a partly failed `new`.
- A running daemon has to be restarted to answer readiness requests.
