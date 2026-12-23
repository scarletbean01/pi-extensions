# 07: Docs sweep

**What to build:** Every document describes the factory as it behaves with **Restart** in place. An operator reading any of them is not told that a settled input is finished, that a failed run is never run again, or that only a manual retry relaunches, where that is no longer true. See the [spec](../spec.md) and ADR 0019.

**Blocked by:** 03, 04, 05, 06

**Status:** done (4a1ca2a; approved by Claude Opus 5.6 after two review rounds. Typecheck clean; deterministic suite on main 2697 pass, 0 fail, 4 opt-in or missing-capability skips. Also updated the orchestrator skill outside the repo: SKILL.md and factory/GUIDE.md)

- [x] All factory docs under `docs/`, `bootstrap/README.md`, `bootstrap/HOST.md`, `bootstrap/RELEASE-NOTES.md` and `GLOSSARY.md` are checked against the built behaviour and corrected.
- [x] The factory guide has one section explaining Restart: how to turn it on, what restarts and what never does, the limit, what the new run is told, how to call it off, and the storage upgrade.
- [x] Glossary entries that treat settlement or retry as the end of an input agree with the **Restart** entry.
- [x] ADR 0019 matches what was built; older ADRs it affects say so.
- [x] Command help, completions and tool descriptions that mention retry or settled inputs are accurate.
- [x] The orchestrator skill guides under `~/.agents/skills/orchestrator` are updated where they describe factory behaviour, and the change is reported since it is outside this repository.
