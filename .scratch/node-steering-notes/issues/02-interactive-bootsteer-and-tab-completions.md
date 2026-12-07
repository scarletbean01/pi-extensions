# 02: Interactive `/bootsteer` guided flow and tab completions

**What to build:** Add the guided interactive UX and argument tab completions on `/bootsteer` so operators can steer nodes or cancel pending **Steering notes** without memorizing run IDs, node IDs, or note IDs.

**Blocked by:** 01 (Core steering store, inline `/bootsteer`, and Waiting/Parked delivery)

**Status:** ready-for-agent

- [ ] Running `/bootsteer` with no arguments opens a guided interactive flow: auto-skips the run picker when a single active run or uniquely attached `/bootgraph` run exists, otherwise opens `ui.select` over active runs (showing task ID, topology/factory context, and active node count).
- [ ] After resolving the active **Run**, the guided flow opens `ui.select` over eligible **Agent** **Nodes** only (excluding **Command nodes** and terminal/finalized nodes), displaying each node's `node_id`, persona, live state (`running`, `waiting`, `parked`, `human-wait`), and pending/consumed note counts.
- [ ] Selecting a node opens `ui.editor` for multi-line instruction entry, validates and records the **Steering note**, and notifies the operator with the new `note_id`, target node, and whether delivery is mid-flight or queued.
- [ ] Running `/bootsteer <node_id> <instruction>` when multiple active runs exist interactively prompts via `ui.select` to choose the run rather than guessing.
- [ ] Running `/bootsteer cancel [task_id]` without a `note_id` opens `ui.select` over currently `pending` notes for the resolved run (showing `note_id`, `node_id`, and scrubbed preview) and cancels the selected note.
- [ ] Cancelling out of any picker or editor (Esc or empty submission) aborts cleanly without creating or cancelling any **Steering note**.
- [ ] `/bootsteer` registers `getArgumentCompletions` suggesting `list`, `cancel`, active `task_id`s, eligible `node_id`s for the resolved run, and `pending` `note_id`s after `cancel`.
- [ ] Dispatcher-seam tests (`registerBootstrap` with recording `ui.select`, `ui.editor`, `ui.notify`, and `getArgumentCompletions` stubs) cover single-run auto-skip, multi-run picking, node picking, multi-line editor submission, Esc/empty cancellation, interactive note cancellation, and tab completions.
