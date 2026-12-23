# 06: Count restarts correctly

**What to build:** Factory metrics and **Outcome records** stay truthful when one input has several runs. See the [spec](../spec.md) (User Stories 35-36).

**Blocked by:** 02

**Status:** done (57d6ff8; approved with no open items after two review rounds by Claude Opus 5.6. Typecheck clean; deterministic suite on main 2696 pass, 0 fail, 4 opt-in or missing-capability skips)

- [x] Metrics count each input once where they are about inputs and each run individually where they are about runs, and each figure's denominator says which.
- [x] An **Outcome record** applies to the input's final result and is refused while a restart is pending or running.
- [x] Cycle time for a restarted input runs from acceptance or first launch, consistently with the existing definition, to its final settlement.
- [x] The command output and the web viewer's Stats agree.
- [x] Telemetry docs are updated.
- [x] Every doc this ticket makes stale or incomplete is updated in the same change: the factory docs, `bootstrap/README.md`, `bootstrap/HOST.md` where the Host contract is touched, `bootstrap/RELEASE-NOTES.md` and `GLOSSARY.md`.
