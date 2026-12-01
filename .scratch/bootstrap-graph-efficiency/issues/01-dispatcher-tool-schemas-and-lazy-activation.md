# 01: Trim and lazy-activate dispatcher tool schemas

**What to build:** Shorten the tool and parameter descriptions of all 8 Bootstrap and factory tools in the dispatcher extension so they state only behavioral contracts, parameter semantics, and critical guardrails rather than repeating prose manuals. Set `defaultActive: false` on `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, and `factory_propose_constraint`, and activate them on demand via an activate-once policy (never deactivating mid-session once activated) while leaving unrelated extensions' active tools untouched.

Spec: `../spec.md` (user stories 1–8; Implementation Decisions: Track 1 — Dispatcher tool schema trimming and lazy activation; Testing Decisions: Seam 1).

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] All 8 dispatcher tool schemas (`bootstrap_generate`, `bootstrap_status`, `bootstrap_report`, `bootstrap_recover`, `bootstrap_cancel`, `bootstrap_cleanup`, `factory_inspect`, `factory_propose_constraint`) have concise, contract-focused descriptions with no behavioral loss in schema validation or parameter coverage, achieving a substantial measured reduction in serialized JSON Schema characters.
- [ ] At session start with no published software factories and no open/uncleaned run for the current working directory, only `bootstrap_generate` is active among the 8 Bootstrap/factory tools.
- [ ] At session start with at least one non-deleted software factory in the factory store, `factory_inspect` is activated automatically; running `/factory` also activates `factory_inspect`.
- [ ] At session start with an open or uncleaned run for the current working directory — or upon launching a run via `bootstrap_generate`, or running `/boot` or `/bootgraph` — `bootstrap_status`, `bootstrap_report`, `bootstrap_cancel`, and `bootstrap_cleanup` are activated automatically.
- [ ] When `bootstrap_status` observes a delivery or handoff error, `bootstrap_recover` is activated automatically.
- [ ] When `factory_inspect`, `bootstrap_status`, or `/factory` observes a finished factory run eligible for a constraint proposal, `factory_propose_constraint` is activated automatically.
- [ ] Once activated in a session, Bootstrap/factory tools are never deactivated mid-session (avoiding KV-cache ping-pong), and tools belonging to other extensions keep their active/inactive state untouched across every switch.
- [ ] A new session or reload re-evaluates initial activation cleanly from durable workspace and factory state.
- [ ] Deterministic dispatcher tests cover schema serialization sizes and every activation transition, and existing deterministic bootstrap suites pass under a bounded timeout.
