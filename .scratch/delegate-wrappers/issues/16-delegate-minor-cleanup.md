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

**Status:** done

## Acceptance criteria

- [x] `mergeArtifacts` in `bootstrap/delegate-claude.ts` deduplicates normalized paths (`out.txt` vs `./out.txt`) with a regression test.
- [x] Delegate prompt rendering no longer suggests calling `bootstrap_read_input`, with a regression test.
- [x] Broken-shebang classification either probes and classifies as `configuration` with a test, or explicitly records the won't-fix decision and keeps `bootstrap/HOST.md` accurate.
- [x] Focused delegate tests and strict typecheck pass with zero diagnostics.

## Verification note

- Item 1: `mergeArtifacts` in `delegate-claude.ts` now normalizes with `resolve(project_cwd, path)`; regression test "path normalization" in `delegate-claude.test.ts` (red before, green after).
- Item 2: `formatPeerDataSection` (and the structured-review preview clip) accept `retrievalChannel: "file"`; all four delegate adapters (claude, codex, antigravity, stub) pass it, so upstream-index, predecessor-truncation and preview-clip hints name read-only session files instead of `bootstrap_read_input`. Regression test "never suggest bootstrap_read_input" (red before, green after).
- Item 3: won't-fix recorded. Probing shebang targets in the exec gate is not cheap or safe (interpreter resolution, `env` indirection); broken shebangs keep classifying as `protocol`, and `bootstrap/HOST.md` states this explicitly.
- `node --test bootstrap/delegate-*.test.ts bootstrap/docs.test.ts bootstrap/briefs-contracts.test.ts bootstrap/structured-review.test.ts`: 281 pass, 0 fail.
- `PI_BOOTSTRAP_TYPECHECK_PI_ROOT=~/.cache/delegate-wrappers-work/typecheck-pi/node_modules/@earendil-works/pi-coding-agent node bootstrap/run-tests.ts typecheck`: PASS, no diagnostics (Pi 1.8.0, TypeScript 6.0.3), run by the orchestrator and the reviewer on 2026-12-22. The default `/usr/lib/pi` has no TypeScript declarations, so the variable is required.
- Independent review: no blockers. `bootstrap_complete` is still named in two brief strings and regression coverage is partial; both moved to [17](17-delegate-prompts-name-no-pi-tools.md).
