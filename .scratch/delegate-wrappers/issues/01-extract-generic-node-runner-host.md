# 01: Extract the generic Node runner host; command node becomes its first adapter

**What to build:** Prefactor. Pull the lifecycle-independent parts of the existing command-node runner (spawning, bounded stdio handling, signals, Execution handle persistence, per-attempt snapshots and mechanical **Write scope**, atomic outcome claims, handoff delivery, `WorkerCompletion` writing) into a generic **Node runner** CLI host that loads a small adapter per node kind. The command node migrates onto it as the first adapter with no change in behavior or persisted format. The Pi worker's lifecycle loop is NOT merged into this host. See Foundation in the [spec](../../graph-evolution/spec-delegate-wrappers.md) and [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md).

**Blocked by:** None (can start immediately), once the factory-alignment P0 build and the P2 v10/v14 bumps are merged.

**Status:** ready-for-agent

- [ ] A generic runner host exists that loads an adapter by node kind; the command node is the only adapter and goes through it.
- [ ] Runners declare static capabilities (launch mode, local-checkout access, loop revision mode, Steering-note support, Direction-request support, token telemetry, decision verdicts, external effects); the command adapter declares its current behavior and nothing else consults the kind name for these decisions.
- [ ] No behavior change: the existing command-node, cancellation, settlement and fixture-chain tests pass unmodified, and persisted manifests/completions for command nodes are byte-compatible with before.
- [ ] No new `WorkerCompletion` or SQLite version bump, and no new dispatcher tool; serialized dispatcher tool schemas gain zero bytes.
- [ ] The Pi worker lifecycle loop is untouched.
- [ ] Strict type-check passes against the zero-diagnostic baseline.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
