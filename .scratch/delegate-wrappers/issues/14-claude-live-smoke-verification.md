# 14: Claude Code authenticated live smoke verification

**What to build:** Execute the opt-in live authenticated Claude Code smoke test (`PI_BOOTSTRAP_LIVE_CLAUDE_TEST=1`) in an authorized environment and record observed behavior for `bootstrap/delegate-claude.ts`.

**Gap:** [dw-08](08-claude-code-adapter.md) is closed on offline implementation and Opus round-3 review (`reports/dw-08/review-round3.md`), which noted three unverified live items:
- The live authenticated smoke test (`bootstrap/delegate-claude-live.test.ts`: two attempts with resume and observed usage) has never been executed.
- CLI argument-parsing probe covered only `--append-system-prompt` with leading-dash values on local `2.1.346`.
- Bedrock default-chain runtime behavior has not been checked against a real AWS account.

Codex CLI live verification is **not** duplicated here; it is recorded in [dw-09](09-codex-cli-adapter.md) (`Status: done`, with resumed `sandbox_mode`, per-turn vs cumulative usage, live strict-schema server acceptance, retry sequencing, and `cli_version` explicitly unverified).

**Blocked by:** User authorization for a controlled live authenticated Claude Code run (potential API/account cost).

**Status:** closed by owner decision 2026-12-22 with exceptions, NOT verified: the API-key live smoke (`PI_BOOTSTRAP_LIVE_CLAUDE_TEST=1`: resume, observed usage fields, the `--bare` flag set, Bedrock) never ran because no `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or cloud-provider credentials exist on this machine. The subscription-isolation live test passed on claude 2.1.353. The test stays in the repo, off by default; run it whenever credentials are available.

## Acceptance criteria

- [ ] Run `PI_BOOTSTRAP_LIVE_CLAUDE_TEST=1 timeout 300 node --test bootstrap/delegate-claude-live.test.ts` with authorized credentials and record observed CLI version, minimal success, resume behavior, and usage fields (uncached input, cached, cache-write, output, model provenance).
- [ ] Confirm `--bare` + `--restricted` + `--strict-mcp-config` + `--add-dir <session_dir>` behave as documented against the live Claude CLI build.
- [ ] Record any mismatches as concrete adapter/doc fixes or follow-up tickets; leave `PI_BOOTSTRAP_LIVE_CLAUDE_TEST` off by default in CI and the deterministic suite.
- [ ] Update [traceability-matrix.md](../traceability-matrix.md) row 59 and release notes once observed.
