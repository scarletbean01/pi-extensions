# 17: Delegate prompts name no Pi tools, with end-to-end prompt tests

**What to build:** Finish what [16](16-delegate-minor-cleanup.md) started. Ticket 16 removed `bootstrap_read_input` from delegate prompts, but the brief that every adapter renders through `formatAuthoritativeBriefWithMeta` still names another Pi bridge tool, and the regression coverage is thin.

**Gap (from the independent review of 16):**
- `bootstrap/structured-review.ts` (`formatStructuredReviewContractInstructions`, near line 265) tells a structured-review reviewer to "call bootstrap_complete with status \"failure\" and no verdict". Delegate Decision nodes are allowed, so a delegate reviewer gets this text.
- `bootstrap/contracts.ts` (`formatBoundedRoster`, near line 319) says "coordination happens through bootstrap_complete" for non-independent collaboration modes.
- `bootstrap/delegate-claude.test.ts` covers only the multi-predecessor truncation note, calling `formatPeerDataSection` directly. Not covered: the upstream-index hint, the single-predecessor and revision-feedback truncation note, the clipped structured-review preview, and any prompt rendered end to end by an adapter.
- Nit: the file-mode hints say "the read-only predecessor result file" without naming the path.

**Blocked by:** None.

**Status:** done

## Acceptance criteria

- [x] Delegate prompts for the claude, codex, antigravity and stub adapters contain no `bootstrap_*` tool name, in every prompt path (brief, structured-review contract instructions, bounded roster, upstream index, truncation notes, revision feedback), while Pi-worker prompts stay byte-identical.
- [x] One test per adapter builds a real invocation prompt (a Decision node with a structured-review contract, and a non-independent collaboration mode) and asserts that it matches no `/bootstrap_[a-z_]+/`.
- [x] File-mode hints name the read-only file (path or attempt id) where that is available.
- [x] Strict typecheck and the focused delegate tests pass.
- [x] `bootstrap/README.md` and `bootstrap/HOST.md` are updated where behaviour changes.

## Verification note

- `formatStructuredReviewContractInstructions` and `formatBoundedRoster` take `{ retrievalChannel }`; with `file` they say "finish with a failure result (status "failure") and no verdict" and "coordination happens through your final result". Default (Pi) text is unchanged. All four adapters already pass `retrievalChannel: "file"` to the brief.
- Predecessor truncation hints in file mode now name the predecessor result file path. The task-input hint stays generic because the brief already prints "Full immutable task input: <path>" and `factory-knowledge.test.ts` pins that wording; the structured-review preview names the attempt id.
- Red-first: four new tests (claude, codex, antigravity, stub; Decision node with structured review, collaborative mode, roster) failed before the source change and pass after.
- Pi bytes: rendered brief, roster and structured-review instructions for a Pi collaborative Decision config are identical on main and this branch (`cmp`).
- Focused tests: 286 pass, 0 fail. Strict typecheck PASS, no diagnostics.

## Review follow-up (2026-12-22)

- Independent review: 48 scenarios on all four adapters render zero `bootstrap_*` names; 48 Pi outputs are byte-identical to main; the ADR 0005 prompt and benchmark tests pass.
- Finding fixed: the structured-review failure instruction said to return `status "failure"`, which no delegate decision schema allows. It now says to stop without returning a verdict (recorded as a failure). Planning rejects structured review for delegate runners (`decisions.ts`, `planning.ts`), so that text is defensive and unreachable today; README and HOST.md say so.
- Known gap: the new per-adapter tests cover the roster and structured-review wording only, not the upstream-index hint or the truncation notes. The leak sweep of those paths ran in the review harness, not in the repo.
