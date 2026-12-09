# 06: P2 acceptance and documentation sweep

**What to build:** Confirm the whole P2 behavior against the [P2 spec](../../factory-alignment/spec-p2.md) on one realistic fixture factory, and finish the documentation so no claim contradicts what shipped. An operator reading the docs can learn the new command, the meaning of each unavailable reason, and how outcomes and usage appear in the report.

**Blocked by:** 01, 02, 03, 04, 05.

**Status:** ready-for-agent

- [ ] One end-to-end check on a fixture factory exercises the spec's acceptance behavior: store-only and run-evidence metrics with a removed-session run and an uncertain run, a v9 completion reading usage-unavailable, `/factory outcome` for a settled input and its rejection for an unsettled one, and the viewer endpoint with a `405` for non-`GET`.
- [ ] The persisted change is confirmed to be exactly one `WorkerCompletion` version bump and one SQLite version bump, and no new dispatcher tool, `factory_inspect` action or dispatcher schema bytes exist; the tools-budget test passes.
- [ ] `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` describe the new command, outcome semantics, usage ledger and each unavailable reason; `docs/factory-web-viewer.md` describes the endpoint and card. Stale claims are found and removed (search for references to the old store and completion versions).
- [ ] `GLOSSARY.md` terms (**Outcome record**, and any metric vocabulary introduced) match how the code and docs use them; ADRs 0001–0009 are respected and unchanged.
- [ ] The orchestrator skill guides in `~/.agents/skills/orchestrator` (outside the repo, not in git) are updated for the new command and outcome workflow, and the change is noted in the ticket's completion notes.
- [ ] The full test and typecheck suites pass.
- [ ] Tickets 01–05 are marked done with their verified acceptance criteria ticked.
