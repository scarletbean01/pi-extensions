# 03: Tracer: a stub-adapter delegate runs headless end to end

**What to build:** A delegate node backed by a stub adapter and a scripted fake harness binary runs from plan to settled completion with no Host pane. Its outcome comes from the terminal event in the stream, the full event stream lands in a transcript file with a recorded digest, and the completion carries a versioned `delegate_evidence` summary in a feature-triggered `v12` envelope. This is the primary seam every later ticket tests through. See Launch mode, Evidence and persisted schema, and Testing Decisions in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 01, 02

**Status:** done

- [x] `headless_process`: the all-delegate launch test rejects any Host contact and verifies readiness and completion from durable records.
- [x] `bootstrap/test-support/fake-delegate-harness` emits scripted events and can hang, wait for stdin, or emit malformed results.
- [x] A fake waiting for stdin EOF finishes successfully.
- [x] The fake observes declared auth, disabled Git prompting, and no ambient token or arbitrary environment variables.
- [x] At harness entry, the fake reads the already-published identity-bound handle for its PID.
- [x] The oversized multi-turn fixture compares exact transcript bytes and digest; the revision fixture verifies distinct attempt paths, and CLI regressions reject symlinked transcript parents and confirm a replaced transcript cannot produce a successful completion or digest.
- [x] Both exit-code disagreements are covered: terminal success/nonzero exit and failed, malformed or missing terminal result/zero exit. An explicit terminal authentication error also fails even if the event claims success.
- [x] The manifest and completion advertise active runner kinds and v1 delegate evidence; the tracer asserts the persisted evidence fields, null usage and configured model fallback. The CLI checks that a task `deadline` and an inactivity `stall` produce distinct evidence.
- [x] Unknown manifest/completion extension versions and payload versions are rejected; legacy completion still reads, and non-delegate tests continue to use existing formats. No Factory store bump.
- [x] The stub declares `stdout_stream` and its terminal event controls completion.
- [x] Tests assert observable artifacts, runner process outcome, Host contact, and persisted completion only, not adapter parsing steps.
- [x] `bootstrap/README.md`, `bootstrap/HOST.md`, `GRAPH-SPEC.md`, and ADR 0015 describe the runtime tracer and `v12` evidence.

### Addendum

- [x] The plan accepts `inactivity_s` at 2,147,483 seconds and rejects 2,147,484; the README documents the Node timer bound.
- [x] Steering readiness probes require a steering-capable runner with `host_ipc`; the headless stub uses `stdout_stream` and is not probed.
- [x] Direction requests and delegate launch mode use runner capabilities; the command Host launcher and validation errors are unchanged.
- [x] Missing config source defaults to dispatcher restrictions; explicitly trusted plan files and persisted worker configs retain plan-only settings.
