# 08: Discard a failed launch

**What to build:** an operator can discard a **Factory input** whose **Launch attempt** failed before release, instead of having to retry it before the queue can move. `/factory discard <factory> <input-id>` accepts it when the launch is proven not released and no **Restart** is pending. See `../spec.md`, user story 56.

Today such an input is refused with "launch may have started", and retry is the only way on.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] An input whose launch is made to fail before release can be discarded after confirmation; it reads as a **Discarded input**, its holds are released and the next queued input can launch.
- [x] The confirmation says which launch failed and that the input will not run.
- [x] Declining the confirmation changes nothing.
- [x] Without proof that nothing was released, the discard is still refused.
- [x] The proof and the input are checked again when the change is committed, and a change during confirmation refuses it.
- [x] Discarding queued inputs and pending restarts behaves as before.
- [x] The operating guide describes it.

## Evidence

Review 2 CLEAN; final commit `f17cbae329e26da15be4b3768a0cf04e1d85cedd`. Deterministic 3174 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

Record minor findings in `BUGS.md` later. Real Pi dialog, real `hc` or Herdr launch failure, commit-recheck test, and opt-in live tests were not verified.
