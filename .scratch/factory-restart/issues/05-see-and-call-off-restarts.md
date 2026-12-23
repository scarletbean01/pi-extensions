# 05: See and call off restarts

**What to build:** An operator can see why a run happened again, why the next input has not started, and can call off a restart they no longer want. See the [spec](../spec.md) (User Stories 27-28, 30-31, 33) and Further Notes 1.

**Blocked by:** 02

**Status:** done (19b268b; CLEAN after three review rounds by Claude Opus 5.6. Typecheck clean; deterministic suite 2667 pass, 0 fail, 4 opt-in or missing-capability skips)

- [x] The receipt lists every run of an input and why each restart happened.
- [x] Inspect, the queue view and attention items show a pending restart and how many remain, including in the web viewer.
- [x] The operator is told when a restart launches and when the limit is used up.
- [x] `/factory discard` calls off a pending restart after confirmation, revalidated at commit, keeping the earlier runs' records. Nothing relaunches it afterwards, and the queue moves on.
- [x] A pending restart survives a crash, reload and takeover, and is shown from durable records.
- [x] The factory docs are updated.
- [x] Every doc this ticket makes stale or incomplete is updated in the same change: the factory docs, `bootstrap/README.md`, `bootstrap/HOST.md` where the Host contract is touched, `bootstrap/RELEASE-NOTES.md` and `GLOSSARY.md`.

## Notes from ticket 02's review

- Until this ticket lands, a pending restart cannot be discarded ("input is settled; launch may have started"), so one that cannot launch blocks the queue.
- The viewer shows "Finished and settled." and a "Failed run ... requires operator review" item beside `is_final: false`.

## Notes from ticket 03's review

- Predates restarts, found in ticket 03's review: the viewer scrubs a dependent node's cause text only with that node's own artifacts, so an upstream artifact path can show (`factory/viewer/output.ts`).
