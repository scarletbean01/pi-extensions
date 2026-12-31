# 09: Pick what to discard in Pi

**What to build:** `/factory discard` with no input ID shows a list to pick from, as `/bootsteer` does, so the operator never looks up an ID. The list holds everything that can be removed, including the running input. Picking a queued input or pending **Restart** discards it; picking the running input cancels its **Run**. One entry per command. See `../spec.md`, user stories 51 to 54.

**Blocked by:** 08 (Discard a failed launch).

**Status:** ready-for-agent

- [ ] `/factory discard <factory>` lists queued inputs, pending restarts, discardable failed launches and the running input, each with its reference, the start of its brief and its state.
- [ ] `/factory discard` asks for the factory first, and skips that list when only one factory has something to remove.
- [ ] Picking an entry that is not running discards it, with today's confirmation.
- [ ] Picking the running input cancels its run; the confirmation says it is a cancellation, that it is not instant and that capacity stays held until the run settles.
- [ ] A run that cannot settle is reported as needing **Operator clearance**; discard never clears on its own.
- [ ] A cancelled input is not called discarded, and no restart follows.
- [ ] Esc at any list changes nothing. With nothing to remove, the command says so.
- [ ] `/factory discard <factory> <input-id>` still works, and input IDs complete while typing.
- [ ] Without a UI, the command still refuses, as today.
- [ ] Usage text and the operating guide describe it.
