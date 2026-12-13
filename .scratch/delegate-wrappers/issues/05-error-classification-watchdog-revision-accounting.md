# 05: Error classification, inactivity watchdog and revision accounting

**What to build:** Infrastructure trouble never burns a revision, and a hung harness never blocks a run. Authentication, network, rate-limit, configuration and stall problems settle as `failure` and spend zero revisions. A schema-valid result that rejects the work is a `reject` and spends a revision, like a Pi reviewer. An inactivity watchdog and the attempt deadline bound every delegate. See Hangs and classification in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 03

**Status:** blocked — the required closed enum conflicts with the existing unmodified test expecting the raw `authentication` label. The new canonical label is `auth`; resolving the test conflict requires permission to update that expectation.

- [x] Success subtype with an error flag fails — covered both with and without a reported error class.
- [x] A failed terminal turn on exit zero fails with `protocol` evidence.
- [x] Auth, network, rate-limit and configuration failures carry canonical evidence and reserve zero revisions in the real review loop.
- [x] Schema-valid rejection delivers feedback and reserves one revision; invalid output or verdict fails and reserves none.
- [x] `inactivity_s` defaults to 600 seconds; a silent fake with a one-second override stalls, and a streaming loop stops at the attempt deadline.
- [x] A blocked prompt records `stall` with a readable transcript reference in `delegate_evidence` v1.
- [x] Exit disagreement is tested both ways, including a successful terminal result with exit 127 (not mistaken for a gate error).
- [x] The fake harness covers all eight scenarios; the gate separately reports a missing executable as `configuration`.
- [x] `bootstrap/README.md`, `bootstrap/HOST.md`, and ADR 0015 describe classification, watchdogs and revision spend.
