# 06: Control running work

**What to build:** `stop`, `resume`, `cancel` and `retry` work from the CLI for daemon-managed factories, under the same rules as the `/factory` commands. See the [spec](../spec.md) (user stories 38-40) and ADR 0021.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] `stop` fences new submissions and launch starts, and `resume` clears the stop.
- [ ] `cancel` cancels a factory Run after confirmation, and `status` shows the result.
- [ ] `retry` retries only a launch proven never to have released, and refuses others with the reason.
- [ ] Each command leaves the same durable records as its `/factory` form.
- [ ] Each command on a factory the daemon does not manage is refused with what to do.
