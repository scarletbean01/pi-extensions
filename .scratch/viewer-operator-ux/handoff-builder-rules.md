# Builder rules (apply to every viewer-operator-ux ticket)

You are a fresh implementer subagent. Work only in your own worktree and only on your ticket's scope.

Context pointers (read them, do not ask for copies):
- Spec: `<WT>/.scratch/viewer-operator-ux/spec.md`
- Your ticket: `<WT>/.scratch/viewer-operator-ux/issues/<TICKET FILE>`
- Orchestration notes and baseline: `<WT>/.scratch/viewer-operator-ux/ORCHESTRATION.md`
- Vocabulary: `<WT>/GLOSSARY.md` (use its terms: Attention item, Attempt output, Run graph, Deleted factory, ...). ADRs: `<WT>/docs/adr/` (especially 0001: the viewer observes and never drives).
- Viewer guide you must keep in sync: `<WT>/docs/factory-web-viewer.md`
- TDD guide: follow `/home/deplague/.claude/skills/engineering/tdd/GUIDE.md` (and its linked files beside it): one red-green vertical slice at a time, tests through the two seams named in the spec's Testing Decisions (the viewer HTTP snapshot API with seeded fixtures; the served assets in the DOM harness). Existing tests to learn from: `bootstrap/factory-web-viewer*.test.ts`, especially the Materialize guard test and the in-place patching (Scenario 5) test.
- Viewer code: `factory/viewer/` (server projections) and `factory/viewer/assets/` (index.html, app.js, safe.js, style.css, vendored Materialize).

Hard constraints (from the spec; do not break them):
- Read-only and loopback-only. No control that acts. API changes are additive only. Privacy projection unchanged; whole-body sentinel leak scans must still pass on every endpoint.
- Strict CSP: no inline script, no external request, no framework, no build step, no charting library. Vendored Materialize without its JavaScript.
- No new custom CSS selector outside the categories the Materialize guard test allows; do not add allowlist entries to get around it.
- Keep in-place patching: pan, zoom, selection, open disclosures and keyboard focus survive a poll.
- Native, keyboard-operable controls; real headings; never colour alone (symbol or word too).
- Exact strings that existing tests assert must remain available (in Details) unless your ticket says otherwise; update tests you invalidate in the same change.

Process rules:
- Work in your worktree; make new commits (no amend, no push, no stray files). Do not mark the ticket done and do not edit other tickets; the orchestrator does that.
- Update `docs/factory-web-viewer.md` for behaviour you change, and grep `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` for stale claims about the viewer; fix any you find.
- Wrap every test run in `timeout` plus `--test-timeout`. Never call an unverified item a pass.
- Commands (from your worktree root):
  - Viewer: `timeout 900 node --test --experimental-strip-types --test-force-exit --test-timeout=60000 bootstrap/factory-web-viewer*.test.ts bootstrap/factory-viewer-command.test.ts bootstrap/delegate-viewer.test.ts`
  - Docs: `timeout 600 node --test --experimental-strip-types --test-force-exit --test-timeout=60000 bootstrap/docs.test.ts`
  - Typecheck: `timeout 600 node bootstrap/run-tests.ts typecheck` (reports UNVERIFIED on this machine: no Pi declarations; report that, do not call it a pass)
  - Deterministic: `timeout 1500 node bootstrap/run-tests.ts deterministic`
  - `git diff --check`
- Baseline at the integration tip `e95651f`: viewer 137 pass, docs 17 pass, typecheck UNVERIFIED, deterministic baseline in `/tmp/claude-1000/s/838478186370/scratchpad/vox/baseline-deterministic.txt`. Known: hc-live-isolation tests cannot run inside an hc cgroup; rerun flakes alone.
- Before you report done: merge the integration branch tip (`feature/viewer-operator-ux`) into your branch if it moved.
- There is no browser on this machine: do not claim anything about how it looks. State what you could verify (DOM harness, API) and list manual-browser items as "not yet run".

Required report (write it to the path given in your brief, and give a short summary in your reply):
- The final commit SHA(s) and `git status` (must be clean).
- Per acceptance criterion: met / not met / unverified, with the test or command that shows it.
- Test results with counts versus the baseline; anything unverified or skipped, stated plainly.
- Decisions you made where the ticket was silent, and follow-ups you noticed but left out of scope.
