# 06: Show per-run failure summaries in Factory input Receipts

Spec: `../spec.md` (story 14)

**What to build:** Inspecting any **Factory input**'s Receipt (via the viewer API or Receipt UI) shows the failing **Nodes**' **Attempt output** summary/detail or **Failure trace** for each failed **Run** of that input, even after newer inputs have queued or settled.

**Blocked by:** 04 (Unify Command and Delegate node failure summaries)

**Status:** ready-for-agent

- [ ] The Receipt API includes bounded, scrubbed per-run failing-node summaries (**Attempt output** `summary`/`detail`, **Failure trace**, or **Command**/**Delegate** failure detail) on failed/blocked/partial runs in `runs[]`
- [ ] When a run's retained session directory is missing or unreadable, the Receipt API degrades that run's node failure summary cleanly without failing the rest of the receipt
- [ ] The viewer's Receipt UI renders each failed run's failing **Node** summary and cause alongside the existing run metadata
- [ ] Covered via the Factory CLI + Viewer HTTP/SPA seam across the Receipts endpoint and SPA Receipt rendering
