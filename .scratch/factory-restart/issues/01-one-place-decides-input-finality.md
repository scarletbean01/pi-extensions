# 01: One place decides whether an input is finished

**What to build:** A preparatory refactor with no change in behaviour. Every reader that today treats a `settled` **Factory input** as finished asks one shared question instead, so that ticket 02 can give a settled input a pending **Restart** by changing the answer in one place. See the [spec](../spec.md) (Implementation Decisions: a settled input is no longer necessarily final) and ADR 0019.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Head selection, queue occupancy and capacity, receipts, inspect and attention items, metrics, outcome records and deletion preconditions all use the shared finality question.
- [ ] No output, stored data or storage version changes. The existing factory tests pass without edits to their assertions.
- [ ] A search for direct checks of the `settled` disposition leaves only ones that are about settlement itself, and each of those is listed in the ticket's notes.
