# 03: Clear the remaining type baseline and include `typecheck` in `all`

**What to build:** The strict typecheck is clean for the rest of the production sources (factory, coms, the subagent widget and its entry points), and `typecheck` becomes part of `all` so one command is the full verification. See the Typecheck gate decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** 01, 02.

**Status:** ready-for-agent

- [x] The `typecheck` suite reports zero diagnostics across all configured roots, with no allowlist and no weakened strictness.
- [x] `all` runs `deterministic`, `typecheck` and `runtime`; runner tests assert the composition and that `live` stays excluded.
- [x] Default mode still reports `UNVERIFIED` and `--strict` still fails when the compiler or declarations are missing, now inside `all`.
- [ ] The deterministic and runtime suites stay green; no runtime behavior or persisted format changes.
- [x] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.

## Resolution note

Verified strict production typechecking against genuine Pi 1.8.0 declarations from `/tmp/factory-alignment-pi-typecheck-actual-1.8.0/node_modules/@earendil-works/pi-coding-agent` via `PI_BOOTSTRAP_TYPECHECK_PI_ROOT`; all configured production roots pass with zero diagnostics. No allowlist, suppression or strictness change was introduced. No persisted format changed.

Runtime-visible design judgments for review:
- `subagent-widget.ts`: clear notices use `info` instead of unsupported `success`, and required tool labels match the existing tool names; Pi 1.8 maps the unsupported success type to the same status display and the labels preserve the old fallback name. Tool results set required `details` to `undefined`, preserving the prior observable details value.
- `bootstrap.ts:619`: `view.attention ?? []` avoids a crash when a watched factory becomes unmanaged and its inspection omits `attention`; the result has no alerts when none are present.
- `factory/viewer/requests.ts`: removed the `failed` disposition branch because the parser accepts only blocked/skipped/cancelled/needs_attention, so the branch was unreachable.
- `factory/storage.ts`: SQLite row decoders reject malformed column types at the boundary, so a corrupt database row may now fail earlier with a different error message; valid rows and the persisted format are unchanged.
- `factory/editor.ts`: typed reflection preserves raw brief editing around Pi's private editor hooks; absent hooks are now skipped rather than throwing during editor construction, so older supported Pi versions degrade to their stock behavior.
The committed revision's full `all` run passed deterministic (1,935 tests), typecheck, and runtime (64 tests), in that order; live remained excluded. Runner tests cover default and strict missing-compiler and missing-declarations behavior through `all`. In this review revision, strict typecheck passed and runtime passed 64/64, including the legacy-editor degradation smoke test. The requested deterministic command was run twice; both runs had 1,934/1,935 pass, with the only failure the known cross-process wake-claim race at `pane-wake.test.ts:1044`. That runtime issue was not modified, so criterion 4 remains unticked for orchestrator review.
