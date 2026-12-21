# 05: Resume revisions and the live smoke

**What to build:** An Antigravity delegate can run a revision with `revision: "resume"`, continuing the previous attempt's `agy` conversation, and the shared graph resume smoke flow runs for it both offline against a fake `agy` and, when opted in, against the real CLI. See the [spec](../spec.md) (Implementation Decisions: Revisions; Testing Decisions: Gated live smoke; User Stories 40-43, 61).

**Blocked by:** 01, 02

**Status:** done — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22 against code, docs and tests

- [x] `revision: "fresh"` stays the default and carries rejection feedback and bounded attempt history in the prompt without resuming.
- [x] `revision: "resume"` reuses the conversation ID recorded in the prior attempt's evidence and records `resumed_from_session_id`; planning rejects `resume` while the capability is off.
- [x] The shared smoke flow (a real `command` decision gate rejecting the first attempt and approving the second, with dotted attempt keys only) runs identically in an offline fake-`agy` test and in an opt-in live test, shaped like the Codex live smoke.
- [x] The live test runs only when its opt-in flag is set, `agy` is installed and `agy login --status` passes; otherwise it skips with a reason. It is off by default in CI and in the deterministic suite.
- [x] A passing live run records resume behaviour, whether the system prompt stays pinned across a resume, usage per turn, and stdin-EOF behaviour, and any mismatch becomes an adapter fix or a follow-up ticket.
- [x] `resumable_session` is declared true only after the live run passes; until then planning rejects `resume` with `[resumable_session]`.
- [x] No transcript or login contents are exposed by the test, and no `agy` process remains after it finishes.
