# 11: Install as a service

**What to build:** `pi-factory install` puts the command on `PATH` and sets the daemon up as a systemd user service; `uninstall` reverses it. See the [spec](../spec.md) (user stories 1-7; Host backend) and ADR 0021.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] `install` links the executable into `~/.local/bin` and writes the user unit with absolute paths and an optional environment file.
- [ ] The service launches nodes through `hc`. `serve` started by hand inside a Herdr pane can use Herdr.
- [ ] `install` reports a missing `pi` or `hc`, and explains lingering and shell-only keys.
- [ ] Running `install` again is safe. It does not overwrite a file it did not create.
- [ ] `uninstall` removes the link and unit and leaves factory records.
- [ ] Tests use a scratch home directory and do not touch the real user's systemd.
- [ ] The notes record a manual check with real `hc` and systemd, or say that it has not been done.
