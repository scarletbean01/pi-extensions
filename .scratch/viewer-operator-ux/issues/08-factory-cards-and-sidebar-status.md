# 08: Factory cards and sidebar status dots

**What to build:** The Factories page shows a card per factory with its state, a one-line status, queue depth and attention count, and each sidebar row shows a status dot, so the operator can see which factory needs them from any tab. `GET /api/factories` gains an additive `summary` object per factory (state, one-line status, queue depth, attention count), computed read-only from the same sources as the Overview. While the page is visible, the list and sidebar refresh on a poll. Deleted and damaged entries keep their existing sections and wording; a damaged entry shows "evidence unavailable" in place of a summary.

Spec: `../spec.md` (user stories 45–48, 50–55; Implementation Decisions: Factories page and sidebar, Fixed constraints; Testing Decisions: Seams 1 and 2).

**Blocked by:** 04.

**Status:** ready-for-agent

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [ ] `GET /api/factories` returns `summary` for each active factory without changing any existing field; a damaged entry returns "evidence unavailable" and no invented summary; existing consumers and tests of the response still pass.
- [ ] The summary's state, queue depth and attention count agree with the same factory's Overview and Work tab for the same fixture.
- [ ] The Factories page shows one card per factory with state pill, one-line status, queue depth and attention count; Deleted and damaged sections keep their wording and the collapsed Deleted section.
- [ ] Each sidebar row shows a status dot that carries a word or symbol (not colour alone) and a text alternative; it refreshes without stealing focus or resetting the drawer, and the poll pauses when the page is hidden with no overlapping requests.
- [ ] Opening a factory from a card goes to its Overview (or Definition for a damaged entry), as the sidebar does today.
- [ ] The summary stays inside the privacy projection and the response stays read-only; whole-body leak scans on every endpoint still pass.
- [ ] No new custom CSS selector outside the guard's allowlist categories.
- [ ] The viewer guide's Factories section and HTTP API contract are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
