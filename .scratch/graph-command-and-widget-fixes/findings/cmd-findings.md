# Diagnosis & Fix Plan: Standalone Graph Execution with `kind: "command"` Nodes

**Date:** 2026-12-05
**Repo:** `/home/deplague/.pi/agent/extensions` (HEAD `62c0c26`)
**Scope:** Read-only architectural diagnosis of standalone (`bootstrap_generate`, non-`/factory`) support for `kind: "command"` nodes across planning, launch, release, execution, review loops, status, reporting, cancellation, recovery, cleanup, and `/bootgraph`.

---

## 1. Executive Verdict

**Standalone `bootstrap_generate` does NOT blanket-reject `kind: "command"` nodes.** Tool schemas (`bootstrap.ts:1460-1482`), planning & staged `plan_id` (`lifecycle.ts:444-463, 1276-1331, 1722-1810`), launch & readiness (`lifecycle.ts:2528-2612, 2731-2758`), release (`command-runner.ts:1874-1890`), status / `auto_report` / `on_success` auto-cleanup (`lifecycle.ts:3639-3658, 4615-4640, 4840-4981`), cancellation (`lifecycle.ts:5318-5360, 5607-5671`), and `/bootgraph` (`graph-widget.ts:48-77`) all explicitly support standalone command nodes.

**However, standalone command-node graph execution has concrete, high-impact gaps where `command-runner.ts` diverges from `worker.ts` and from the factory-managed path (`isManagedWorker`), plus preflight/UX coupling that makes standalone command graphs fail or look unsupported:**

1. **P0 — Standalone-only crash on revision attempt 2+ (`use_learned_constraints: true`) and broken `BOOTSTRAP_TASK_INPUT_PATH` on all revisions** (`command-runner.ts:808, 1463-1468`). Factory-managed runs succeed on the same graph because `requireManagedTaskInput` reads attempt 1, while the standalone branch looks for `<instance>.2.input.json` (never written).
2. **P0 — Graph review-loop command targets omit reviewer rejection feedback from `BOOTSTRAP_PREDECESSOR_PATHS`** (`command-runner.ts:793-797, 1427-1432`). Graph-only bug (`inbound_edges` shadows `predecessor` on revision).
3. **P1 — Waiting command nodes fail to settle `blocked` when an upstream review loop exhausts/fails, ignore dispatcher-written `ownDisposition`, and falsely time out during write-ownership waits** (`command-runner.ts:1723-1782`).
4. **P1 — Command-node delivery lacks Host/pane-wake fallback, omits offer transport metadata, and drops `edge_deliveries` in chain review loops** (`command-runner.ts:1349-1378, 1850-1862`).
5. **P1 — Restarting a parked loop command node exits on attempt 1 instead of restoring latest attempt & re-parking** (`command-runner.ts:1906-1911`).
6. **P2 — Pure-command standalone runs unnecessarily require `coms.ts` on disk, couple plan fingerprints to the dispatcher's session model, and require `coms_send` in the dispatcher for `bootstrap_recover`** (`lifecycle.ts:1301, 1378, 1387`, `recovery.ts:715-716`).
7. **P2 — Discoverability & reporting gaps (`bootstrap_generate` description, `/boot` help, explicit `bootstrap_report` dropping `command_evidence`, upstream prompt labeling command nodes as `persona <id>`)** (`bootstrap.ts:1448, 1795`, `schemas.ts:3-22`, `lifecycle.ts:4615-4623`, `contracts.ts:913`).
8. **P3 — Mixed legacy `name` + command validation leak, Coms `ping`/`coms_list` dead-peer artifact, and zero live `hc`/`herdr` Host tests for command nodes** (`lifecycle.ts:415-481`, `command-runner.ts:1803-1804, 1837-1844`, `live-hc.test.ts` / `live-herdr.test.ts`).

---

## 2. Standalone Path Audit Matrix

