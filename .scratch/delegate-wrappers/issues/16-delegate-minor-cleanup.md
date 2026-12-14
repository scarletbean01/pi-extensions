# 16: Delegate minor cleanup (N-c, m1, a2)

**What to build:** Resolve the three remaining non-blocking minor/nit items recorded across `dw-04`, `dw-05`, and `dw-08` reviews:

1. **`dw-08` round-3 `N-c` (cosmetic duplicate artifacts):** In `bootstrap/delegate-claude.ts`, `mergeArtifacts` deduplicates on the raw `path` string, so discovered `out.txt` and model-declared `./out.txt` produce both entries. Normalize paths with `resolve` against `project_cwd` before deduplicating (matching `bootstrap/delegate-codex.ts`).
2. **`dw-04` `m1` (prompt hint wording):** Delegate prompts currently reuse Pi-agent hints that mention `bootstrap_read_input`, even though delegates have no bridge tools and read session-directory files directly. Add a delegate formatter hint variant that omits Pi tool names.
3. **`dw-05` `a2` (broken-shebang classification):** The exec gate probe misses broken-shebang executables, so they classify as `protocol` rather than `configuration` (currently documented as a caveat in `bootstrap/HOST.md`). Decide whether to probe shebang targets in the gate or keep the documented boundary.

**References:**
- `dw-08` round-3 review: `reports/dw-08/review-round3.md` (`N-c`)
- `dw-04` review: `reports/dw-04/review.md` (`m1`)
- `dw-05` review: `reports/dw-05/review.md` (`a2`)

**Blocked by:** None (independent cleanup after `dw-12`).

**Status:** ready-for-agent

## Acceptance criteria

- [ ] `mergeArtifacts` in `bootstrap/delegate-claude.ts` deduplicates normalized paths (`out.txt` vs `./out.txt`) with a regression test.
- [ ] Delegate prompt rendering no longer suggests calling `bootstrap_read_input`, with a regression test.
- [ ] Broken-shebang classification either probes and classifies as `configuration` with a test, or explicitly records the won't-fix decision and keeps `bootstrap/HOST.md` accurate.
- [ ] Focused delegate tests and strict typecheck pass with zero diagnostics.
