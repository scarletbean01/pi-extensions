# 10: Watch live

**What to build:** `pi-factory monitor` shows what `status` shows and refreshes in place. See the [spec](../spec.md) (user stories 58-60) and ADR 0021.

**Blocked by:** 01. The daemon-down indicator needs 02.

**Status:** ready-for-review

- [x] It refreshes every 3 seconds, and `--interval` changes that.
- [x] With no name it summarises every factory; with a name it shows queue, Run graph, node statuses and pending items.
- [x] It is view-only, and leaving it restores the terminal.
- [x] It fits a narrow terminal without breaking the layout, and refuses with a hint to use `status` when there is no terminal.
- [x] It keeps working with the daemon down and says that it is down.
