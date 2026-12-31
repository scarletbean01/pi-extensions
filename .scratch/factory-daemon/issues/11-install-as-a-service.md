# 11: Install as a service

**What to build:** `pi-factory install` puts the command on `PATH` and sets the daemon up as a systemd user service; `uninstall` reverses it. See the [spec](../spec.md) (user stories 1-7; Host backend) and ADR 0021.

**Blocked by:** 02

**Status:** ready-for-review

- [x] `install` links the executable into `~/.local/bin` and writes the user unit with absolute paths and an optional environment file.
- [x] The service launches nodes through `hc`. `serve` started by hand inside a Herdr pane can use Herdr.
- [x] `install` reports a missing `pi` or `hc`, and explains lingering and shell-only keys.
- [x] Running `install` again is safe. It does not overwrite a file it did not create, and refuses stale or incomplete installations rather than reporting success. Ownership does not depend on the filesystem device number or ctime.
- [x] `uninstall` removes the link and unit and leaves factory records.
- [x] Tests use a scratch home directory and do not touch the real user's systemd.
- [x] Manual check with real `hc` and the systemd user manager has not been performed. The generated unit passed offline verification, and the daemon launch test used real Pi and fake `hc`.
