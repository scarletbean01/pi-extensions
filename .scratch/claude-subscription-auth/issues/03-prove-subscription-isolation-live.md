# 03: Prove subscription isolation live

**What to build:** An opt-in live test that runs a Claude delegate on the operator's real subscription login and proves two things the offline tests cannot: no API key was the credential source, and the explicit flags really replace the isolation `--bare` gave. It also settles the two assumptions that gate the default flip. See the [spec](../spec.md) (Testing Decisions: Live check; Further Notes: assumption to verify early; User Stories 32-33).

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] The live test is opt-in, gated by its own environment flag like the existing Claude live test, and skipped otherwise.
- [ ] With `ANTHROPIC_API_KEY` exported in the test process, a `subscription` node still runs, and the stream's init event reports no API-key credential source.
- [ ] A CLAUDE.md placed in the working directory and a hook declared in a user-level settings file do not reach the session.
- [ ] It is confirmed, and recorded, that Claude Code 2.1.353 or later has no flag outside `--bare` that forces API-key use, and that the init event exposes the credential source. If either is false, the ticket records what the spec's assumption became and what replaces it.
- [ ] The isolation flag set from ticket 02 is adjusted to whatever the live run shows is necessary and sufficient, and the final set is pinned in the adapter's tests.
- [ ] The test spends only a small, bounded prompt and does not read, copy or hash credential files.
