# File-backed steering notes claimed by workers and delivered in turn messages

Operators need to steer individual agent nodes in a running direct or factory run without restarting the run, mutating a published factory definition version, or introducing a central runtime scheduler.

Steering notes are stored as durable JSON records under the run's session directory (`.pi/agent-sessions/<task_id>/steering/`), with atomic writes for recording or cancelling pending notes and exclusive claim records (`publishExclusive`) when a worker consumes a note. Workers poll durable steering records while running (injecting them via `steer` delivery and guarding `bootstrap_complete` against unconsumed notes) and read pending notes into the attempt's trigger or revision message when starting from a waiting or parked state, keeping `systemPrompt` immutable per ADR 0005.

## Considered options

- **Push steering directly from the dispatcher over Coms or Host pane typing.** Rejected: breaks ADR 0003 (the durable record must remain the sole authority), fails for waiting or parked nodes before a turn exists, and couples steering to Host backend differences between `herdr` and `hc`.
- **Store steering notes only in the Factory SQLite database.** Rejected: direct runs have no factory database, and duplicating storage semantics across direct and factory runs would fragment worker admission and viewer reading.
- **Inject queued steering notes into `systemPrompt`.** Rejected: violates ADR 0005 by mutating the prompt prefix and invalidating KV-cache reuse across nodes and parked loop revisions.

## Consequences

- Steering works identically across direct runs, software factory runs, and both `herdr` and `hc` Host backends without adding a central scheduler (preserving ADR 0001).
- Notes follow standard session-directory retention on `bootstrap_cleanup` (kept by default, removed only on explicit `delete_session_files=true`), and the read-only factory web viewer degrades gracefully when `session_dir_removed` is set.
- Exclusive durable claims guarantee at-most-once consumption; unconsumed notes stay pending on a parked loop-body node until a revision or finalization, and never revive a finished attempt.
- Mid-flight pickup latency is bounded by the worker's poll interval, and `bootstrap_complete` checks for unconsumed pending notes so late arrivals are not silently dropped right before submission.
