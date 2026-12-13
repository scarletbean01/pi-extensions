# 08: Claude Code adapter

**What to build:** A plan can run a delegate on Claude Code. The adapter is a pure module: static capabilities, preflight (binary, version, credential availability), invocation construction (print mode with structured streaming output, schema-enforced results, posture-mapped permission flags), incremental stream parsing, and final classification with normalized usage. It supports session resume with the system prompt pinned across resumes, and native schema-enforced output so it can back a **Decision node**. See Harness adapter contract in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 04, 05, 06, 07

**Status:** ready-for-agent

- [ ] The adapter never spawns, signals or reaps processes; all lifecycle lives in the shared runner.
- [ ] Capabilities declared: `completion_channel: stdout_stream`, native schema output (Decision node allowed), session resume, steering between attempts, no direction requests.
- [ ] Preflight fails clearly (as a configuration `failure`) on missing binary, unsupported version or missing credentials, before any attempt is spent.
- [ ] The scoped posture maps to read-only/workspace-write or tool allowlist controls; bypass uses the harness's permission-bypass option; no raw args can be injected from the dispatcher.
- [ ] Usage is normalized so input is stored as uncached input and cached/cache-write/output are separate; fields Claude does not emit are null; the model is read from the stream, else the configured model marked configured.
- [ ] A delegate used as a Decision node emits `approve`/`reject` via schema-enforced output; non-schema-valid verdicts are failures, never guessed.
- [ ] Resume reuses the session identifier and pins the recorded system prompt (snapshot setting) so cache stability is preserved.
- [ ] Pure fixture tests of recorded event streams cover success, error-flag-on-success, failed turn, auth failure, rate limit, and usage normalization and null handling.
- [ ] An opt-in live smoke test (gated on the binary being present and authenticated, skipped otherwise) runs one minimal task end to end, resume, and checks observed usage fields; the default suite and CI need no network, credentials or real binary.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
