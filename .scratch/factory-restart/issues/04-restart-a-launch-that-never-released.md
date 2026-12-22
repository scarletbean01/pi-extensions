# 04: Restart a launch that never released

**What to build:** When a **Launch attempt** is proven never to have released, a factory with restarts on relaunches it without a `/factory retry`. It counts toward the same per-input limit as failed runs. See the [spec](../spec.md) (User Stories 3, 10) and Further Notes 3.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Only proven non-release qualifies. An uncertain launch is never relaunched.
- [ ] Launch failures and failed or blocked runs share one per-input limit.
- [ ] If a restarted run fails to launch, the next try still carries the earlier run's report.
- [ ] The exclusions from ticket 02 apply.
- [ ] Manual `/factory retry` behaves as before and does not use up the limit. With restarts off, nothing changes.
- [ ] A manual retry and an automatic restart of the same attempt cannot both launch.
- [ ] Once the limit is used up, the input waits for the operator as it does today. The factory docs are updated.
- [ ] Every doc this ticket makes stale or incomplete is updated in the same change: the factory docs, `bootstrap/README.md`, `bootstrap/HOST.md` where the Host contract is touched, `bootstrap/RELEASE-NOTES.md` and `GLOSSARY.md`.

## Notes from ticket 02's review

- Reuse ticket 02's handling of mixed chains of unreleased and restarted attempts (retry gate in `factory/launch.ts`, evidence evaluator in `bootstrap/factory-evidence.ts`) and test the automatic relaunch over the same chains. Ticket 02's review proved non-release only by takeover, not by the same session's settle.

## Notes from ticket 03's review

- An automatic relaunch of an unreleased restart must not reuse the manual retry's "Previous run report unavailable" notice: automatic restarts never launch without the report. It takes the same path as a manual retry, so it must not loop on, or hide, an unavailable report.
