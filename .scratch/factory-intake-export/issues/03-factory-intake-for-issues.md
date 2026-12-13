# 03: `/factory intake` for GitHub issues, end to end

**What to build:** An operator can take a GitHub issue into a factory without copying text. `/factory intake <factory-id> <issue-ref>` fetches the issue, builds a brief with a provenance header and the verbatim, untrusted-marked body, derives a content-addressed reference, and opens the existing plain-text editor prefilled so the human can trim, edit and confirm. Confirming goes through the same atomic admission as `/factory submit`; cancelling records nothing. See Intake brief and Submission reference in the [spec](../../graph-evolution/spec-factory-intake-export.md) and [docs/factory-submission.md](../../../docs/factory-submission.md).

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] The command is available only in an interactive managing session and is blocked in Bootstrap worker sessions; no model-facing tool is added and `factory_inspect` stays read-only.
- [ ] The brief starts with a provenance header (provider, repository, item kind and number, URL, content digest, fetch time), then title, body and label names verbatim, with the body marked as untrusted external text; acceptance criteria are never extracted, rewritten or summarized.
- [ ] The reference is `gh:<repo_id>:issue:<id>:<digest>` (digest over canonical title, body, labels), within the 256-byte limit; unchanged content yields the same reference.
- [ ] Re-running intake on unchanged content returns the original receipt without consuming queue capacity; an edited issue yields a new reference and a new queued input.
- [ ] An item that exceeds the 16 KiB brief limit is shown in the prefilled editor for the human to trim and is never truncated silently; the human can edit any part of the brief before confirming.
- [ ] Cancelling the editor records nothing; a fetch failure fails with a clear error and records nothing; mentions inside the body stay literal text.
- [ ] Intake uses the read-only token only, never exposed to agents or delegates, and tokens never appear in briefs, records or messages.
- [ ] Admission reuses the existing atomic path: manager fencing, queue capacity, definition binding and retry precedence are unchanged.
- [ ] Tests via the fake provider: first intake, unchanged re-intake, edited issue, oversized issue, cancel, fetch failure, worker-session refusal, token scrubbing. Prior art: the existing submission and discard tests.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `docs/factory-submission.md` is updated where this ticket changes it, and stale claims are removed.
