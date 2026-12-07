# 04: Steering visibility in `/bootgraph`, `bootstrap_status`, `bootstrap_report`, and `/factory inspect`

**What to build:** Surface **Steering note** indicators and scrubbed, bounded note summaries across all Pi/CLI inspection views — `/bootgraph` (and the live graph widget), `bootstrap_status`, `bootstrap_report`, and `/factory inspect` — with graceful degradation when session files have been deleted.

**Blocked by:** 01 (Core steering store, inline `/bootsteer`, and Waiting/Parked delivery)

**Status:** ready-for-agent

- [ ] The **Run graph** view model supports optional per-node steering counts (`pending` and `consumed`) and renders a compact, width-safe steering indicator on steered **Nodes** while respecting existing width and height caps and keeping unsteered graphs visually identical.
- [ ] `/bootgraph` and the live graph widget populate steering counts from the run's durable steering projection so operators see pending and consumed steering indicators update live.
- [ ] `bootstrap_status` and `bootstrap_report` include per-node steering counts and a scrubbed, bounded list of steering notes (ID, node, effective state, consuming `attempt_id`, timestamps, scrubbed text) in both structured details and human-readable summaries.
- [ ] `/factory inspect` surfaces scrubbed, bounded **Steering notes** for the inspected run alongside existing run status, attempts, and **Direction requests**, without modifying any **Factory definition version**.
- [ ] When `session_dir_removed` is true (after explicit `delete_session_files=true` cleanup), status, report, and `/factory inspect` degrade gracefully with explicit unavailability metadata instead of throwing or falsely reporting zero notes.
- [ ] Graph-view snapshot tests, dispatcher status/report tests, and `factoryOperations` inspect tests verify steered vs unsteered rendering, width/height caps, scrubbed/bounded projections, and `session_dir_removed` degradation.
