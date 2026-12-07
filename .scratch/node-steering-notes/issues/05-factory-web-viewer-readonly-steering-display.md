# 05: Read-only Factory web viewer display for Steering notes

**What to build:** Expose scrubbed, bounded **Steering notes** in the read-only Factory web viewer's data endpoints and UI across live and historical run inspection views, keeping the HTTP server strictly `GET`-only and degrading gracefully when `session_dir_removed` is true.

**Blocked by:** 01 (Core steering store, inline `/bootsteer`, and Waiting/Parked delivery)

**Status:** ready-for-agent

- [ ] The Factory web viewer reader projects scrubbed, bounded **Steering notes** from the run's session directory into its read-only `live`, `inspect`, and `output` payloads (including `note_id`, target `node_id`, effective state, consuming `attempt_id`, timestamps, and sanitized/bounded text).
- [ ] Viewer UI assets render **Steering notes** cleanly alongside node/run inspection details with clear state badges (`pending`, `consumed`, `cancelled`, `unconsumed`), consuming attempt info, and escaped/scrubbed text.
- [ ] When `manifest.session_dir_removed` is true or the session directory is absent after cleanup, the viewer reports explicit steering unavailability metadata in both API payloads and UI rather than failing or fabricating an empty list, matching existing **Attempt output** degradation.
- [ ] The Factory web viewer HTTP server remains strictly `GET`-only (`405 Method Not Allowed` on all non-`GET` methods) and never writes to session directories, factory SQLite state, or any **Factory definition version**.
- [ ] Factory web viewer reader, live/inspect/output HTTP, asset, and read-only guard tests verify steering note projection, UI rendering, scrubbing/escaping, `405` enforcement, and `session_dir_removed` graceful degradation.
