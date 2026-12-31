# 08: Discard a failed launch

**What to build:** an operator can discard a **Factory input** whose **Launch attempt** failed before release, instead of having to retry it before the queue can move. `/factory discard <factory> <input-id>` accepts it when the launch is proven not released and no **Restart** is pending. See `../spec.md`, user story 56.

Today such an input is refused with "launch may have started", and retry is the only way on.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] An input whose launch is made to fail before release can be discarded after confirmation; it reads as a **Discarded input**, its holds are released and the next queued input can launch.
- [ ] The confirmation says which launch failed and that the input will not run.
- [ ] Declining the confirmation changes nothing.
- [ ] Without proof that nothing was released, the discard is still refused.
- [ ] The proof and the input are checked again when the change is committed, and a change during confirmation refuses it.
- [ ] Discarding queued inputs and pending restarts behaves as before.
- [ ] The operating guide describes it.
