# 05: Stale-revision awareness and the explicit discard offer

**What to build:** When an operator takes in a newer revision of an item that already has an older input, intake says so and offers, but never performs, the removal of the older waiting input. An older input that is already running or settled is left untouched and the new one queues behind it. An operator can also find out whether an item has already been taken in, by reference prefix, in the queue and inspect views. See Superseding and Provenance in the [spec](../../graph-evolution/spec-factory-intake-export.md), [docs/factory-controls.md](../../../docs/factory-controls.md) and [ADR 0017](../../../docs/adr/0017-interactive-factory-intake-and-export-over-provider-adapters.md).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] After deriving the reference, intake finds existing inputs whose reference shares the same item prefix and reports each with its disposition and queue position.
- [ ] For an older input still waiting, intake shows the exact `/factory discard` command and its consequences and offers it; it never discards on its own and never discards without the existing interactive confirmation.
- [ ] An older input that is running, settled or cleared is untouched; the new input queues in FIFO order behind it and the output says so.
- [ ] `/factory queue` and `/factory inspect` (and the `factory_inspect` queue action) can be filtered or searched by item prefix so "has this item been taken in" is answerable; no new column or new action is added.
- [ ] The input record gains no provenance column; provenance remains in the brief header and the reference prefix only.
- [ ] Tests: edited issue with an older waiting input (offer shown, nothing discarded), edited issue with an older running input (untouched), unchanged re-intake (no offer), prefix lookup output. Prior art: the existing discard and queue tests.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-controls.md` is updated where this ticket changes it, and stale claims are removed.
