# 02: One label table and a "Details" disclosure on every existing view

**What to build:** Every current view (Factories, Live Graph, Inspect, Queue, Receipts, Requests, Proposals, Metrics) reads in plain language and leads with what the operator needs. Display wording comes from a single label table mapping each internal term to a label, a hint and its glossary term (for example the bound version reads as "Running v3", a clean settlement as "Finished cleanly", unconfirmable evidence as "Can't confirm: data missing"). Identifier and evidence fields (bound and current version, run identity, checked-at, settlement, capacity release, reconciliation, "not a run report" notes, unavailable reasons) move under a native collapsed "Details" disclosure in each view. "Details" opens by itself when evidence is damaged, uncertain or unavailable, or when a bound version differs from the current version. The exact strings existing tests assert stay verbatim inside Details. Nothing is deleted and no API changes.

Spec: `../spec.md` (user stories 28–32, 50–52, 54, 55, 57–59; Implementation Decisions: Audience, Progressive disclosure, Labels, Fixed constraints; Testing Decisions: Seam 2, existing tests change deliberately, leak tests).

**Blocked by:** None (can start immediately).

**Status:** done — merged to feature/viewer-operator-ux (`26651c7`). Not verified in a browser: keyboard toggling of Details, screen-reader behaviour and appearance are NOT YET RUN (no browser on the dev machine).

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [x] One label table is the only source of display wording in the page script; a rendered-DOM test shows each view uses plain labels and exposes the glossary term as a hint or in Details.
- [x] In every existing view, identifier and evidence fields sit under a native "Details" disclosure that is closed by default and opens by itself for damaged, uncertain or unavailable evidence and for a bound version that differs from the current one.
- [x] Every string an existing test asserts is still present verbatim in the rendered Details (or the test is updated in this ticket with an equivalent assertion on the new wording plus the legacy string in Details).
- [x] Typed absences (not applicable, no records, evidence unavailable), Stale and Uncertain treatments, and the Deleted banner behave exactly as before.
- [x] Pan, zoom, node selection, open disclosures and keyboard focus survive a Live Graph poll; "Details" open state is preserved across a poll.
- [x] Details disclosures are native and keyboard operable, with real headings; no new custom CSS selector outside the Materialize guard's allowlist categories; no HTTP API or response change; whole-body leak scans on every endpoint still pass.
- [x] The viewer guide's affected sections are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-02` (builder commits `b119ae0`, `9b6b153`, `cdcec9d`, `74c91d4`, `e6fed81`; merge `26651c7`). Four builder rounds and three Opus reviews (medium effort, each CHANGES REQUESTED, never blocking after round 1). After the third review the owner chose to fix the one remaining should-fix, verify it with the orchestrator's own probes and merge without a fourth Opus review.

Round 1 blocking: a second wording table in `safe.js` (status, absence, banner and view-name words) and literal text still bypassing the table; the scan test could stay green while criterion 1 was broken. Round 2: the behavioural test treated fixture keys as data, did not read `#view-heading`, `#factory-subtitle` or `#header-scope`, never rendered error paths, and had `"AbortError"` in the table. Round 3: the exclusion list of rendered words was hand-picked, so raw `pending` and `queued` status keys could pass.

Done here: one label table at the top of `safe.js` (loaded before `app.js`, so no new asset and no server or CSP change) with label, hint and glossary term; a native `<details>` "Details" disclosure in all eight views, closed by default, opening for uncertain, damaged or unavailable evidence and for a bound version that differs from the current one, with its open state kept across a Live Graph poll (a Details the operator closed stays closed); accessible name "Details: <section>"; a running run reads "Still in progress"; a metric with no usable sample reads "No data yet" and a counted unavailable one opens Details; node and attempt chips use the table label when `status_text` is missing (visible change: "Succeeded" instead of the raw key). The behavioural test swaps every table value for a marker, renders 19 view states and fails on any visible text, `title`, `aria-label`, `placeholder` or `alt` that is not marked or fixture data; the orchestrator confirmed it fails for raw `pending` and `queued` returned from `statusPill`.

Tests (integration tip `26651c7`): viewer suites 140 pass (baseline 137, +3 new); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic: 2436 tests, 2430 pass, 2 fail, 4 skipped (baseline 2433 tests, 1 fail). The failures were `delegate-viewer.test.ts` "nodeOutputSnapshot projects disposition delegate evidence..." and `pane-wake.test.ts` "tryPaneWake claim is cross-process atomic...". `delegate-viewer.test.ts` passes 3 of 3 when run alone; the ticket changes no server code. Across runs the failing set moved between spawned-process and fixture tests (delegate-runner, pane-wake, command-node, antigravity-live, delegate-viewer), which fits a load-dependent flake, but its cause was not isolated. Treat any recurrence in a viewer test as worth a look.

Documented residuals and notes carried forward:
- Tab names in `index.html` and the tab labels stay literal (ticket 05). Server-supplied text (`reason`, `explanation`, `coverage_label`, metric labels) is rendered as-is and is outside the table (guide Known limits).
- The behavioural test accepts a literal made entirely of fixture words, and does not reach the already-aborted-signal throw in `fetchJsonStrict` or two no-message error fallbacks; the guide says so.
- The label table is sealed, not frozen, only so the test-only swap hook works. Its keys are still text slugs.
- The Queue "differs from current version" check reads the factory list's current version because the queue payload does not carry one.
- Four older heading assertions ("What needs my attention?", "Enter a submission reference above", "Request records", "Published active factories in the configured state directory") are asserted nowhere; the baseline did not assert them either.
- Ticket 03 and 05 should reuse the generic `detailsDisclosure(heading, nodes, open)` helper and the table.

Review files: scratchpad `vox/review-02-r1.md` to `review-02-r3.md`.
