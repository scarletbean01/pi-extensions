# A factory daemon and a CLI manage factories without an interactive session

Factories originally required an interactive Pi session for management. The **Factory daemon** manages factories unattended, `pi-factory` sends it commands, and **Factory files** declare factories as code. See the [Software Factory Operating Guide](../factory-guide.md#quick-start-run-a-factory-unattended).

## Decisions

- **The daemon wraps `pi --mode rpc` first.** It reuses the existing queue watcher and command handling. A throwaway prototype (branch `prototype/factory-daemon`) showed that publishing, resuming, submitting, launching and takeover after a crash work over RPC.
- **The CLI is one executable, `pi-factory`, in this repo,** with the daemon as its `serve` subcommand. `pi-factory install` links it into `~/.local/bin` and writes the daemon's systemd user unit, and `uninstall` reverses that. There is no npm or distro package for now. Pi extensions can add slash commands and flags but not `pi` subcommands.
- **The daemon is the manager.** The CLI sends it commands, including `respond` and `clear`, so a person can decide from any terminal.
- **It runs as a systemd user service and launches nodes through hc.** Herdr launches only from inside a Herdr pane (see [ADR 0004](0004-nodes-launch-through-a-host-seam.md)).
- **`pi-factory apply <file>` makes a factory match its Factory file.** It publishes `v1` for a new factory, the next version when the resolved definition differs, and nothing otherwise. It never submits work or deletes a factory.
- **`apply` does not silently undo tuning.** When the resolved definition differs and the current version was not published by `apply`, it refuses, shows the difference and requires `--force` as well as normal confirmation. Existing factories retain their management and stop state; accepted inputs keep their bound version.
- **A Factory file covers the definition only.** Submitting, stopping and deleting stay commands.
- **Confirmations.** Commands that ask for confirmation prompt in a terminal and require `--yes` without one. `submit`, `resume`, `serve` and read-only commands don't prompt, nor does an unchanged `apply`. `clear` needs its own acknowledgement of unknown effects even with `--yes`.
- **The daemon manages only factories explicitly handed to it,** and remembers them across restarts. Others stay manageable from Pi. `pi-factory add <factory>` hands one over and `remove <factory>` hands it back, leaving running work untouched; neither publishes or deletes anything. `apply` adds a new factory automatically, and `add` refuses while a live Pi session manages it.
- **The first command set** is `install`, `uninstall`, `serve`, `apply`, `add`, `remove`, `submit`, `status`, `monitor`, `respond`, `clear`, `stop`, `resume`, `cancel` and `retry`. Pi-only operations that require management use explicit handback first; read-only Pi inspection doesn't require it.
- **Monitoring.** `pi-factory status` prints once; `pi-factory monitor` refreshes (3 seconds by default, `--interval`). Both are view-only, summarise every factory unless one is named, and read stored records directly so they work with the daemon down. `status --json` serves scripts. For a named factory they show the queue of Factory inputs, the Run graph, node statuses and what is waiting for a person. A notification hook comes later.
- **The first version produces no constraint proposals** for daemon-managed factories.

## Considered options

- **A standalone process that does not use Pi.** Deferred: the watcher and command handling would have to be pulled out of `bootstrap.ts`.
- **A CLI that only queues work for an open Pi session.** Rejected: unattended operation is required.
- **Keep `respond` and `clear` in Pi.** Rejected: while the daemon manages a factory, no other session can answer.

## Consequences

- This replaces [ADR 0017](0017-interactive-factory-intake-and-export-over-provider-adapters.md)'s rejection of external CLI scripts, which rested on admission being human-only and interactive. Its intake and export decisions are unchanged.
- Raw Pi RPC command notifications are not a reliable per-command result channel. The Bootstrap extension exposes structured results over a user-only Unix control socket in daemon mode and uses the same factory handlers as Pi.
- **Human-only is no longer enforced by the interface.** An agent with `bash` can run the CLI, including to submit work to its own factory or answer its own direction requests. Refusing Bootstrap worker sessions is a guard, not a security boundary.
- Constraint proposals are written by the managing session's model, so a daemon that never prompts its model produces none. Adding them later costs model tokens.
- A Factory file is not the only source of a new version: a changed persona file or model alias also changes the resolved definition.

## Amendment: one-shot runs (2026-12-31)

`pi-factory run <factory>` is an exception to "the daemon is the manager". For a factory the daemon does not manage, it starts a private manager, a wrapped Pi as `serve` is, for that one factory, runs one **Factory input** until it is final, releases management and exits. It does not take over the daemon's factories or take its lock or socket, and never replaces a live manager; one that is gone is replaced only with `--takeover`. The private manager runs in its own process group, so that Ctrl-C and a hang-up reach `run`, which cancels or releases before stopping it. When the daemon already manages the factory, `run` submits through the daemon and waits; until that path exists, `run` refuses such a factory and points at `submit`.

The private manager is the same wrapped Pi on its own socket. It claims the factory without clearing a stop fence and without making it a daemon member, and keeps its ended-run log in memory so that it never rewrites the daemon's. So that `status` can tell a run from a Pi session and not advise starting a daemon, it leaves a marker with its process identity beside the store while it holds the factory; no store format changes.

This gives a command line a result without a long-running daemon, while reusing Pi's trust check, the factory handlers and the queue watcher. An in-process manager without Pi stays deferred, so that those rules do not exist twice. `run` alone waits and exits with a code for the outcome.

`run` does not wait for ever: a run that needs a person, a launch that failed or cannot start, uncertain or still-held evidence and `--timeout` end it with the factory released and its holds kept. So does a run that another run blocks and will not let go of by itself. It gives up only on positive evidence in the stored records, never on inactivity, because abandoning a working run is worse than waiting and `--timeout` bounds the wait; and only after its private watcher has completed passes, so that work under way does not end the wait. It answers a Direction request only through a person at a terminal, and never performs Operator clearance.

## Amendment: compact status view (2027-01-01)

Plain `status <factory>` and `monitor` show one compact view: what waits for a person first, then the Run, the queue and what already happened. Succeeded and not-yet-started nodes appear only in the Run graph, the queue is summarised, and generated IDs are shortened for reading. `status <factory> --verbose` shows every node, the queue table and full IDs. Uncertainty, pending questions with their choices and runnable commands appear in both. IDs inside printed commands are never shortened. `status --json` is unchanged and remains the only interface for scripts; the text layout may change.
