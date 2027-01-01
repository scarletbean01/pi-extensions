# 04: Chooser for retry and respond

Spec: `../spec.md` (stories 25-28)

**What to build:** `retry` without a factory or input offers the failed launches that can be retried. `respond` without a factory or request offers pending Direction requests, then the request's choices, then guidance or a replacement brief file.

**Blocked by:** 02 (Retry a launch by what you see), 03 (Arrow-key chooser for discard)

**Status:** ready-for-agent

- [ ] `retry` lists only retryable failed launches, and the pick is confirmed as usual
- [ ] `respond` lists pending requests; without a choice it offers the request's choices, then asks for guidance
- [ ] Retrying an exhausted review loop asks for the replacement brief file
- [ ] Without a terminal both fail with usage text as today
- [ ] `run`'s own Direction question is unchanged
- [ ] Help text is updated
