# 03: Dry-run planning warning for read-only nodes with write tools

**What to build:** Emit an informational dry-run planning warning whenever a documented read-only **Agent** **Node** (`read_paths` without `write_paths`) resolves to a **Persona** that omits `tools:` (inheriting `edit`/`write` and Pi's editing prompt rules) or explicitly lists `edit` or `write`. Leave `bash`-only read-only **Personas** unwarned and never block run launch.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Dry-run planning emits a concise warning naming any read-only **Agent** **Node** (`read_paths` non-empty and `write_paths` omitted/empty) whose **Persona** omits `tools:`.
- [ ] Dry-run planning emits the warning when a read-only **Agent** **Node**'s **Persona** explicitly includes `edit` or `write` in `tools:`.
- [ ] Dry-run planning does not emit this warning for read-only **Agent** **Nodes** whose **Persona** declares read-only tools plus `bash` (without `edit` or `write`), nor for **Command nodes** or nodes that declare `write_paths` (or omit `read_paths`).
- [ ] The warning is purely informational and never prevents launching the planned **Run**.
- [ ] End-to-end `BootstrapService` planning and launch tests cover omitted `tools:`, explicit `edit`/`write`, `bash`-only read-only **Personas**, writer nodes, and successful launch despite warnings.
