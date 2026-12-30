# 02: A daemon takes a factory

**What to build:** `pi-factory serve` runs a **Factory daemon** around `pi --mode rpc`, and `pi-factory add <factory>` gives it a factory to manage. This is the first end-to-end path from the CLI through the daemon's control socket, so it also fixes how every later command is confirmed, refused and reported. See the [spec](../spec.md) (user stories 11-14, 46-54; control lives inside the bootstrap extension; one handler for both front ends) and ADR 0021.

**Blocked by:** 01

**Status:** done (011c4e5; CLEAN after three delta review rounds by Claude Opus medium. Orchestrator strict typecheck 0 diagnostics; deterministic 3086 pass, 1 pre-existing `run-tests.test.ts:425` environment failure reproduced at base a314182, 5 opt-in skips.)

- [x] In daemon mode only, the bootstrap extension opens a control socket readable only by the current user. `status` says whether the daemon is running.
- [x] A control request runs the same code as the matching `/factory` command and returns success or failure, data, and only that request's messages. It does not rely on RPC notification text.
- [x] `add` manages an unmanaged factory, is remembered by the daemon, and shows as managed in `status`.
- [x] `add` leaves a **Stopped factory** stopped, and refuses while a live Pi session manages the factory.
- [x] A change asks for confirmation in a terminal and requires `--yes` without one, with the same facts Pi's dialog shows.
- [x] Failures exit non-zero with the reason. A down daemon and a lost connection after sending are reported differently.
- [x] Changing commands are refused inside a Bootstrap worker session.
- [x] An untrusted project is refused with instructions.
- [x] Tests drive the `pi-factory` process against a real daemon with scratch agent, state and checkout directories, and call no model.
