# A factory daemon and a CLI manage factories without an interactive session

Factories could only be maintained with `/factory` commands in an interactive Pi session, which does not scale or automate. We add a **Factory daemon** that manages factories unattended, a CLI that sends it commands, and **Factory files** to declare factories as code. Not implemented yet.

## Decisions

- **The daemon wraps `pi --mode rpc` first.** It reuses the existing queue watcher and command handling. A throwaway prototype (branch `prototype/factory-daemon`) showed that publishing, resuming, submitting, launching and takeover after a crash work over RPC.
- **The CLI is one executable, `pi-factory`, in this repo,** with the daemon as its `serve` subcommand. `pi-factory install` links it into `~/.local/bin` and writes the daemon's systemd user unit, and `uninstall` reverses that. There is no npm or distro package for now. Pi extensions can add slash commands and flags but not `pi` subcommands.
- **The daemon is the manager.** The CLI sends it commands, including `respond` and `clear`, so a person can decide from any terminal.
- **It runs as a systemd user service and launches nodes through hc.** Herdr launches only from inside a Herdr pane (see [ADR 0004](0004-nodes-launch-through-a-host-seam.md)).
- **`pi-factory apply <file>` makes a factory match its Factory file.** It publishes `v1` for a new factory, the next version when the resolved definition differs, and nothing otherwise. It never submits work or deletes a factory.
- **`apply` does not silently undo tuning.** If the current version did not come from the file, it refuses, shows the difference and requires `--force`.
- **A Factory file covers the definition only.** Submitting, stopping and deleting stay commands.
- **Confirmations.** The CLI prompts in a terminal and requires `--yes` without one.
- **The daemon manages only factories explicitly handed to it,** and remembers them across restarts. Others stay manageable from Pi. `pi-factory add <factory>` hands one over and `remove <factory>` hands it back, leaving running work untouched; neither publishes or deletes anything. `apply` adds a new factory automatically, and `add` refuses while a live Pi session manages it.
- **The CLI will cover every `/factory` command.** The first version has `apply`, `add`, `remove`, `submit`, `status`, `monitor`, `respond`, `clear`, `stop`, `resume`, `cancel` and `retry`; for anything else the factory goes back to Pi.
- **Monitoring.** `pi-factory status` prints once; `pi-factory monitor` refreshes (3 seconds by default, `--interval`). Both are view-only, summarise every factory unless one is named, and read stored records directly so they work with the daemon down. `status --json` serves scripts. For a named factory they show the queue of Factory inputs, the Run graph, node statuses and what is waiting for a person. A notification hook comes later.
- **The first version produces no constraint proposals** for daemon-managed factories.

## Considered options

- **A standalone process that does not use Pi.** Deferred: the watcher and command handling would have to be pulled out of `bootstrap.ts`.
- **A CLI that only queues work for an open Pi session.** Rejected: unattended operation is required.
- **Keep `respond` and `clear` in Pi.** Rejected: while the daemon manages a factory, no other session can answer.

## Consequences

- This replaces [ADR 0017](0017-interactive-factory-intake-and-export-over-provider-adapters.md)'s rejection of external CLI scripts, which rested on admission being human-only and interactive. Its intake and export decisions are unchanged.
- Over RPC a failed `/factory` command still reports success, and results and errors arrive only as notifications with no request id. The daemon needs a structured way to get each command's result.
- **Human-only is no longer enforced by the interface.** An agent with `bash` can run the CLI, including to submit work to its own factory or answer its own direction requests. Refusing Bootstrap worker sessions is a guard, not a security boundary.
- Constraint proposals are written by the managing session's model, so a daemon that never prompts its model produces none. Adding them later costs model tokens.
- A Factory file is not the only source of a new version: a changed persona file or model alias also changes the resolved definition.
