# 01: Prototype the Overview screen

**What to build:** A throwaway static page that shows what the Overview will look like, built from fixture data and no server: one running factory (mid-run, a review loop on its second revision, one Attention item), one blocked factory (blocked queue head, a request waiting for a person), and one idle factory (nothing queued, last results shown). It answers one design question: does the status line, progress bar, queue summary, recent results and attention list read well at a glance, at 1280px and at 390px, in light and dark? The prototype lives on a `prototype/viewer-overview` branch out of `main` and is kept as a primary source; ticket 03 points at it. It is not shipped and no production code is reused wholesale.

Spec: `../spec.md` (user stories 1–11, 17–19, 22, 53; Implementation Decisions: Overview content, Progress, Attention items; Further Notes: Prototype first).

**Blocked by:** None (can start immediately).

**Status:** done — prototype built and committed on `prototype/viewer-overview` (`65a5e44`); the owner chose variant C (pipeline strip) on 2026-12-21; the verdict is written into ticket 03. The 1280px, 390px and light/dark check was NOT run (no browser installed); the owner reviewed the page themself.

**Delegation tier:** in-between (static page, design judgement, no production seams) → agy `gemini-4-hydrogen` at medium; the owner reviews the screens, not an Opus code review.

- [x] A static page renders the three factory states from inline fixture data, using the vendored Materialize styles and no external requests.
- [x] Each state shows a plain status line, a progress bar with elapsed time, queue depth and head, recent results, and the attention list (or its empty message).
- [x] The running factory shows a "revision N" chip on a re-run node without the progress bar moving backwards.
- [x] Attention items show a headline, reason, who must act, and a copyable command hint, ordered "needs a person" first; there are no action buttons.
- [ ] The page is checked at 1280px and 390px with no horizontal page scroll, and in light and dark; the result is recorded as what was actually run (no browser is installed on the dev machine, so say so if it was only reviewed as markup).
- [x] The branch `prototype/viewer-overview` holds the prototype with a short note of what it answered; the owner's verdict (keep, change, or drop each element) is written into ticket 03's "What to build" before ticket 03 starts.
