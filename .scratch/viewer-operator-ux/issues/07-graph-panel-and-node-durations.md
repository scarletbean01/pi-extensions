# 07: Graph: answer-first node panel, node durations and a legend

**What to build:** In the **Graph** tab, the selected-node panel leads with the node's status, the one-line summary of its **Attempt output**, its duration and its model or harness, followed by the full Attempt output. Causes, exit codes, signals, policies and lineage ids move under a "Details" disclosure. Each node in the drawn graph shows how long it ran (from its recorded start and end), and a legend explains the status colours and symbols. In-place patching is unchanged.

Spec: `../spec.md` (user stories 41–44, 50–52; Implementation Decisions: Graph panel, Fixed constraints; Testing Decisions: Seam 2).

**Blocked by:** 02.

**Status:** ready-for-agent

**Delegation tier:** in-between (panel reorder and SVG labels on an existing controller; the patching constraints are known) → agy `gemini-4-hydrogen` at medium; Opus review at medium effort.

- [ ] The panel order is status, one-line summary, duration, model or harness, full Attempt output, then Details; a test asserts the order in the rendered panel for an agent node, a command node and a node with no result.
- [ ] Causes, exit code, signal, policies and lineage ids appear only under Details; the Details disclosure keeps its open state across a poll.
- [ ] Each node shows its duration; a running node shows elapsed time that updates in place, and a node with no recorded start or end shows nothing misleading rather than a zero.
- [ ] A legend lists every node status with its colour and its symbol or word, and passes light and dark contrast.
- [ ] Pan, zoom, selection, open disclosures and keyboard focus survive a poll; Attempt output fetching behaviour (on selection and on attempt completion, never polled) is unchanged.
- [ ] Any additive field for durations is read-only and inside the privacy projection; whole-body leak scans on every endpoint still pass.
- [ ] No new custom CSS selector outside the guard's allowlist categories.
- [ ] The viewer guide's Graph and Attempt output sections are updated; `bootstrap/README.md` and `bootstrap/HOST.md` are checked for stale claims. Status is set to done and verified criteria are ticked on merge.
