# 07: Add `pi-factory viewer`

**What to build:** `pi-factory viewer` starts the **Factory Web Viewer** in the background and prints its URL, and `pi-factory viewer status` and `pi-factory viewer stop` manage it. It uses the same launcher and runtime record as `/factory viewer`, so either can manage a viewer the other started. See `../spec.md`, user stories 32 to 36.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] `pi-factory viewer` starts a detached viewer, prints its URL and returns; the viewer keeps serving afterwards.
- [ ] A second start reuses the running viewer and prints the same URL.
- [ ] `status` reports a running viewer and its URL, or that none is running; `stop` stops it.
- [ ] The viewer is on the same store that `pi-factory status` reads, and it is the one `/factory viewer status` sees.
- [ ] The port is random unless the existing port variable sets one, no browser is opened, and `serve` does not start a viewer.
- [ ] Errors that tell the operator to stop a viewer name the CLI command as well as the Pi command.
- [ ] An unknown argument fails with the usage text.
- [ ] Usage text and the viewer guide describe the command.
