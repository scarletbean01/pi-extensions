# 03: Show why a launch failed

**What to build:** a **Launch attempt** that fails appears as an **Attention item** carrying the real cause, so that it never looks like a busy factory. The item says what happens next: the retry command when the operator must act, or that an automatic **Restart** is pending. See `../spec.md`, user stories 18 to 21.

Today an attempt proven not released has its cause replaced by a generic non-release message and raises no attention.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] A launch made to fail through the fake `hc` raises an attention item in `status` and `monitor`, with the underlying error text, bounded and scrubbed.
- [ ] When manual retry is what comes next, the item shows the `pi-factory retry` command with its IDs filled in, and running it relaunches the input.
- [ ] When a restart is pending, the item says so and shows no retry command.
- [ ] The item goes away once a later attempt for that input launches.
- [ ] The non-release proof that permits retry and restart is no weaker than before, and existing tests of it still pass.
- [ ] `status --json` carries the same facts.
