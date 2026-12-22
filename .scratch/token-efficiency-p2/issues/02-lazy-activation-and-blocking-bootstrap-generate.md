# 02: Cache-safe lazy tool activation and blocking `bootstrap_generate` (`wait_ms`)

**What to build:** Fix startup local-run discovery so `cleaned` local runs do not activate run-management tools on idle sessions, activate the four run-management tools on the first `bootstrap_generate` call (including `dry_run: true`) to keep `payload.tools` invariant across `dry_run` → launch → wait, and support optional `wait_ms` and `auto_report` directly on `bootstrap_generate` using the shared wait-and-report flow.

Spec: `../spec.md` (User Stories 1–5, 19–20; Implementation Decisions: Sections 1 and 5; Testing Decisions: Seam 1).

**Blocked by:** 01 (`01: Clean dispatcher status, report, and dry-run plan formatting`)

**Status:** done

- [x] Startup open-run discovery ignores `cleaned` local manifests returned by `listLocalOnly` so idle sessions in directories with historical cleaned runs keep only `bootstrap_generate` active, while open/uncleaned local runs still activate run-management tools at startup.
- [x] Executing `bootstrap_generate`—including `dry_run: true`—activates `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, and `bootstrap_cleanup` before returning so subsequent `{ plan_id }` launch and wait turns do not change the active tool schema list (updating the existing dry-run active-tool test assertion).
- [x] `bootstrap_generate` accepts optional `wait_ms` (`0` to `MAX_WAIT_MS`) and `auto_report`, and rejects combining `wait_ms` (`!== undefined`) with `dry_run: true`.
- [x] When `wait_ms > 0` and launch succeeds (`status: "applied"`), `bootstrap_generate` blocks via the shared wait-and-report helper with `auto_report` defaulting to `true`, marks the run terminal-observed to suppress redundant background follow-ups, and omits the `"Next: bootstrap_status with wait_ms..."` guidance.
- [x] When launch fails before release (`status: "error"`), or when `wait_ms` is omitted/`0`, `bootstrap_generate` returns immediately without waiting or auto-reporting (and keeps `"Next: bootstrap_status..."` guidance on immediate launch).
- [x] Dispatcher tool and activation test suites (both unit and runtime activation) verify every transition, conflict error, and blocking launch outcome.

## Verification (2026-12-22)

Implementation was already on `main`; each criterion was re-checked against current code and tests.

1. `bootstrap.ts` startup discovery filters `listLocalOnly` with `status !== "cleaned"`; `dispatcher-activation.test.ts` "reload keeps lifecycle tools for a valid local-only run, but not cleaned or invalid local manifests" and "startup ignores cleaned-only local manifests without activating run tools"; `tools.test.ts` "resumed session with only cleaned local runs drops restored run tools during resources_discover".
2. `activate(...runTools)` on the dry-run and launch paths in `bootstrap.ts`; `tools.test.ts` "dispatcher starts lean and dry_run activates run tools once..."; `runtime-dispatcher-activation.test.ts` "real Pi RPC dry_run activates run tools once and keeps active tool list invariant...". A call rejected by validation does not activate.
3-5. `tools.test.ts` "bootstrap_generate supports wait_ms and auto_report, rejects dry_run with wait_ms, and skips waiting on launch failure", "bootstrap_generate preserves task_id on post-launch wait error..." and "waited bootstrap_generate strictly suppresses duplicate cleanup triggerTurn...".
6. The suites above pass in the full run recorded in ticket 05.
