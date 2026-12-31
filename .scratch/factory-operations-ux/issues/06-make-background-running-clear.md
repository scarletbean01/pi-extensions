# 06: Make background running clear

**What to build:** an operator learns how to keep the **Factory daemon** running without reading the source. `pi-factory serve` says that it has started and how to run it as a service, closing its terminal shuts it down cleanly, and `status` says how to start a daemon that is not running. The systemd user service stays the one supported way to run in the background (ADR 0021); there is no `serve --detach`. See `../spec.md`, user stories 27 to 31.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] Once ready, `serve` prints a message with its own process ID and the service commands.
- [x] The `serve` help shows the service commands and describes `--service`.
- [x] The process ID that `status` prints is that of `serve`, so killing it stops the daemon.
- [x] A hang-up signal stops `serve` the way interrupt and termination do: the supervised Pi process exits, and no lock or socket is left behind.
- [x] With the daemon down and no unit installed, `status` shows the install command.
- [x] With the daemon down and the unit installed, `status` shows the command that enables and starts it.
- [x] `status --json` output stays valid JSON.
- [x] The operating guide says that `nohup` does not keep `serve` running and that the service is the supported way.

## Evidence

Review 1 CLEAN; final commit `5769354d7bd3c2940dd94b3d137439552d9aea79`. Deterministic 3169 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

Record the service-mode ready-message issue in `BUGS.md` later. Real systemd start, terminal emulator/Herdr close, and opt-in live tests were not verified.
