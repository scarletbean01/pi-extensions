# 02: One label table and a "Details" disclosure on every existing view

**What to build:** Every current view (Factories, Live Graph, Inspect, Queue, Receipts, Requests, Proposals, Metrics) reads in plain language and leads with what the operator needs. Display wording comes from a single label table mapping each internal term to a label, a hint and its glossary term (for example the bound version reads as "Running v3", a clean settlement as "Finished cleanly", unconfirmable evidence as "Can't confirm: data missing"). Identifier and evidence fields (bound and current version, run identity, checked-at, settlement, capacity release, reconciliation, "not a run report" notes, unavailable reasons) move under a native collapsed "Details" disclosure in each view. "Details" opens by itself when evidence is damaged, uncertain or unavailable, or when a bound version differs from the current version. The exact strings existing tests assert stay verbatim inside Details. Nothing is deleted and no API changes.

Spec: `../spec.md` (user stories 28–32, 50–52, 54, 55, 57–59; Implementation Decisions: Audience, Progressive disclosure, Labels, Fixed constraints; Testing Decisions: Seam 2, existing tests change deliberately, leak tests).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [ ] One label table is the only source of display wording in the page script; a rendered-DOM test shows each view uses plain labels and exposes the glossary term as a hint or in Details.
- [ ] In every existing view, identifier and evidence fields sit under a native "Details" disclosure that is closed by default and opens by itself for damaged, uncertain or unavailable evidence and for a bound version that differs from the current one.
- [ ] Every string an existing test asserts is still present verbatim in the rendered Details (or the test is updated in this ticket with an equivalent assertion on the new wording plus the legacy string in Details).
- [ ] Typed absences (not applicable, no records, evidence unavailable), Stale and Uncertain treatments, and the Deleted banner behave exactly as before.
- [ ] Pan, zoom, node selection, open disclosures and keyboard focus survive a Live Graph poll; "Details" open state is preserved across a poll.
- [ ] Details disclosures are native and keyboard operable, with real headings; no new custom CSS selector outside the Materialize guard's allowlist categories; no HTTP API or response change; whole-body leak scans on every endpoint still pass.
- [ ] The viewer guide's affected sections are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
