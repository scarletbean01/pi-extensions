# 02: Cache-safe lazy tool activation and blocking `bootstrap_generate` (`wait_ms`)

**What to build:** Fix startup local-run discovery so `cleaned` local runs do not activate run-management tools on idle sessions, activate the four run-management tools on the first `bootstrap_generate` call (including `dry_run: true`) to keep `payload.tools` invariant across `dry_run` → launch → wait, and support optional `wait_ms` and `auto_report` directly on `bootstrap_generate` using the shared wait-and-report flow.

Spec: `../spec.md` (User Stories 1–5, 19–20; Implementation Decisions: Sections 1 and 5; Testing Decisions: Seam 1).

**Blocked by:** 01 (`01: Clean dispatcher status, report, and dry-run plan formatting`)

**Status:** ready-for-agent

- [ ] Startup open-run discovery ignores `cleaned` local manifests returned by `listLocalOnly` so idle sessions in directories with historical cleaned runs keep only `bootstrap_generate` active, while open/uncleaned local runs still activate run-management tools at startup.
- [ ] Executing `bootstrap_generate`—including `dry_run: true`—activates `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, and `bootstrap_cleanup` before returning so subsequent `{ plan_id }` launch and wait turns do not change the active tool schema list (updating the existing dry-run active-tool test assertion).
- [ ] `bootstrap_generate` accepts optional `wait_ms` (`0` to `MAX_WAIT_MS`) and `auto_report`, and rejects combining `wait_ms` (`!== undefined`) with `dry_run: true`.
- [ ] When `wait_ms > 0` and launch succeeds (`status: "applied"`), `bootstrap_generate` blocks via the shared wait-and-report helper with `auto_report` defaulting to `true`, marks the run terminal-observed to suppress redundant background follow-ups, and omits the `"Next: bootstrap_status with wait_ms..."` guidance.
- [ ] When launch fails before release (`status: "error"`), or when `wait_ms` is omitted/`0`, `bootstrap_generate` returns immediately without waiting or auto-reporting (and keeps `"Next: bootstrap_status..."` guidance on immediate launch).
- [ ] Dispatcher tool and activation test suites (both unit and runtime activation) verify every transition, conflict error, and blocking launch outcome.
