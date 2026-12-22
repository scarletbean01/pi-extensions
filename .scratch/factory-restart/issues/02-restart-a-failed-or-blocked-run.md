# 02: Restart a failed or blocked run

**What to build:** A factory author turns **Restart** on in a **Factory definition version**. When a run of that version settles as `failed` or `blocked`, the factory launches another **Run** of the whole plan for the same input, on its own, ahead of the other queued inputs, up to the limit. The operator's checkout is left as the run left it. See the [spec](../spec.md) (User Stories 1-2, 4-11, 18-26, 29, 32, 34, 37) and ADR 0019.

**Blocked by:** 01

**Status:** done (1237f28; CLEAN after three review rounds by Claude Opus 5.6. Typecheck clean; deterministic suite 2636 pass, 0 fail, 4 opt-in or missing-capability skips)

- [x] A definition can set a restart limit of 1 to 3, default 1 when restarts are on. Absent means off, frozen versions keep their digests, and an out-of-range value is rejected at publish and update with a message naming the range.
- [x] The limit is part of the version digest, and each input follows the version it was accepted under.
- [x] A `partial` node feeding a require-success node ends `blocked`, and the input restarts with its brief unchanged. A `failed` run restarts too.
- [x] The pending restart is recorded in the same transaction that settles the run, so no queued input can launch first.
- [x] The restart takes new **Capacity holds** through the normal reservation path, with new attempt, task and request identities under the same input, bound version and queue position.
- [x] Nothing restarts for `succeeded`, `partial`, `cancelled` or `needs_attention` outcomes, a run with cancellation intent, a run that raised an exhaustion request, any uncertainty, an **Operator clearance**, or a deleted factory.
- [x] A **Stopped factory** launches no restart; a restart pending when it stopped launches after resume.
- [x] A used-up limit leaves the input settled as today and the queue moves on.
- [x] Repeated and concurrent scheduler advances, and a takeover between settlement and launch, produce exactly one restart per failed run.
- [x] Factory deletion refuses while a restart is pending.
- [x] Storage moves past version 14 by explicit write only. Read-only commands do not migrate, and older builds refuse the new store.
- [x] Tests drive the factory operations and queue scheduler against a fake Herdr and real temporary databases. The factory docs are updated.
- [x] Every doc this ticket makes stale or incomplete is updated in the same change: the factory docs, `bootstrap/README.md`, `bootstrap/HOST.md` where the Host contract is touched, `bootstrap/RELEASE-NOTES.md` and `GLOSSARY.md`.

## Notes from ticket 01's review

See ticket 01's notes for the remaining direct `settled` checks. In addition:

- Project finality in the viewer queue snapshot and switch `isFinishedEntry` in `factory/viewer/assets/safe.js` to it (`factory/viewer/summary.ts` runs the same script on the server).
- `factory/admission.ts` (near line 278) selects only `input_id, disposition` and casts the row; if `isInputFinal` needs another field, the typechecker will not catch the missing column.
- `factory/inspection.ts` (near line 1336) marks any head that is not `queued` as ineligible; a settled head with a pending Restart needs handling there.
