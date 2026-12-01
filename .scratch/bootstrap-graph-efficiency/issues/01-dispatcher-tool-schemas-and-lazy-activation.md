# 01: Trim and lazy-activate dispatcher tool schemas

**What to build:** Shorten the tool and parameter descriptions of all 8 Bootstrap and factory tools in the dispatcher extension so they state only behavioral contracts, parameter semantics, and critical guardrails rather than repeating prose manuals. Set `defaultActive: false` on `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, and `factory_propose_constraint`, and activate them on demand via an activate-once policy (never deactivating mid-session once activated) while leaving unrelated extensions' active tools untouched.

Spec: `../spec.md` (user stories 1–8; Implementation Decisions: Track 1 — Dispatcher tool schema trimming and lazy activation; Testing Decisions: Seam 1).

**Blocked by:** None (can start immediately)

**Status:** done — merged to feature/bootstrap-graph-efficiency

- [x] All 8 dispatcher tool schemas (`bootstrap_generate`, `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, `factory_propose_constraint`) have concise, contract-focused descriptions with no behavioral loss in schema validation or parameter coverage, achieving a substantial measured reduction in serialized JSON Schema characters.
- [x] At session start with no published software factories and no open/uncleaned run for the current working directory, only `bootstrap_generate` is active among the 8 Bootstrap/factory tools.
- [x] At session start with at least one non-deleted software factory in the factory store, `factory_inspect` is activated automatically; running `/factory` also activates `factory_inspect`.
- [x] At session start with an open or uncleaned run for the current working directory — or upon launching a run via `bootstrap_generate`, or running `/boot` or `/bootgraph` — `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, and `bootstrap_cleanup` are activated automatically.
- [x] When `bootstrap_status` observes a delivery or handoff error, `bootstrap_recover` is activated automatically.
- [x] When `factory_inspect`, `bootstrap_status`, or `/factory` observes a finished factory run eligible for a constraint proposal, `factory_propose_constraint` is activated automatically.
- [x] Once activated in a session, Bootstrap/factory tools are never deactivated mid-session (avoiding KV-cache ping-pong), and tools belonging to other extensions keep their active/inactive state untouched across every switch.
- [x] A new session or reload re-evaluates initial activation cleanly from durable workspace and factory state.
- [x] Deterministic dispatcher tests cover schema serialization sizes and every activation transition, and existing deterministic bootstrap suites pass under a bounded timeout.

## Verification note (merged cd41109, ticket head 3175f6a)

- Schemas: 35,215 -> ~24,137 serialized characters (-31.5%); description-stripped validation digest identical to e6e59f8.
- Review: five review rounds (pi reviewer x3, Opus medium x3); final Opus medium review of 3175f6a: PASS, no blocking findings.
- Tests: `dispatcher-activation` 14/14, `runtime-dispatcher-activation`, `tools` 58/58, `docs`, `lifecycle`, `core-acceptance`, `factory-constraint-proposals` pass; `node bootstrap/run-tests.ts deterministic`: 1,621 pass with only the 4 failures reproduced on baseline e6e59f8 (3 `hc-live-isolation` cgroup tests in an hc-hosted terminal, 1 `factory-intervention` root-promise timeout); runtime suite passes.
- AC8 (reload): stale lazy tools are removed on reload and re-evaluated from durable state. Known Pi 1.7.0 limitation, documented in `bootstrap/README.md` and `HOST.md`: removing a restored tool also drops the pending restored activation of unrelated tools registered by a *later* `resources_discover` handler of another extension.
- Startup reads only the factory list, the independent index, and local run manifests (bounded, regular-file-verified); `factory_propose_constraint` and `bootstrap_recover` activate only via `factory_inspect`/`bootstrap_status`//factory observation, and are dropped on reload until observed again.
- Open non-blocking follow-ups: `bootstrap/HOST.md:27` groups `bootstrap_recover` with `factory_propose_constraint` ("only via bootstrap_status" applies to `bootstrap_recover` alone, as README.md:183-184 says); optional shorter SQLite `busy_timeout` for the startup factory list (`factory/operations.ts:7323`, bounded at 5s).
