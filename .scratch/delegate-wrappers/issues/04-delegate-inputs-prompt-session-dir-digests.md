# 04: Delegate inputs: inline prompt, session-directory files, digest verification

**What to build:** A delegate starts with the same bounded context a Pi agent would get, and can read upstream work with its own file tools, without gaining any handoff authority. The brief, constraints and **Factory knowledge** are rendered inline into the prompt; the task input record, upstream index and upstream artifact paths are written into the session directory and named in the prompt. The runner verifies input and artifact digests before launch. The declared **Output contract** and artifact hashing apply to delegate products. See Inputs in the [spec](../../graph-evolution/spec-delegate-wrappers.md).

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] Prompt contains brief, constraints and Factory knowledge in the same bounded form a Pi agent receives.
- [ ] Task input, upstream index and upstream artifact paths are written to the session directory and referenced in the prompt.
- [ ] A tampered input or artifact (digest mismatch) prevents launch with a clear failure; the harness is never started.
- [ ] Handoff stays governed by the existing offer protocol; the delegate has read access only and no bridge tool, MCP bridge, custom shim or new dispatcher tool is added (schema bytes unchanged).
- [ ] The declared Output contract and artifact hashing apply to delegates, verified like any other node's products.
- [ ] Tests via the fake harness: prompt contents, session-directory files, digest-mismatch refusal, output-contract pass/fail.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
