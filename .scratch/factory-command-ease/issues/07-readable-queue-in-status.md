# 07: Readable queue in status and monitor

Spec: `../spec.md` (stories 48-64)

**What to build:** `status` and `monitor` show open Factory inputs in one short table with a readable brief and one line saying who holds the factory and checkout. `/factory queue` in Pi gets the same table. Shape, adapted from the prototype:

```
Queue (1 active · 1/32 queued)
  #  REFERENCE     STATE    RUN        TIME   BRIEF
  1  sub-66e3b05f  running  …a9935372  19:09  15: run accepts a factory file What to build: …
  2  sub-1d2fcdd7  queued              19:19  15: run accepts a factory file What to build: …
  Slots: factory + checkout held by …a9935372 (att-fce2484d)
```

**Blocked by:** None (can start immediately)

**Status:** done on feat/factory-command-ids

- [x] The default view and `--verbose` use this table; the default shows at most three waiting inputs plus a "more waiting" line
- [x] Finished and discarded inputs are left out and counted; `/factory queue --all` still lists them
- [x] The holder line says when slots are open, when the factory is stopped and when another factory has the checkout
- [x] Pending restarts and failed launches stay marked in the state column; an empty queue is one line
- [x] The repeated factory header and the `Head:` and `Capacity:` lines are gone from `status`
- [x] A narrow terminal drops the time column, then the run column, then shortens the brief
- [x] `monitor` keeps the queue heading and holder line when height is short
- [x] Every state is written in words; existing symbol and colour conventions stay
- [x] Briefs are cleaned of Markdown marks and control characters here, in the chooser and in the `discard` confirmation
- [x] `Last run` says none has finished yet while the first run is going
- [x] `status --json` is unchanged
