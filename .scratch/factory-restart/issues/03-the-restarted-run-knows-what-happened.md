# 03: The restarted run knows what happened

**What to build:** Agents in a restarted run are told what the previous run did: each node's state, its report summary, warnings and next steps, why the run blocked or failed, and that its changes are still in the checkout. See the [spec](../spec.md) (User Stories 11-17; Implementation Decisions: previous run's report).

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] The report is part of the shared brief, clearly separated from the operator's brief, which is unchanged.
- [ ] It is built from saved **Attempt output** and cause records, never from transcripts or logs.
- [ ] It is scrubbed like other attempt output and size-bounded, with visible truncation.
- [ ] With more than one restart, the report stays within the same bound and identifies which run it describes.
- [ ] If the evidence cannot be read, nothing restarts, and inspect shows why.
- [ ] Tests assert what the launched run receives. The factory docs are updated.
- [ ] Every doc this ticket makes stale or incomplete is updated in the same change: the factory docs, `bootstrap/README.md`, `bootstrap/HOST.md` where the Host contract is touched, `bootstrap/RELEASE-NOTES.md` and `GLOSSARY.md`.
