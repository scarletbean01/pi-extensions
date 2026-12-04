# Orchestrating the graph-command-and-widget-fixes build

Spec: `spec.md`. Tickets: `issues/`. Prepared 2026-12-05. Delegation uses `hc` (herdr-core), not the `herdr` CLI.

The orchestrator (Claude, in the `hc` terminal `t11s`) **implements nothing and reviews nothing itself**. It delegates each ticket to an agy builder, sends each finished ticket to a read-only Opus reviewer, relays findings back to the builder, merges, marks the ticket done, then starts the next.

## Roles

| Role | Who | How it runs |
| --- | --- | --- |
| Orchestrator | Claude (this session) | Launches, watches, relays, merges, updates the tracker. Never edits product code or reviews code. |
| Builder | agy `gemini-4-hydrogen-high`, template `agy-builder` | `hc run --bg`, interactive, one terminal per ticket, in the ticket's worktree. |
| Reviewer | Opus subagent (Agent tool: `subagent_type: reviewer`, `model: opus`, `effort: medium`) | Read-only. Findings go to a file in the scratchpad. |
| Diagnosis / planning | agy `agy-planner` (Neon high) | Read-only, writes one findings file. pi OpenAI templates (`scout`, `builder`, `reviewer`) are unusable while the OpenAI login is expired. |

## Order

Run strictly **one ticket at a time** (all edit the same few files). A ticket starts only when every blocker is merged; after each merge start the next without waiting to be asked.

`01 → 03 → 06` (command nodes) and `02 → 04 → 05` (widget) interleave as: **00, 01, 02, 03, 04, 05, 06, 07** unless a ticket has been inserted before them (see the tracker table in `spec.md`).

## Branches and worktrees

- Integration branch: `feature/graph-command-and-widget-fixes`, from `main` with the glossary change and these tracker files committed first. The user decides when it goes to `main`.
- One worktree per ticket under `/home/deplague/.cache/graph-cmd-widget-work/wt-NN`, branch `ticket/gcw-NN` from the current tip of the integration branch.
- The builder commits in its worktree. The orchestrator merges `--no-ff` with `Merge ticket/gcw-NN: <title> (ticket NN)` after review passes, then removes the worktree and terminal.

## Per-ticket loop

1. **Prepare.** Create the worktree and branch. Write the builder prompt to `<scratchpad>/prompt-NN.md` (see below). Long prompts go in a file; the `hc run` task is one line pointing at it.
2. **Launch.** `hc run --bg --name gcw-NN --cwd <worktree> agy-builder "Read <abs prompt path> fully and carry out that task exactly. Report with hc send $HC_TERMINAL_ID when done or stuck."` Check `first_message.sent`; if false, `hc read` and recover before resending. Interactive only; never a one-shot print mode.
3. **Wait.** `hc wait --children any` (or `hc wait gcw-NN`); a `reason: message` report is read together with `hc read gcw-NN --lines 40`, `git log` and `git status` in the worktree. Do not poll with sleeps. agy status `done` can fire early: require sustained idle, at least one commit on the ticket branch and a clean tree. A `blocked` status needs the user: ask before answering the agy trust-folder prompt for each new worktree (only `host-backends-work` is pre-authorised; the user approved `wt-00` for ticket 00 only). When the launch task was not sent because of the prompt, send it with `hc send` after the prompt is confirmed and the status is idle.
4. **Review.** Spawn the Opus reviewer (medium, read-only) against the exact commit, the ticket and the spec. It must not modify the repo or git state; probes only in the scratchpad; findings ranked in `<scratchpad>/review-NN-rK.md`. It checks every acceptance criterion against code and tests, that byte-identical rendering claims hold (widget tickets: diff the pre-change renders), that no test depends on a real model, no leaked processes or temp files, and that `bootstrap/README.md` and `bootstrap/HOST.md` carry no stale claim.
5. **Fix rounds.** Write `<scratchpad>/fix-NN-rK.md`, `hc send gcw-NN` a one-line pointer, wait for settle, review the new commit. Stop after three rounds and ask the user.
6. **Close.** Merge, then a docs-only commit on the integration branch: ticket `**Status:**` to `done — merged to feature/graph-command-and-widget-fixes`, tick only criteria verified against the merged code, tests or review (leave others unticked with a note and tell the user), add a verification note (command run, result, review rounds, baseline failures). `hc kill`/`hc rm` the builder, remove the worktree.

## Builder prompt (every ticket)

Contents of `<scratchpad>/prompt-NN.md`: repo and worktree path; "read `.scratch/graph-command-and-widget-fixes/spec.md`, `issues/NN-*.md`, the findings files the ticket cites, `GLOSSARY.md` and `GRAPH-SPEC.md`"; scope (only files the ticket needs); "re-verify every cited line against the code before changing it and say so in your report if a finding is wrong"; red-green tests first; bounded test timeouts and the exact commands; update `bootstrap/README.md` and `bootstrap/HOST.md` and check for stale claims; commit on the ticket branch with a clear message; do not touch `main`, other branches or the user's checkout; do not start other agents; end by reporting commit hash, tests run with results, any unmet criterion and why.

## Ask the user

Only when: a review loop passes three rounds, a builder hits a prompt other than the pre-authorised one, a ticket needs a tier change, a finding contradicts a decision in `spec.md`, or the integration branch is ready for `main`.
