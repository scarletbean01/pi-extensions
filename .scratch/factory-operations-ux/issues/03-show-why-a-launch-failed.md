# 03: Show why a launch failed

**What to build:** a **Launch attempt** that fails appears as an **Attention item** carrying the real cause, so that it never looks like a busy factory. The item says what happens next: the retry command when the operator must act, or that an automatic **Restart** is pending. See `../spec.md`, user stories 18 to 21.

Today an attempt proven not released has its cause replaced by a generic non-release message and raises no attention.

**Blocked by:** None (can start immediately).

**Status:** done

- [x] A launch made to fail through the fake `hc` raises an attention item in `status` and `monitor`, with the underlying error text, bounded and scrubbed.
- [x] When manual retry is what comes next, the item shows the `pi-factory retry` command with its IDs filled in, and running it relaunches the input.
- [x] When a restart is pending, the item says so and shows no retry command.
- [x] The item goes away once a later attempt for that input launches.
- [x] The non-release proof that permits retry and restart is no weaker than before, and existing tests of it still pass.
- [x] `status --json` carries the same facts.

## Evidence

Commit `d4bc5efd6fab8d45ad4c9b73d15d2b8b0f18b342`; CLEAN review in `/home/deplague/.cache/orchestration/03-show-why-a-launch-failed-notes/review-4.md`. Sequential deterministic suite: 3152 passed, 0 failed, 5 skipped; strict typecheck and `git diff --check` passed.

## Follow-ups

Record the minor findings from reviews 1–4 in `BUGS.md` later, including the planned daemon-PID change and message-wording sensitivity. Verification used a fake `hc`, not a real `hc` core; opt-in live tests were not run.
