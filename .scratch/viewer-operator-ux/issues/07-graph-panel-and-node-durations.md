# 07: Graph: answer-first node panel, node durations and a legend

**What to build:** In the **Graph** tab, the selected-node panel leads with the node's status, the one-line summary of its **Attempt output**, its duration and its model or harness, followed by the full Attempt output. Causes, exit codes, signals, policies and lineage ids move under a "Details" disclosure. Each node in the drawn graph shows how long it ran (from its recorded start and end), and a legend explains the status colours and symbols. In-place patching is unchanged.

Spec: `../spec.md` (user stories 41–44, 50–52; Implementation Decisions: Graph panel, Fixed constraints; Testing Decisions: Seam 2).

**Blocked by:** 02.

**Status:** done — merged to feature/viewer-operator-ux (`d7802b1`). Browser checks (graph layout at 1280px and 390px including whether duration text fits the node boxes, rendered key and contrast, keyboard-only use of graph and panel, pan and zoom, focus visibility, a screen reader on the live-region behaviour, CSP console errors) are NOT YET RUN: no browser on the dev machine. The light-and-dark contrast wording of criterion 4 is met for light mode only; dark mode is N/A because the viewer has no dark mode.

**Delegation tier:** `builder` subagent in its own worktree, then an independent read-only Opus `reviewer` at medium effort (route chosen by the owner 2026-12-21; see `../ORCHESTRATION.md`).

- [x] The panel order is status, one-line summary, duration, model or harness, full Attempt output, then Details; a test asserts the order in the rendered panel for an agent node, a command node and a node with no result.
- [x] Causes, exit code, signal, policies and lineage ids appear only under Details; the Details disclosure keeps its open state across a poll.
- [x] Each node shows its duration; a running node shows elapsed time that updates in place, and a node with no recorded start or end shows nothing misleading rather than a zero.
- [x] A legend lists every node status with its colour and its symbol or word, and passes light and dark contrast.
- [x] Pan, zoom, selection, open disclosures and keyboard focus survive a poll; Attempt output fetching behaviour (on selection and on attempt completion, never polled) is unchanged.
- [x] Any additive field for durations is read-only and inside the privacy projection; whole-body leak scans on every endpoint still pass.
- [x] No new custom CSS selector outside the guard's allowlist categories.
- [x] The viewer guide's Graph and Attempt output sections are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.

## Verification note

Merged via `ticket/vox-07` (builder commits `5438fcc`, `2a283b7`, `d5ee093`, `c3ced1b`; merge `d7802b1`). Two builder rounds and two Opus reviews (medium effort): round 1 CHANGES REQUESTED, round 2 CLEAN.

Round 1 should-fix: nothing guarded criterion 2 (the test stripped every `<details>`, and each attempt body is itself a `<details>`, so moving exit code, signal or delegate facts back into the attempt body left all 228 tests green); the polite panel would re-announce a running node's elapsed time every poll (story 52); the "uncertain node opens its Details" check tested statuses a node never takes (the Uncertain node is `needs_attention`) while the guide said it worked. Fixed, each with a test the reviewer proved fails when the fix is undone: the test strips only the "Node evidence" and "Attempt evidence" Details and asserts exit code, signal, `7`, `SIGTERM`, posture, `bypass`, `sess-1` and CLI version are absent from the rest (stdout/stderr and the bypass warning stay asserted visible); the Duration and Model rows sit under `aria-live="off"` inside the polite panel and a running node's accessible name no longer carries the elapsed time; an Uncertain (`needs_attention`) node's Details opens when trouble first appears and the operator's close survives polls.

Done here: the selected-node panel reads status, one-line summary (capped at 140 characters, from text the live snapshot already scrubs, set as text only), duration, model or harness, the full Attempt output, then a native "Node evidence" Details (reason, exit code, signal, policies, lineage ids, causes, configuration link, timestamps); each attempt in the Attempt output card has its own "Attempt evidence" Details (attempt id, command exit code and signal, delegate meta, causes), with the bypass warning pill and stdout/stderr kept visible. Each drawn node shows its duration on the meta line (`agent · 2m 10s`): a finished node from its recorded start and end; a running node timed to the snapshot's own `checked_at` (never the browser clock) with a per-attempt high-water mark so it never runs backwards, and a bad clock keeps the last good value; missing, NaN, negative, end-before-start and non-ISO values show nothing on the graph and "Not recorded" in the panel; a run under a second reads "under 1s". Model or harness comes only from the fetched Attempt output ("Not loaded yet", "Could not be read", "Not recorded", or "Not used (this node runs a command)"), so no request was added. A "Node status key" under the graph lists all ten statuses with swatch, symbol and word, compared in a test against `EXECUTION_STATES`. Both Details open only when trouble first appears (unverified identity, unavailable output evidence, absent config link, a bound version that differs from current, or an Uncertain node) and the operator's choice survives polls; it resets when another node is selected and re-selected. No server, API, `style.css`, `index.html` or CSP change; `started_at` and `completed_at` were already served per node, so no new field.

Contrast (recomputed by the reviewer): node text at least 11.51:1, meta text at least 8.79:1, every outline at least 3.46:1 against `#fafafa`, the white card and its own fill (weakest: Uncertain / Needs attention). Dark contrast is N/A.

Tests (integration tip `d7802b1`): viewer suites 231 pass (215 before this ticket; 16 new); docs 17 pass; `git diff --check` clean; typecheck UNVERIFIED (no Pi declarations on this machine). Deterministic: 2527 tests, 2523 pass, 0 fail, 4 skipped.

Documented residuals and notes carried forward:
- Elapsed time moves once per poll, not on a client timer (meets "updates in place"; a stalled poll shows the existing Stale banner).
- `aria-live="off"` inside a polite parent works in Chrome and Firefox; VoiceOver on Safari has been inconsistent. A sturdier pattern is a silent panel plus the existing announcer for meaningful changes: keep it in the manual screen-reader checklist.
- A first snapshot (or a retry's first snapshot) whose check time is earlier than the start shows no duration, by design; selecting another node and coming back re-opens an Uncertain node's Details.
- The key swatches inherit `cursor: pointer` from the existing `.graph-node` rule (cosmetic; removing it needs a new CSS selector); the node meta line has no clipping, so long kinds plus durations may overflow the 220px box (needs a browser).
- Out of scope: no elapsed time for a waiting or needs_attention node; no roll-up of child-expansion durations (graph-evolution issue 09); ticket 09 still sweeps the remaining "Live Graph" wording.

Review files: scratchpad `vox/review-07-r1.md` and `review-07-r2.md`.
