# 04: Intake for pull requests and failed CI runs

**What to build:** The same `/factory intake` command accepts a pull request and a failed CI run. A pull request reference pins its head commit so a new push becomes a new input; a failed-run reference pins the run and run attempt so a re-run is a distinct input. The brief shape and the human confirm step are unchanged. See Submission reference in the [spec](../../graph-evolution/spec-factory-intake-export.md) and [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] A pull request reference is `gh:<repo_id>:pr:<number>:<head_sha>:<digest>`; a new push (new head commit) yields a new reference and input; unchanged content yields the original receipt.
- [ ] A failed CI run reference is `gh:<repo_id>:run:<run_id>:<run_attempt>`; a re-run (new attempt) yields a new reference; the brief names the failed jobs and a bounded excerpt, marked as untrusted external text.
- [ ] The provenance header names the item kind and, for a pull request, the head commit and base branch; for a run, the run id, attempt and conclusion.
- [ ] A provider reference that is not a supported item kind, or an item in a different repository than the factory's frozen repository, is refused with a clear reason.
- [ ] Oversized items are shown for trimming and never silently truncated; cancel records nothing.
- [ ] Tests via the fake provider: pull request intake, new push, failed run, re-run attempt, wrong repository, unsupported kind.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
