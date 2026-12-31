# 07: Add `pi-factory viewer`

**What to build:** `pi-factory viewer` starts the **Factory Web Viewer** in the background and prints its URL, and `pi-factory viewer status` and `pi-factory viewer stop` manage it. It uses the same launcher and runtime record as `/factory viewer`, so either can manage a viewer the other started. See `../spec.md`, user stories 32 to 36.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] `pi-factory viewer` starts a detached viewer, prints its URL and returns; the viewer keeps serving afterwards.
- [x] A second start reuses the running viewer and prints the same URL.
- [x] `status` reports a running viewer and its URL, or that none is running; `stop` stops it.
- [x] The viewer is on the same store that `pi-factory status` reads, and it is the one `/factory viewer status` sees.
- [x] The port is random unless the existing port variable sets one, no browser is opened, and `serve` does not start a viewer.
- [x] Errors that tell the operator to stop a viewer name the CLI command as well as the Pi command.
- [x] An unknown argument fails with the usage text.
- [x] Usage text and the viewer guide describe the command.

## Evidence

Review 2 CLEAN; final commit `5087a038d972a13ff627246b855f11784648198c`. Deterministic 3171 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

Record minor findings in `BUGS.md` later. Opt-in live tests, non-Linux `/proc`-less fallback, and a manual browser check were not verified.