| Standalone Path | Status | Key `file:line` Gaps |
|---|---|---|
| `dry_run` / `plan` / `stagePlan` / `formatPlan` | Mostly works; minor preflight/UX coupling | `lifecycle.ts:1301` (`coms.ts` required for pure-command); `lifecycle.ts:1378,1387` (session model in pure-command fingerprint); `lifecycle.ts:415-481` (mixed legacy `name` + command not rejected); `bootstrap.ts:1448,1795` (misleading description/help) |
| Launch & Readiness (`generate`, `generateFromPlanId`, `hc`/`herdr`) | Works in unit/subprocess tests; zero live Host tests | `bootstrap-utils.ts:366,474-512` (Node 26+ hard floor when `pi` is ELF); `command-runner.ts:1850-1862` (no `host_ref`/`pane_id` in `.ready.json`); no live `hc`/`herdr` command-node test |
| Release (`release.json`) | Works | Clean (`command-runner.ts:1874-1890`) |
| `graph` / `chain` / `team` (pure & mixed) | Broken on graph loop revisions & chain loop `edge_deliveries` | `command-runner.ts:793-797` (graph revision `BOOTSTRAP_PREDECESSOR_PATHS`); `command-runner.ts:1371` (chain review-loop omits `edge_deliveries`); `contracts.ts:913` (`persona <id>` in peer prompt) |
| Review loops (command target, intermediate, decision gate) | **Broken on standalone `use_learned_constraints: true` & on downstream loop-failure wait & on parked restart** | `command-runner.ts:1463-1468, 808`; `command-runner.ts:1751-1761`; `command-runner.ts:1906-1911` |
| `status` (`bootstrap_status`, `waitForStatus`, `autoReport`) | Works | Surfaces `command_evidence`, `.pgid.json` liveness, loop verdicts (`lifecycle.ts:3639-3658, 3687`) |
| `report` (`bootstrap_report`, explicit vs collected) | Collected works; explicit `results` drops `command_evidence` | `schemas.ts:3-22`; `lifecycle.ts:4615-4623` |
| `cancel` (pre-release, running, parked, `force_close`) | Works for command nodes; waiting command nodes lag on `propagateBlockedChain` | `command-runner.ts:1736-1781` (doesn't check `ownDisposition`) |
| `recover` (`inspect`, `retry_delivery`) | Works via Coms if dispatcher has Coms; no pane-wake from command sources & unclear skip on command destinations | `command-runner.ts:1349-1369`; `recovery.ts:715-716, 759-775`; `pane-wake.ts:569` |
| `cleanup` (full, subset, `on_success` auto-cleanup) | Works (verified in `command-node.test.ts` N2/R1); chain review loops with `on_success` affected by missing `edge_deliveries` | `command-runner.ts:1371` vs `lifecycle.ts:4774-4778` |
| `/bootgraph` & `/boot` | Renders without crashing; no visual command-node indicator; `/boot` help omits command nodes | `graph-widget.ts:60-75`; `bootstrap.ts:1795` |

---

## 3. Ranked Findings (`file:line`)

### [P0-1] Standalone revision attempts look up non-existent `<instance>.2.input.json` (crashes `use_learned_constraints: true`; corrupts `BOOTSTRAP_TASK_INPUT_PATH`)

- **Locations:**
  - `bootstrap/command-runner.ts:1463-1468` (standalone admission on inbound message / revision)
  - `bootstrap/command-runner.ts:808` (`BOOTSTRAP_TASK_INPUT_PATH` env var)
  - `bootstrap/lifecycle.ts:2593` (writes task input only once at attempt 1: `attemptKey(reviewPlan, entry.instance_id)`)
  - Contrast working paths: `bootstrap/node-admission.ts:226` (`requireManagedTaskInput`, used by factory-managed runs) and `bootstrap/worker.ts:1671-1685` (agent nodes in standalone runs) — both use `attemptKey(config.review_plan, config.instance_id)` (attempt 1).
- **Root cause:** On revision attempt `N >= 2`, `incoming.attempt_id` is `<instance>.N`, so `activeKey(incoming)` evaluates to `<instance>.N`. In the standalone branch (`!isManagedWorker(incoming)`), `command-runner.ts:1463` checks `taskInputPath(incoming.session_dir, activeKey(incoming))` instead of `attemptKey(incoming.review_plan, incoming.instance_id)`.
- **Impact:**
  - Any standalone graph or chain with a review loop containing **any** command node (command target, intermediate command, or **command decision gate**) + `use_learned_constraints: true` **hard-crashes on attempt 2** with `Command node admission failed: Missing immutable task input: .../<instance>.2.input.json`, while the identical graph succeeds under `/factory`.
  - Even with `use_learned_constraints: false`, `verifyTaskInputConstraints` is silently skipped on attempt 2+, and `BOOTSTRAP_TASK_INPUT_PATH` (`command-runner.ts:808`) points every revised command subprocess to a non-existent file.

### [P0-2] Graph review-loop command target omits reviewer feedback from `BOOTSTRAP_PREDECESSOR_PATHS`

- **Locations:**
  - `bootstrap/command-runner.ts:792-797` (`predecessorsMap` construction)
  - `bootstrap/command-runner.ts:1426-1432` (revision config update sets `predecessor: loop.reviewer`, `predecessor_attempt: currentAttempt`)
  - `bootstrap/session-store.ts:720-722` (`inboundEdgesOf` returns `entry.inbound_edges ?? (entry.predecessor ? [entry.predecessor] : [])`)
  - `bootstrap/lifecycle.ts:2539` (sets `inbound_edges: inbound[i]` on every graph node, including `[]` for roots)
- **Root cause:** `runSpawnedCommand` populates `BOOTSTRAP_PREDECESSOR_PATHS` by iterating `inboundEdgesOf(config)`. In `topology: "graph"`, `config.inbound_edges` is always an array, so `inboundEdgesOf(config)` ignores `config.predecessor` on revision attempt 2+.
- **Impact:**
  - Root command loop target (`inbound_edges: []`): `BOOTSTRAP_PREDECESSOR_PATHS` is `{}` on revision attempt 2+ — the reviewer's rejection result path is completely absent.
  - Non-root command loop target (`inbound_edges: ["a1-setup"]`): `BOOTSTRAP_PREDECESSOR_PATHS` points only to `a1-setup`, omitting `loop.reviewer`.
  - Graph-only divergence: `topology: "chain"` leaves `inbound_edges` undefined, so chain loops work while graph loops break.

### [P1-1] Waiting command node misses upstream review-loop failure/exhaustion, ignores `ownDisposition`, and mis-computes dependency timeouts during ownership waits

- **Locations:**
  - `bootstrap/command-runner.ts:1723-1782` (`startPredecessorWatcher`)
  - Contrast `bootstrap/worker.ts:868-990`
- **Root cause:** Three omissions in `command-runner.ts`'s `predecessorTimer` compared to `worker.ts`:
  1. **Single-predecessor review-loop blind spot (`command-runner.ts:1751-1761`):** Calls `predecessorRecord(config)` directly (always attempt 1) and never resolves `awaitedLoop = reviewLoopFor(config.review_plan, config.predecessor)`, `readFinalization(...)`, or `blockedReviewForwardEdge(...)`. If the upstream decision node rejected attempt 1 (`delivery: "sent"`, `status: "success"`) and then failed or exhausted on attempt 2, the waiting command node only sees attempt 1 (`delivery === "sent"`), never settles `blocked`, and hangs for `dependency_wait_timeout_ms` before turning `needs_attention`.
  2. **Missing `ownDisposition` check (`command-runner.ts:1736-1738`):** Never checks `existsSync(dispositionPath(config.session_dir, activeKey(config)))` (contrast `worker.ts:870-879`). If `bootstrap_cancel` runs `propagateBlockedChain` and writes a `blocked` disposition for a waiting command node, the runner stays alive until timeout.
  3. **Naive `latestUpstreamActivity` (`command-runner.ts:1723-1735, 1762`):** Only checks `p.state === "working"` on graph ancestors. It ignores settled completion/disposition timestamps, human-wait markers (`humanWaitStartedAt`), and active write-ownership waits (`ownershipTimer`), so a command node waiting on a non-ancestor write-ownership holder can falsely fail with `No upstream progress or handoff for <ms>` (`needs_attention`).

### [P1-2] Command-node handoff delivery omits Host/pane-wake fallback, offer transport metadata, and chain review-loop `edge_deliveries`

- **Locations:**
  - `bootstrap/command-runner.ts:1349-1378` (delivery loop & `completion.edge_deliveries`)
  - `bootstrap/command-runner.ts:1850-1862` (`.ready.json` missing `host_ref` / `pane_id`)
  - `bootstrap/lifecycle.ts:3828, 3835, 4774-4778` (expects `edge_deliveries` whenever `topology === "graph" || Boolean(review_plan)`)
  - Contrast `bootstrap/worker.ts:1199-1230, 2539-2581, 2593`
- **Root cause & impact:**
  1. **Missing `config.review_plan` guard at `command-runner.ts:1371`:** Writes `completion.edge_deliveries` only when `config.topology === "graph" || config.outbound_edges !== undefined`. In a `topology: "chain"` run with a review loop (`review_plan` set, `outbound_edges` undefined), `lifecycle.ts:3828, 4774` sets `perEdge = true` and inspects `completion.edge_deliveries[dest]`, finding it absent.
  2. **No pane-wake fallback for agent successors (`command-runner.ts:1349-1369`):** If a command node delivers to a downstream Pi agent whose Coms socket returns `coms: unreachable:` or `coms: delivery unknown:`, `command-runner.ts` fails delivery immediately instead of falling back to `host.sendWakeUp` (`tryPaneWake`), and never records `recordHandoffTransportOutcome` on the offer (leaving `bootstrap_status` without `transport` / `transport_reason`).
  3. **Missing `host_ref` in `.ready.json` (`command-runner.ts:1850-1862`):** Command nodes omit `host_ref` / `pane_id`. When `bootstrap_recover retry_delivery` falls back to pane-wake targeting a command destination (`recovery.ts:759-775`, `pane-wake.ts:569`), it skips with the confusing `"readiness record has no pane_id or host_ref"` rather than explicitly recognizing that command destinations do not support PTY wake-up.

### [P1-3] Restarting a parked command node in an open review loop exits immediately on attempt 1

- **Locations:**
  - `bootstrap/command-runner.ts:1906-1911`
  - Contrast `bootstrap/worker.ts:1051-1072`
- **Root cause:** On startup/restart, `command-runner.ts` checks `existsSync(resultPath(config.session_dir, activeKey(config)))` without calling `latestReviewAttempt(...)` and immediately calls `settleNow()` and exits if attempt 1 has a result.
- **Impact:** If a parked loop command node (e.g. a command decision gate or command loop target) restarts while its review loop is still open, it validates attempt 1 and exits instead of restoring the latest attempt and re-parking — causing `lifecycle.ts:3716-3732` to mark the loop's feedback edge dead (`needs_attention`).

### [P2-1] Pure-command standalone plans unnecessarily couple to `coms.ts`, session `model`, and dispatcher Coms identity

- **Locations:**
  - `bootstrap/lifecycle.ts:1301` (`this.comsExtension(cwd, request.coms_extension)` called unconditionally, unlike `piBinary` at `:1309` and `scanAgents` at `:1277`)
  - `bootstrap/lifecycle.ts:1378, 1387` (session `model` hashed into `fingerprint` even when `hasAgentNode === false`)
  - `bootstrap/recovery.ts:715-716` (`bootstrap_recover retry_delivery` refuses if dispatcher lacks Coms extension, even when destination is a command node speaking direct Unix Coms)
  - `bootstrap/bootstrap-utils.ts:366, 474-512` (`MIN_STRIP_TYPES_NODE_MAJOR = 26`; because `/usr/sbin/pi` is an ELF binary, `resolveNodeBinary` rejects `process.execPath` and fails preflight on systems with Node 22/24 unless `BOOTSTRAP_NODE` points to Node 26+)
- **Impact:**
  - Standalone pure-command graphs fail preflight if `coms.ts` is absent, fail `plan_id` / `request_id` replay if the dispatcher switches models between `dry_run` and launch, and fail `bootstrap_recover retry_delivery` when the dispatcher runs without `coms.ts`.
  - Users running Node 22/24 with the compiled `pi` binary hit an opaque Node 26+ preflight failure on every command-node `dry_run` or launch.

### [P2-2] Tool descriptions, `/boot` help, explicit `bootstrap_report`, and upstream peer-data formatting assume agent-only nodes

- **Locations:**
  - `bootstrap.ts:1448` (`bootstrap_generate` description opens with `"Give each assignment a unique node_id and persona..."` and buries command nodes in a late `decision` clause)
  - `bootstrap.ts:1795` (`/boot` help text never mentions `kind: "command"`)
  - `bootstrap/schemas.ts:3-22` & `bootstrap/lifecycle.ts:4615-4623` (`resultSchema` omits `command_evidence`, and `assembleReportEntries` never preserves `observedAgent.command_evidence` on explicit `results`)
  - `bootstrap/contracts.ts:913` (`formatPeerDataSection` prints `- ${e.node_id} (persona ${e.persona_name}, attempt ${e.attempt_id})` for upstream command nodes; `UpstreamIndexEntry` has no `kind` field)
  - `bootstrap/graph-widget.ts:60-75` & `bootstrap/graph-view.ts` (renders command nodes identically to agent nodes with no kind marker)
- **Impact:** Dispatching models reading only `bootstrap_generate`'s top-level prompt or `/boot` often omit `kind: "command"` or pass `persona` with `kind: "command"` (triggering rejection at `lifecycle.ts:452`) and conclude standalone command nodes aren't supported; explicit reports silently strip `command_evidence`; downstream agents see misleading `(persona <cmd_id>)` provenance.

### [P3-1] Minor validation, Coms observability, and live Host test gaps

- **Locations:**
  - `bootstrap/lifecycle.ts:415-481` vs `bootstrap.ts:1463`: Mixing legacy `name` agent nodes with `kind: "command"` nodes in `chain`/`team` is accepted (silently switching `collaboration_mode` to `independent`) instead of being rejected as documented.
  - `bootstrap/command-runner.ts:1803-1804, 1837-1844` vs `coms.ts:1073, 1128, 1366`: Minimal registry JSON + bare `{ type: "pong" }` (no `msg_id` / `agent_card`) makes live command nodes appear dead (`✗`) in `coms_list` and stuck `pending` in the Coms pool widget.
  - `bootstrap/live-hc.test.ts` & `bootstrap/live-herdr.test.ts`: Zero live Host tests execute a `kind: "command"` node end-to-end through `hc` or `herdr` (all 29 tests in `command-node.test.ts` mock Host or spawn `command-runner.ts` directly).

---

## 4. Minimal Repros

### Repro A (P0-1 — Standalone-only crash on revision attempt 2 with `use_learned_constraints: true`)

Requires a project directory with `.pi/constraints.json` containing at least one active constraint (e.g. `{"version":1,"constraints":[{"id":"c1","text":"keep tests green","status":"active"}]}`).

```json
{
  "topology": "graph",
  "task": "Repro standalone command decision revision crash",
  "project_cwd": "/abs/path/to/project",
  "use_learned_constraints": true,
  "agents": [
    {
      "node_id": "build",
      "persona": "implementer",
      "sub_task": "Create fixed.flag on attempt 2"
    },
    {
      "kind": "command",
      "node_id": "gate",
      "depends_on": ["build"],
      "command": "node",
      "args": ["-e", "process.exit(require('node:fs').existsSync('fixed.flag') ? 0 : 1)"],
      "decision": { "on_reject": "build", "max_revisions": 2 }
    }
  ]
}
```

- **Observed (standalone):** Attempt 1: `build.1` succeeds -> `gate.1` exits `1` (rejects, reserves attempt 2, wakes `build.2`). Attempt 2: `build.2` succeeds -> wakes `gate.2`. `command-runner.ts:1463` checks `a2-gate.2.input.json` (which does not exist; `lifecycle.ts:2593` only wrote `a2-gate.1.input.json`), throws `Missing immutable task input`, records failure on `gate`, and aborts the loop.
- **Observed (`/factory`):** Succeeds because `isManagedWorker(incoming)` takes `requireManagedTaskInput` (`node-admission.ts:226`), which reads `a2-gate.1.input.json`.

### Repro B (P0-2 — Graph loop command target misses reviewer feedback path on revision)

```json
{
  "topology": "graph",
  "task": "Repro missing reviewer feedback path in graph loop",
  "project_cwd": "/abs/path/to/project",
  "agents": [
    {
      "kind": "command",
      "node_id": "cmd_build",
      "command": "node",
      "args": ["-e", "const p = JSON.parse(process.env.BOOTSTRAP_PREDECESSOR_PATHS || '{}'); console.log(JSON.stringify({ attempt: process.env.BOOTSTRAP_ATTEMPT_ID, pred_keys: Object.keys(p), task_input_exists: require('node:fs').existsSync(process.env.BOOTSTRAP_TASK_INPUT_PATH) }));"]
    },
    {
      "kind": "command",
      "node_id": "cmd_gate",
      "depends_on": ["cmd_build"],
      "command": "node",
      "args": ["-e", "process.exit(process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1') ? 1 : 0)"],
      "decision": { "on_reject": "cmd_build", "max_revisions": 2 }
    }
  ]
}
```

- **Observed on `cmd_build.2`:** `pred_keys: []` (missing `"cmd_gate"` feedback result path) and `task_input_exists: false` (`BOOTSTRAP_TASK_INPUT_PATH` points to `a1-cmd_build.2.input.json`).

### Repro C (P1-1 — Command node downstream of exhausted review loop hangs until `dependency_wait_timeout_ms`)

```json
{
  "topology": "graph",
  "task": "Repro command consumer hang after loop exhaustion",
  "project_cwd": "/abs/path/to/project",
  "dependency_wait_timeout_ms": 2000,
  "agents": [
    { "kind": "command", "node_id": "cmd_build", "command": "node", "args": ["-e", "process.exit(0)"] },
    {
      "kind": "command",
      "node_id": "cmd_gate",
      "depends_on": ["cmd_build"],
      "command": "node",
      "args": ["-e", "process.exit(1)"],
      "decision": { "on_reject": "cmd_build", "max_revisions": 1, "on_exhausted": "failed" }
    },
    {
      "kind": "command",
      "node_id": "after_cmd",
      "depends_on": ["cmd_gate"],
      "command": "node",
      "args": ["-e", "process.exit(0)"]
    }
  ]
}
```

- **Observed:** `cmd_gate.1` rejects (`delivery: "sent"`), `cmd_build.2` runs, `cmd_gate.2` rejects and finalizes the loop as exhausted (`failed`). `after_cmd`'s `predecessorTimer` reads `cmd_gate.1`, sees `delivery === "sent"`, ignores finalization, and hangs for 2000ms before settling as `needs_attention` (`No upstream progress or handoff`) instead of immediately settling as `blocked`.

---

## 5. Recommendation (and Rejected Alternatives)

### Chosen Approach: Parity & Shared Core Extraction Between `worker.ts` and `command-runner.ts`

Bring `command-runner.ts` to full behavioral parity with `worker.ts` on standalone graph/loop semantics by sharing the pure admission/watcher/delivery-helper logic rather than patching isolated branches, while decoupling pure-command planning from agent-only prerequisites (`coms.ts`, session `model`).

**Why this approach:**
- Every P0 and P1 bug above exists because `command-runner.ts` re-implemented admission, predecessor watching, restart recovery, and handoff delivery separately from `worker.ts` and drifted behind subsequent graph/review-loop hardening.
- Sharing pure helpers (`resolveRevisionPredecessors`, single-predecessor loop-finalization watcher helper, standalone `task_input` verification in `node-admission.ts`) eliminates future drift without violating any ADR.
- Decoupling pure-command plans from `coms.ts` and session `model` preserves backward-compatible fingerprints for every plan containing an agent node while making pure-command standalone graphs genuinely model- and Pi-free.

### Rejected Alternatives

1. **Patch only `command-runner.ts` ad hoc (inline one-line fixes without sharing helpers with `worker.ts`).**
   - *Why rejected:* Faster initially, but leaves two parallel implementations of standalone `task_input` validation, single-predecessor loop-finalization watching, and `perEdge` delivery accounting. Past commits (`ticket/bge-06`, `bge-07a`) already had to backport fixes across both files; keeping them forked guarantees repeat regressions.
2. **Route command nodes through a lightweight Pi/extension runtime or restrict command nodes to `/factory`.**
   - *Why rejected:* Contradicts `GRAPH-SPEC.md:51-54`, `bootstrap/README.md:358-405`, ADR 0006 (avoid unnecessary runtime overhead), and ADR 0007 (deterministic command decision gates without a model). Standalone command nodes already work in most paths and are intentionally model-free.

---

## 6. ADR Compliance Check

Checked all accepted ADRs in `docs/adr/`:
- **ADR 0001 (Agents drive graph execution):** Preserved. Command runners remain autonomous nodes communicating via durable session files + Coms sockets; dispatcher does not orchestrate step transitions.
- **ADR 0003 (Handoff offer is the only authority):** Preserved and *strengthened* (fixing `command-runner.ts` to record offer transport outcomes and support pane-wake fallback for agent successors aligns command sources with ADR 0003).
- **ADR 0004 (Nodes launch through a Host seam):** Preserved. Recording `host_ref` in command `.ready.json` and adding live `hc`/`herdr` tests closes the remaining Host-seam verification gap.
- **ADR 0005 (Stable prompt prefix & immutable loop systemPrompt):** Unaffected (command nodes have no LLM prompt; `contracts.ts:913` only clarifies peer-data labels in downstream agent turn messages).
- **ADR 0006 (Isolated agent launch default):** Unaffected (command nodes launch directly via Node, not Pi).
- **ADR 0007 (Command decision node verdicts):** Preserved; P0-1 and P1-1 fixes make standalone command decision loops actually uphold ADR 0007 under `use_learned_constraints` and exhaustion.

*No accepted ADR needs to be contradicted.*

---

## 7. Concrete Implementation Plan

### Modules & Files Touched

| File | Changes |
|---|---|
| `bootstrap/node-admission.ts` | Add shared `verifyStandaloneTaskInput(config)` (always reads `attemptKey(config.review_plan, config.instance_id)` and validates `attempt_id: attemptKey(...)`, matching `worker.ts:1671-1685` and `requireManagedTaskInput`). Add shared `evaluateSinglePredecessorStatus(config, awaitedLoop)` returning `{ blocked?, record, finalization }` so both `worker.ts` and `command-runner.ts` handle loop finalization identically. |
| `bootstrap/command-runner.ts` | 1. Use `verifyStandaloneTaskInput(incoming)` at `:1463-1468` & `:1882-1887`, and set `BOOTSTRAP_TASK_INPUT_PATH` at `:808` to `taskInputPath(config.session_dir, attemptKey(config.review_plan, config.instance_id))`.<br>2. At `:792-797`, when `revising` (i.e., `ownLoop(config)` and `attemptNumber(config.attempt_id) > 1` and `config.predecessor`), resolve `BOOTSTRAP_PREDECESSOR_PATHS` from `[config.predecessor]` using `sourceKey(config, config.predecessor)` (optionally keeping attempt-1 non-loop inputs if desired — see Human Decisions).<br>3. Update `startPredecessorWatcher` (`:1710-1783`) to check `ownDisposition`, resolve `awaitedLoop` + `readFinalization` + `blockedReviewForwardEdge` via `evaluateSinglePredecessorStatus`, respect settled/human-wait timestamps, and suppress `dependency_wait_timeout_ms` while `ownershipTimer` is actively waiting on a live holder.<br>4. Update delivery (`:1349-1378`) to: (a) include `config.review_plan` in the `edge_deliveries` guard (`config.review_plan \|\| config.topology === "graph" \|\| config.outbound_edges !== undefined`); (b) call `recordHandoffTransportOutcome` on failures/skips; (c) invoke `host.sendWakeUp` fallback when delivering to an agent successor on `isComsFallbackEligibleError`.<br>5. Update restart handling (`:1906-1911`) to restore `latestReviewAttempt(...)` and re-park when inside an open review loop (mirroring `worker.ts:1051-1072`).<br>6. Record `host_ref` / `pane_id` in `.ready.json` (`:1850-1862`) and complete Coms registry metadata + `pong` `msg_id`/`agent_card` (`:1803-1804, 1837-1844`). |
| `bootstrap/worker.ts` | Reuse `verifyStandaloneTaskInput` and `evaluateSinglePredecessorStatus` from `node-admission.ts` (behavior-preserving refactor eliminating drift). |
| `bootstrap/lifecycle.ts` | 1. Make `comsExtension` optional in `prepare()` (`:1301`) when `!hasAgentNode` (store `""` or `undefined` in `PlanPreview.coms_extension` / omit Coms extension line in `formatPlan` when unused).<br>2. When `!hasAgentNode`, set `model: null` in `fingerprint()` (`:1378, 1387`) so pure-command staged plans don't break on session model switches.<br>3. In `normalizeAgents` (`:415-481`), reject mixing legacy `name` agent nodes with `kind: "command"` nodes in `chain`/`team`.<br>4. In `assembleReportEntries` (`:4615-4623`), preserve `observedAgent?.command_evidence` onto explicit `results` when omitted. |
| `bootstrap/recovery.ts` & `bootstrap/pane-wake.ts` | 1. In `retryDelivery` (`recovery.ts:759-775`), if `destination.kind === "command"`, skip pane-wake fallback with an explicit diagnostic (`"command node destinations do not support PTY pane wake-up"`) instead of attempting `tryPaneWake`.<br>2. Allow `bootstrap_recover retry_delivery` to fall back to `sendViaUnixComs` when the dispatcher lacks a loaded `coms.ts` extension (or gate on explicit operator decision — see Section 8). |
| `bootstrap/contracts.ts` | Add optional `kind?: NodeKind` to `UpstreamIndexEntry` (backward-compatible), populate it in `command-runner.ts:1230`, and render `(command, attempt ...)` instead of `(persona <id>, attempt ...)` in `formatPeerDataSection` (`:913`). |
| `bootstrap/schemas.ts` | Optionally allow `command_evidence` on `resultSchema` (or keep it derived strictly from durable records in `assembleReportEntries`). |
| `bootstrap.ts` & `bootstrap/reporting.ts` | 1. Clarify `bootstrap_generate` top-level description (`bootstrap.ts:1448`) and `/boot` help (`bootstrap.ts:1795`) to explicitly state both `agent` (`node_id` + `persona`) and `kind: "command"` (`node_id` + `command`, no `persona`).<br>2. In `formatPlan` (`reporting.ts:380`), omit `; Coms ...` when pure-command plans have no `coms_extension`. |
| `bootstrap/graph-widget.ts` & `bootstrap/graph-view.ts` | Optional lightweight polish: pass `kind` on `GraphViewNode` so command nodes render with a concise tag (e.g. `[cmd]` or distinct glyph) without breaking existing snapshot tests. |

### Interface & Data Changes

- **`UpstreamIndexEntry` (`contracts.ts`):** Additive optional field `kind?: "agent" | "command"`. Existing `upstream-index.json` v2 files remain valid without version bump.
- **`WorkerReady` (`command-runner.ts`):** Uses existing optional `host_ref` / `pane_id` fields already supported by `parseWorkerReady` (`session-store.ts`). No schema version bump.
- **`PlanPreview.coms_extension` (`lifecycle.ts:327`):** `string | undefined` (or empty string `""` omitted from display when pure-command). Only affects pure-command plans.
- **Fingerprints (`lifecycle.ts:1378, 1387`):** Unchanged for all plans containing any agent node; pure-command plans hash `model: null` so `plan_id`/`request_id` survive model switches.

### Ordered Implementation Steps

1. **Step 1 (P0 fixes):** Extract `verifyStandaloneTaskInput` into `node-admission.ts`; fix `command-runner.ts:808, 1463-1468, 1882-1887` (attempt-1 task input) and `:792-797` (revision `BOOTSTRAP_PREDECESSOR_PATHS`).
2. **Step 2 (P1 watcher & restart parity):** Extract `evaluateSinglePredecessorStatus` into `node-admission.ts`; update `command-runner.ts:1710-1783` (`ownDisposition`, `awaitedLoop` finalization, settled/human-wait/ownership activity) and `:1906-1911` (`latestReviewAttempt` + re-park on restart); refactor `worker.ts` to share the helpers.
3. **Step 3 (P1 delivery & Host readiness parity):** Fix `command-runner.ts:1371` (`config.review_plan` guard for `edge_deliveries`), add `recordHandoffTransportOutcome` + `host.sendWakeUp` fallback for agent successors, write `host_ref`/`pane_id` to `.ready.json`, complete Coms registry/pong metadata, and add explicit command-destination guard in `recovery.ts:759`.
4. **Step 4 (P2 pure-command decoupling & validation):** Decouple `coms.ts` and session `model` fingerprint when `!hasAgentNode`; reject mixed legacy `name` + `kind: "command"` in `normalizeAgents`; preserve `command_evidence` in `assembleReportEntries`.
5. **Step 5 (P2/P3 UX, provenance, and docs):** Update `bootstrap.ts:1448, 1795`, `contracts.ts:913`, and `reporting.ts:380`.
6. **Step 6 (Tests):** Add unit, subprocess, and live Host tests (below).

### Test Strategy

1. **New regression tests in `bootstrap/command-node.test.ts`:**
   - Standalone graph review loop with `use_learned_constraints: true` and a command decision node (and a command loop target) succeeds through attempt 2+; verify `BOOTSTRAP_TASK_INPUT_PATH` exists and matches attempt 1.
   - Standalone graph review loop with a root AND a non-root command loop target verifies `BOOTSTRAP_PREDECESSOR_PATHS` includes the reviewer's attempt-1 result path on attempt 2.
   - Command node downstream of a review loop that exhausts (`on_exhausted: "failed"`) or fails on attempt 2 immediately settles as `blocked` (never times out as `needs_attention`).
   - Waiting command node whose predecessor is cancelled (`propagateBlockedChain` writes `blocked` disposition) exits promptly on `ownDisposition`.
   - Waiting command node blocked on write-ownership held by an active non-ancestor writer does not trip `dependency_wait_timeout_ms`.
   - Command node delivering to a Pi agent successor with unreachable Coms falls back to `host.sendWakeUp` and records `transport: "pane_fallback"` (and records `transport: "failed"` on failure).
   - `topology: "chain"` review loop with command node + `cleanup: "on_success"` writes `edge_deliveries` and auto-cleans cleanly.
   - Restarting a parked command node in an open review loop restores `latestReviewAttempt`, re-parks, and successfully accepts attempt 2.
   - Pure-command standalone `dry_run` + staged `plan_id` launch succeeds without `coms.ts` present and across a dispatcher model switch.
   - Mixed legacy `name` + `kind: "command"` in `chain`/`team` is rejected with a clear error.
   - `bootstrap_report` with explicit `results` preserves `command_evidence` from durable status records.
2. **Live Host smoke tests in `bootstrap/live-hc.test.ts` (and `bootstrap/live-herdr.test.ts`):**
   - Launch a 2-node standalone pure-command graph (`cmd_a -> cmd_b`) through real `hc` (and `herdr`), verify `bootstrap_status(wait_ms > 0)` settles `succeeded`, `auto_report` writes `report.json` with `command_evidence`, and `on_success` auto-cleanup removes both Host terminals cleanly.
3. **Existing suites:** Run full `bootstrap/command-node.test.ts`, `bootstrap/tools.test.ts`, `bootstrap/docs.test.ts`, and `bootstrap/live-hc.test.ts`.

---

## 8. Risks, Invariants, and Human Decisions

### Invariants That Must Hold

1. **Immutable attempt-1 task input:** `<instance>.1.input.json` is written once at launch and never mutated or duplicated for attempt `N >= 2`; all attempts (agent and command, standalone and factory) must verify and reference that single immutable file.
2. **Fail-closed process-group & ownership semantics:** No change to `.pgid.json` tracking, `killProcessGroup` verification, or holding `write_paths` ownership on unconfirmed termination (`needs_attention`).
3. **No replay of uncertain work:** Restarting a command node that already wrote `.pgid.json` or claimed a handoff without a result must still fail closed as `needs_attention` (Step 2's `latestReviewAttempt` restoration only re-parks when the latest attempt already has a saved, delivered completion inside an open loop).
4. **Fingerprint backward compatibility:** Plans containing any agent node must retain byte-identical fingerprints so existing `request_id` reservations remain valid across upgrade.
5. **No PTY wake-up to command nodes:** Command runners do not read PTY stdin for `[BOOTSTRAP_WAKE]`; `pane-wake` must never inject keystrokes into a command terminal.

### Risks

- **Shared helper extraction (`worker.ts` + `command-runner.ts`):** `worker.ts` has subtle v1 legacy compatibility branches (`config.version === 1`) and human-wait semantics. Keep `worker.ts` behavior identical by covering existing `worker`/`review-loop`/`human-wait` tests during extraction.
- **Pane-wake fallback from `command-runner.ts`:** Importing `createHost` into `command-runner.ts` adds a dependency on `host.ts`/`host-hc.ts`/`host-herdr.ts` inside the standalone runner process. Verify `node --experimental-strip-types bootstrap/command-runner.ts` still boots cleanly with zero Pi/TUI imports (none of `host*.ts` import `@mariozechner/*`).

### Decisions That Belong to the Human

1. **Node 26+ floor (`bootstrap/bootstrap-utils.ts:366`):** `MIN_STRIP_TYPES_NODE_MAJOR = 26` hard-blocks command nodes on machines running Node 22/24 (common when `/usr/sbin/pi` is a compiled ELF binary). Should this floor be lowered (e.g., to Node 22.6+/24 where `--experimental-strip-types` is supported, if `command-runner.ts` avoids Node-26-only APIs) or kept at 26 intentionally?
2. **`BOOTSTRAP_PREDECESSOR_PATHS` for non-root command loop targets on attempt 2+:** On revision attempt 2+ of `setup -> cmd_build -> review (on_reject: cmd_build)`, should `BOOTSTRAP_PREDECESSOR_PATHS` contain **only** `{ review: "...a3-review.1.result.json" }` (matching the active handoff edge) or **both** the attempt-1 upstream (`setup`) and the rejecting reviewer (`review`)?
3. **Pure-command `bootstrap_recover retry_delivery` without dispatcher Coms (`recovery.ts:715-716`):** Should `bootstrap_recover` remain strictly gated on a loaded dispatcher Coms session (current authorization model: `senderSession` identifies the dispatcher), or should standalone recovery allow direct Unix Coms redelivery using a synthetic dispatcher session ID when Coms isn't loaded?
4. **`/bootgraph` command-node indicator:** Should `/bootgraph` add a small visual tag (e.g. `⚙` or `[cmd]`) for command nodes, or keep node labels strictly uniform with existing snapshot tests?
