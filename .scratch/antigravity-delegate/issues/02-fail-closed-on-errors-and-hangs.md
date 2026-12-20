# 02: Fail closed on errors and hangs

**What to build:** An Antigravity delegate that hits an authentication, rate-limit, network or configuration failure, produces a malformed or truncated stream, or goes silent, settles as a `failure` with the right error class and zero revisions spent, never as success. See the [spec](../spec.md) (Implementation Decisions: Stream parsing and outcome; User Stories 28-34).

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Real failure shapes for authentication, rate limit, network and configuration errors are captured from the real CLI where it can be done safely (for example offline or invalid-model probes) and pinned as fixtures; shapes that cannot be captured are written down as unverified, not invented.
- [ ] Authentication, network, rate-limit and configuration failures settle `failure` with the matching `delegate_evidence.error_class` and zero revisions spent.
- [ ] An unrecognised terminal `status`, a missing terminal event, and an invalid or unparseable result settle as a `protocol` failure.
- [ ] A non-zero exit code never settles `success`, including after a clean terminal event; a failure event followed by exit 0 does not settle success either.
- [ ] A missing executable at launch is reported as `configuration` by the exec gate, not inferred from an exit code.
- [ ] With stdin closed, a silent harness or one stuck at an unexpected prompt is stopped by the inactivity watchdog (default 600 seconds, configurable through `inactivity_s`) and settles `failure` with stall evidence and zero revisions spent.
- [ ] An attempt deadline, when set, also stops a harness that is still emitting events and settles with the `deadline` error class.
- [ ] End-to-end tests cover each outcome with a fake `agy`, and pure fixture tests cover classification from recorded streams.
