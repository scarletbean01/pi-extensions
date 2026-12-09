# 01: Batched v10 completion and v14 store bump with the token ledger

**What to build:** Every agent **Attempt** going forward records what it consumed: input, cache-read, cache-write and output tokens, plus the model. The worker reads these from the same usage events the existing widget already reads, so there is one source of truth. Command nodes record no usage. Completions written before this change stay valid and report usage as unavailable, never zero. This ticket also takes the single SQLite bump of P2 and creates the empty, append-only outcome table that ticket 04 will write, so schema churn is paid once. See the Persisted extensions and Batching decisions in the [P2 spec](../../factory-alignment/spec-p2.md).

**Blocked by:** The P0 build must be merged.

**Status:** ready-for-agent

- [ ] `WorkerCompletion` gains an optional `usage` field in exactly one version bump (v10), holding input, cache-read, cache-write and output tokens and the model per attempt. v9 and older completions still parse and are treated as valid.
- [ ] The worker records usage for agent nodes from the same events the widget reads; the widget and the worker do not each carry their own parsing of those events.
- [ ] Command nodes record no usage, and a reader can tell "command node, none by design" from "older completion, unavailable".
- [ ] A completion written before the bump reports usage as unavailable and never as zero, through every reader that exposes usage.
- [ ] No currency cost, price table or derived money figure is stored or computed.
- [ ] The SQLite store takes exactly one version bump (v14) in this ticket, creating an append-only outcome table. Existing stores migrate forward without data loss, and nothing reads or writes the table yet.
- [ ] No other P2 ticket is permitted to add a `WorkerCompletion` or SQLite version bump; this is stated in the ticket's code comments or docs where the version constants live.
- [ ] No new dispatcher tool, no new `factory_inspect` action, and the serialized dispatcher tool schemas gain zero bytes against the existing ceiling.
- [ ] Tests: a completion carries usage going forward; a command node records none; a v9 completion reads as usage-unavailable and never zero; a v13 store migrates to v14 with data intact; the tools-budget test still passes.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/factory-guide.md` is updated where this ticket changes it (completion format, store version), and stale claims are removed.
