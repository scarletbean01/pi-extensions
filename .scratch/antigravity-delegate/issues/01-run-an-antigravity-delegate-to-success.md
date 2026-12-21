# 01: Run an Antigravity delegate to success

**What to build:** A plan with a **Delegate node** declaring `harness: "antigravity"` plans, runs headless against a fake `agy` on `PATH`, and settles `success`. This is the tracer bullet: it registers the third **Harness adapter** and carries one Node all the way through planning, launch, stream parsing, evidence and **Settlement**. Resume and decision verdicts are declared off until tickets 04 and 05 verify them against the real CLI. See the [spec](../spec.md) (Implementation Decisions: Harness identity, Credentials and preflight, No shared server, Stream parsing, Usage normalization).

Registration touches every place that names the available harnesses (harness union, static capability registry, generic harness registry, and the "must be …" validation messages) so a fourth harness stays an additive change. The shared Node runner and planner gain no harness-name switch.

**Blocked by:** None (can start immediately)

**Status:** done — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22 against code, docs and tests

- [x] `harness: "antigravity"` is accepted by delegate config normalization and by the generic harness registry; an unknown harness is rejected with a message that lists every registered harness.
- [x] The adapter never spawns, signals or reaps a process, and the shared runner and planner need no change beyond harness lists (any needed runner change is recorded as a finding in this ticket's evidence).
- [x] Capabilities are declared statically: `headless_process`, `stdout_stream`, `steering_notes`, `direct_coms_handoff`, `token_telemetry`, `direction_requests: false`, `bounded_local`; `native_schema_output`, `decision_verdicts` and `resumable_session` are off until their tickets pass.
- [x] Planning preflight, run before attempt reservation or spend, fails with `[configuration]` when `agy` is not on `PATH`, when `agy --version` is below 1.6.1, when `agy login --status` exits non-zero, and when `HOME` is undefined (a distinct message). It never reads, copies or hashes a credential file.
- [x] `effort` is validated against `none`, `low`, `medium`, `high`, `xhigh` and `max`; `model` is passed through verbatim.
- [x] The delegate is launched in print mode with `stream-json` output, always with the shared server disabled (not configurable), with stdin closed, and with an environment of `PATH` and `HOME` only (`GEMINI_API_KEY` and other variables are not copied).
- [x] The brief, constraints and peer context are rendered inline into one prompt; task-input, upstream-index and artifact digests are verified before the exec gate releases.
- [x] A terminal `SUCCESS` result with exit code 0 settles `success`; an exit code of 0 alone never does.
- [x] Delegate evidence records harness `antigravity`, CLI version, conversation ID, transcript path and SHA-256, normalized usage (`cache_write_tokens` is `null`, unreported fields are `null`), the configured model and the permission posture. `v12` manifest and `delegate_evidence` v1 shapes are unchanged.
- [x] Real `agy` streams captured during this ticket become the first fixtures. A controlled run settles whether `input_tokens` already excludes cached tokens and whether `output_tokens` includes thinking tokens, and the result is documented.
- [x] The shared end-to-end delegate test gains `antigravity` as a third harness with a fake `agy`; pure adapter fixture tests cover stream parsing, usage normalization and null handling.
- [x] Preflight and config cases are covered in the existing delegate planning tests.
