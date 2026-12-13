# 03: Tracer: a stub-adapter delegate runs headless end to end

**What to build:** A delegate node backed by a stub adapter and a scripted fake harness binary runs from plan to settled completion with no Host pane. Its outcome comes from the terminal event in the stream, the full event stream lands in a transcript file with a recorded digest, and the completion carries a versioned `delegate_evidence` summary in a feature-triggered `v12` envelope. This is the primary seam every later ticket tests through. See Launch mode, Evidence and persisted schema, and Testing Decisions in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] The runner seam gains a `headless_process` launch mode; no Host pane is opened and liveness is still decided from durable records, never Host state.
- [ ] A scripted fake harness binary (on the executable path in tests) emits scripted event streams and can misbehave on demand; it lives in the test support directory.
- [ ] Standard input is closed for the harness; a fake that waits for end-of-input does not hang.
- [ ] Environment is the base allowlist plus only the adapter's declared authentication variables; known token variables are scrubbed and interactive git prompting is disabled.
- [ ] The delegate's Execution handle is persisted before the harness starts.
- [ ] Each attempt writes the full event stream to a transcript file in the attempt directory with no output-capture cap (an oversized multi-turn stream is not truncated) and records its digest.
- [ ] Outcome is derived from the terminal event, never from the exit code alone.
- [ ] `v12` manifest/completion envelope lists active runner kinds and extension sub-versions and carries `delegate_evidence` sub-version 1: harness, CLI version, session identifier, transcript path and digest, normalized usage (uncached input, cached input, cache-write, output tokens, model; unknown fields null; model not reported recorded as the configured model and marked configured), error class, permission posture.
- [ ] Readers fail closed on unknown extension sub-versions; runs at older versions load unchanged; the factory store takes no bump; `v12` is only written when a delegate is active.
- [ ] Every `completion_channel` declaration is `stdout_stream` for the stub.
- [ ] Tests assert externally observable behavior only (attempt directory, `WorkerCompletion`, Execution handle, exit behavior).
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it (completion format, launch mode), and stale claims are removed.
