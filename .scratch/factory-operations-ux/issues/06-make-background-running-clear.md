# 06: Make background running clear

**What to build:** an operator learns how to keep the **Factory daemon** running without reading the source. `pi-factory serve` says that it has started and how to run it as a service, closing its terminal shuts it down cleanly, and `status` says how to start a daemon that is not running. The systemd user service stays the one supported way to run in the background (ADR 0021); there is no `serve --detach`. See `../spec.md`, user stories 27 to 31.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Once ready, `serve` prints a message with its own process ID and the service commands.
- [ ] The `serve` help shows the service commands and describes `--service`.
- [ ] The process ID that `status` prints is that of `serve`, so killing it stops the daemon.
- [ ] A hang-up signal stops `serve` the way interrupt and termination do: the supervised Pi process exits, and no lock or socket is left behind.
- [ ] With the daemon down and no unit installed, `status` shows the install command.
- [ ] With the daemon down and the unit installed, `status` shows the command that enables and starts it.
- [ ] `status --json` output stays valid JSON.
- [ ] The operating guide says that `nohup` does not keep `serve` running and that the service is the supported way.
