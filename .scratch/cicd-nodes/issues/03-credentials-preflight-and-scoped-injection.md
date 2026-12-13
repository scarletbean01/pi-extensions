# 03: Credentials, preflight and per-node scope injection

**What to build:** A CI/CD node gets exactly the credential scope it declares and nothing more, and a bad token fails clearly before any attempt is spent. The operator supplies GitHub App installation tokens through named environment variables, one read-only and one write; the runner injects only the variant a node declares; preflight verifies the token and its permissions; tokens are scrubbed from every transcript and evidence file. See Credentials in the [spec](../../graph-evolution/spec-cicd-nodes.md) and [ADR 0016](../../../docs/adr/0016-provider-adapters-and-gated-external-mutations-for-cicd-nodes.md).

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] Two environment variables (read-only and write token) are named and documented; revision 1 does not mint tokens.
- [ ] Each node declares its needed scope; the runner injects only that variant, so a `ci_checks` node never holds the write token (tested against the fake).
- [ ] Pi agents and Delegate nodes never receive these variables; a test builds a mixed graph and asserts the environments.
- [ ] Preflight verifies reachability, token validity and required permissions before the first attempt; a missing or insufficient permission is a configuration `failure` with zero revisions spent and a named error class.
- [ ] Tokens are scrubbed from transcripts, evidence, reports and error messages; a test plants a token and greps all outputs.
- [ ] Ambient `gh` authentication is never an input; the node works with `gh` absent.
- [ ] Tests via the fake provider: valid token, expired token, missing permission, read node with the write variable absent.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md` and `docs/` is updated where this ticket changes it, and stale claims are removed.
