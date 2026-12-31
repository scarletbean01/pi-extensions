# 09: Pick what to discard in Pi

**What to build:** `/factory discard` with no input ID shows a list to pick from, as `/bootsteer` does, so the operator never looks up an ID. The list holds everything that can be removed, including the running input. Picking a queued input or pending **Restart** discards it; picking the running input cancels its **Run**. One entry per command. See `../spec.md`, user stories 51 to 54.

**Blocked by:** 08 (Discard a failed launch).

**Status:** done

- [x] `/factory discard <factory>` lists queued inputs, pending restarts, discardable failed launches and the running input, each with its reference, the start of its brief and its state.
- [x] `/factory discard` asks for the factory first, and skips that list when only one factory has something to remove.
- [x] Picking an entry that is not running discards it, with today's confirmation.
- [x] Picking the running input cancels its run; the confirmation says it is a cancellation, that it is not instant and that capacity stays held until the run settles.
- [x] A run that cannot settle is reported as needing **Operator clearance**; discard never clears on its own.
- [x] A cancelled input is not called discarded, and no restart follows.
- [x] Esc at any list changes nothing. With nothing to remove, the command says so.
- [x] `/factory discard <factory> <input-id>` still works, and input IDs complete while typing.
- [x] Without a UI, the command still refuses, as today.
- [x] Usage text and the operating guide describe it.

## Evidence

Review 2 CLEAN; final commit `338621cc6aa0db05d261894013ef11cafe19a56b`. Deterministic 3178 passed, 1 failed, 5 skipped; the failure was a 25 ms timing limit in `bootstrap/graph-view.test.ts` under load, and that file passed 3 of 3 times when run alone. Strict typecheck and `git diff --check` passed.

## Follow-ups

BUG-234 and BUG-235 in `BUGS.md`. A real Pi dialog, real `hc` or Herdr hosts, and opt-in live tests were not verified.
