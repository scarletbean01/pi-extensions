# 01: See factories from a terminal

**What to build:** A new executable, `pi-factory`, whose first subcommand `status` shows **Software factories** from stored records, with no Pi session and no daemon. With no name it gives one line per factory; with a name it shows version, management, the queue of **Factory inputs**, the **Run graph**, node statuses and what is waiting for a person. See the [spec](../spec.md) (user stories 55-57, 60, 61; reading without the daemon) and ADR 0021.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `pi-factory status` prints one line per factory, and says so when there are none.
- [ ] `pi-factory status <factory>` accepts a name or id and shows version, management and stopped state, queue, Run graph, node statuses, and pending Direction requests with their ids, questions, evidence and choices.
- [ ] `--json` returns the same facts for scripts.
- [ ] Damaged or uncertain records are shown as such. An unknown factory exits non-zero with the reason.
- [ ] Reading never migrates, repairs or writes storage.
- [ ] Existing snapshot logic, the Run graph renderer and the queue table are reused, not copied.
- [ ] The executable runs under plain Node with no Pi packages loaded, and its wrapper prefers the Node that Pi installed.
