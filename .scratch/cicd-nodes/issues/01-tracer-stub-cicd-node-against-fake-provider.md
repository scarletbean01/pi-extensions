# 01: Tracer: a stub-adapter CI/CD node runs headless against a fake provider

**What to build:** A `cicd` node backed by a stub **Provider adapter** runs from plan to settled completion through the generic Node runner, with no Host pane, against a scripted fake of the provider's REST API and a local bare git repository. The outcome comes from parsed payloads, the **Execution handle** is persisted before the first request, and the completion carries a versioned `cicd_evidence` summary in the feature-triggered `v12` envelope. This is the primary seam every later ticket tests through. See Foundation, Launch mode, Evidence and persisted schema, and Testing Decisions in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md).

**Blocked by:** delegate-wrappers [01: Extract the generic Node runner host](../../delegate-wrappers/issues/01-extract-generic-node-runner-host.md) (shared foundation). The `v12` envelope and generic Execution handle are shared with delegate-wrappers 03: whichever ticket lands first creates them, the other reuses them.

**Status:** ready-for-agent

- [ ] `NodeKind` gains `"cicd"`; the generic runner host loads a provider adapter by kind, and a stub adapter proves the wiring.
- [ ] A scripted fake provider (a local HTTP server honoring a configurable base URL) and a local bare git repository live in the test support directory; the fake can emit scripted states and misbehave on demand.
- [ ] The runner uses the `headless_process` launch mode; no Host pane is opened and liveness is decided from durable records.
- [ ] The Execution handle is persisted before the first request.
- [ ] Outcome derives only from parsed status and conclusion payloads, never from an exit code.
- [ ] The `v12` envelope lists active runner kinds and extension sub-versions and carries `cicd_evidence` sub-version 1: provider, operation, repository id, Pinned SHA, idempotency token, remote references, last observed status and conclusion, poll count and total backoff, error class, external-effects flag; unknown fields null.
- [ ] Readers fail closed on unknown extension sub-versions; older runs load unchanged; the factory store takes no bump; `v12` is written only when a cicd node is active.
- [ ] Capabilities are declared statically and nothing switches on provider or operation names.
- [ ] No new dispatcher tool; serialized schemas gain zero bytes beyond what ticket 02 settles.
- [ ] Tests assert externally observable behavior only (attempt directory, `WorkerCompletion`, Execution handle, remote objects held by the fake).
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
