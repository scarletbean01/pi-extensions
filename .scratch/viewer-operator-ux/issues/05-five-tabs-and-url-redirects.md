# 05: Five tabs, a Definition link and URL redirects

**What to build:** The eight tabs become five: **Overview**, **Graph**, **Work**, **Needs you** and **Stats**, plus a secondary "Definition" link that opens the current Inspect content. **Work** is the Queue with each row expandable to show its receipt (the receipt lookup route stays for deep links). **Needs you** shows Requests and Proposals as two sections of one tab. **Stats** is the existing Metrics content under its new name (ticket 06 redesigns it). Every existing `?view=` value (`factories`, `live`, `inspect`, `queue`, `receipts`, `requests`, `proposals`, `metrics`) redirects client-side to its new home with its other parameters preserved, so saved links keep working. The HTTP API routes do not change.

Spec: `../spec.md` (user stories 23–27, 50–53; Implementation Decisions: Tabs, Fixed constraints; Testing Decisions: Seam 2, existing tests change deliberately).

**Blocked by:** 04.

**Status:** ready-for-agent

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [ ] Exactly five tabs plus the "Definition" link are shown; the active tab carries the existing active and current-page markers, and tabs needing a factory stay disabled until one is selected.
- [ ] Each Work row expands to show its receipt facts; opening the receipt by `?view=receipts&reference=…` still works and lands in Work with that row open.
- [ ] Needs you shows Requests and Proposals with their existing read-only content and no controls that act; a Deleted factory keeps its banner and readable records.
- [ ] Every old `?view=` URL, with and without `factory`, `version`, `node`, `filter` and `reference` parameters, redirects to the correct new place with parameters preserved; tests cover each and the back button.
- [ ] The mobile drawer, `inert` handling, focus trapping, `Escape` dismissal, modified and middle clicks, and `history.pushState` routing behave as before.
- [ ] No HTTP API route, method or response shape changes; whole-body leak scans on every endpoint still pass.
- [ ] No new custom CSS selector outside the guard's allowlist categories.
- [ ] The viewer guide's views table and navigation text are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
