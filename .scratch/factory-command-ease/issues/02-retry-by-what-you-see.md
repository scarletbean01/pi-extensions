# 02: Retry a launch by what you see

Spec: `../spec.md` (stories 8-10, 13, 45, 46)

**What to build:** `retry` takes the same input forms as `discard`. When a person will see the confirmation, the launch attempt may be left out and the latest retryable one is used. `/factory retry` behaves the same.

**Blocked by:** 01 (Discard an input by what you see)

**Status:** ready-for-agent

- [ ] Every input form accepted by `discard` works with `retry`, with the same ambiguity and no-match behaviour
- [ ] Without an attempt ID, on screen, the latest retryable attempt is used and named in the confirmation
- [ ] With `--yes`, the exact input and the attempt ID are both required
- [ ] An input with nothing to retry says why
- [ ] Help text and the operating guide are updated
