# Host contract

Bootstrap uses a **Host** to launch and manage each node's terminal. The
selected **Host backend** is `herdr` or `hc`; it is fixed for the life of a
run. This document records the interface and backend mapping specified in
[the host-backends spec](../.scratch/host-backends/spec.md). `bootstrap/host-herdr.ts`
implements the Herdr backend; `bootstrap/host-hc.ts` implements hc selection,
preflight, node launch, existence reporting, owned-node discovery, node closing,
and wake-up.

Host status is resource information only. Durable records and the worker
process decide execution and liveness; a Host never decides workflow state
([ADR 0003](../docs/adr/0003-handoff-offer-is-the-only-authority.md) and
[ADR 0004](../docs/adr/0004-nodes-launch-through-a-host-seam.md)).

## Scope

This Host contract applies to Bootstrap run nodes. Subagents launched by
`subagent-widget` are separate child Pi processes and do not use this Host
interface (see [Personas](README.md#personas) in the Bootstrap README for how
subagents resolve and continue personas).

## Dispatcher tools and activation

Tool exposure is independent of Host backend selection and terminal state. All eight dispatcher Bootstrap/factory tools stay registered, but only `bootstrap_generate` starts active in a session without a non-deleted factory or a current-cwd open/uncleaned run. `/bootsteer` is a human-only slash command (no coordinator LLM tool is registered); its no-argument guided flow uses Pi's `ui.select` and `ui.editor` to choose an active **Run**, an eligible **Agent** **Node**, and a multi-line **Steering note**, while `getArgumentCompletions` offers run, node, and pending-note IDs (and returns `null` past 2 argument tokens without scanning). Picker cancellation or an empty editor submission has no side effect; a failed note add echoes the entered text back. **Command nodes**, terminal/finalized/cancelled nodes, nodes without a live worker (`process_state === "alive"`, except while still launching in `planned`..`launch_submitted` before `.ready.json` exists), and nodes whose `.ready.json` lacks steering capability (`steering: 1`) are ineligible steering targets; runs are capped at 200 steering notes. Its durable records live under `<session_dir>/steering/` so steering behaves identically across `herdr` and `hc` without Host pane typing or Coms push ([ADR 0009](../docs/adr/0009-file-backed-steering-notes-in-turn-messages.md)); these records are advisory because a worker **Agent** with checkout write access could forge or tamper with files under `steering/`. Implicit `/bootsteer` discovery resolves attached `/bootgraph` runs first, pre-filters runs before `status()`, skips failing runs individually with a warning naming each skipped run (noting implicit selection ambiguity), and skips runs with genuinely missing session folders; explicit targeting fails closed on errors and reports missing session folders cleanly in any status (while `/bootsteer list` keeps a calm info message for `cleaned` runs with deleted session files). Steering discovery and note add/cancel on standalone runs read status passively and never finalize dead feedback loops or write blocked dispositions; repair happens only on the `bootstrap_status`, report, and cleanup paths. Non-record files in `steering/` (non-`.json`, swap/backup files) are ignored at the store level; workers ignore unknown fields/versions in valid JSON records belonging to other nodes, while startup claims and the `bootstrap_complete` guard fail closed on malformed records (including another node's truncated JSON note). The Factory web viewer reads scrubbed, bounded steering projections for live, inspect, and retained output views without adding write endpoints. Tool and parameter descriptions are concise contracts; detailed operation semantics remain here and in [README.md](README.md#dispatcher-tool-activation).

During `resources_discover`, after all `session_start` hooks (including on `/reload`) have run, Bootstrap reconciles its seven lazy tools against durable state. Non-deleted factories (from `factory list` on the guarded SQLite store) demand `factory_inspect`; open/uncleaned current-cwd runs demand status, report, cancel, and cleanup. Run discovery reads only the independent index and supplements it with valid `.pi/agent-sessions/<id>/manifest.json` records in the current checkout (plus `cleanup-policy.json` when automatic-cleanup fields are present) only when the corresponding index entry is absent, using a single startup-only bounded regular-file reader (non-blocking `O_NONBLOCK` open, regular-file `lstat`/`fstat`, symlink-free path, 512 KiB byte cap before `JSON.parse`, simple-identifier and contained-path validation, and strict local-only identity/state admission). It reads nothing else: it never touches `staged-plans/`, `.progress.json`, handoff records, run locks, or per-factory inspection; `bootstrap_recover` activates only when observed by `bootstrap_status`, and `factory_propose_constraint` activates when observed by `factory_inspect`, `bootstrap_status`, or `/factory` for finished factory runs with revision, human-responded Direction request, or a durably consumed Steering note validated from its note and exclusive claim records (proposal evidence may use any otherwise valid run reference). Manifest reads skip non-regular, symlinked, oversized, or invalid records individually. An existing index entry takes precedence, including when it records cleanup. Read-only discovery does not rebuild the index, resume management, finalize attempts, release ownership, write dispositions, or create a factory store.

**Known Pi 1.7.0 reload limitation:** Restored Bootstrap lazy tools without durable demand are removed. Unrelated tools visible at reconciliation, including those registered by any `session_start` hook, retain their active/inactive state and active order. When `setActiveTools` removes any restored name, Pi clears all pending restored names, so unrelated tools registered by a later `resources_discover` handler lose their restored activation. Preserving those pending names requires a Pi-side change.

After reconciliation, activation is strictly additive for the rest of that session: a non-dry `bootstrap_generate` launch (inline or via `plan_id`), `/boot`, or `/bootgraph` activates run tools; `/factory` activates inspection; status/error observations and eligible factory-run observations can activate recovery/proposal tools. Dry-run planning alone does not. Resource closure, factory deletion, or an observed healthy status never deactivates a tool mid-session. This changes only which schemas the dispatcher model sees, not ownership checks, handoff authority, cancellation, resource closure, or backend selection. `/bootgraph clear` clears widgets, not active tools. Within a dispatcher session, once `bootstrap_status` or `bootstrap_report` returns a terminal status for a run (or while a blocking `bootstrap_status(wait_ms > 0)` or `bootstrap_report` call for that run is in flight), the background graph widget suppresses `triggerTurn: true` on its `bootstrap-cleanup` follow-up (rechecked at `sendMessage` time) while preserving `triggerTurn: true` for unobserved runs.

`/bootgraph` and its live widget read per-node pending and consumed Steering note counts from the durable projection; nodes without notes retain their usual graph rendering. When notes exist, `bootstrap_status`, `bootstrap_report`, and managed-run `/factory inspect` include scrubbed, bounded note details alongside those counts. Structured results expose up to 100 notes per run; `bootstrap_status` and `bootstrap_report` human-readable summaries show at most the 10 most recent, while `/factory inspect` returns raw structured JSON with up to 100. Empty runs emit no zero-count fields or report section. If `session_dir_removed` is true, or steering records are corrupt, they report history as unavailable rather than fabricating an empty list; corrupt evidence includes a bounded error, while `/bootsteer list` continues to report corruption explicitly. Default `bootstrap_cleanup` retains steering records with the run session files; only explicit `delete_session_files=true` removes them.

## Agent tools and mode gating

Worker active tools are right-sized per node and `collaboration_mode`:

- `bootstrap_complete` is always active with a concise description (noting that the saved result is kept on retry), optional `detail` (normalized to `""` before validation and persistence), and `direction_conflict` included only when human intervention is enabled on a factory-managed run.
- `coms_list`, `coms_send`, `coms_get`, and `coms_await` are omitted from active tools in `independent` mode (remaining active in `collaborative` and `legacy` modes). Coms remains loaded for inbound wake-ups; internal handoffs use `coms_send` when callable or fall back directly to the peer's Unix-socket Coms endpoint (`sendViaUnixComs`) when `coms_send` is inactive (and on older Pi builds without `ctx.tools` if `executeTool("coms_send")` reports Pi's missing/unknown tool error), with the same `coms: unreachable:` / `coms: delivery unknown:` fallback semantics. Direct Unix-socket Coms delivery (used by `independent`-mode workers and `command-runner.ts`) sends with `hops: 0` (hop-exempt relative to `PI_COMS_MAX_HOPS`), creates no `pendingReplies` or `outbound_prompt` log entry in the sender's `coms.ts`, and enforces an absolute `PI_COMS_ACK_TIMEOUT_MS` timer (covering connect + ACK, clamped to `2_147_483_647` ms, default `5000` ms) with `coms:`-prefixed errors (`coms: unreachable:`, `coms: delivery unknown:`, `coms: refused:`).
- `bootstrap_verify` is active only when the node declares non-empty `required_checks` (directly or via `output_contract`); it writes verification v3 records backed by bounded byte-exact working-tree snapshots (`bootstrap/snapshot.ts`, covering Git, non-Git, linked-worktree, and subdirectory checkouts; legacy v2 records stay readable as history only and require rerunning checks). The same shared capture backs risk-lane snapshots (`<reviewer>.<n>.lane-before.json` / `<reviewer>.<n>.lane-after.json`), which are written at v2 with no SQLite or run-manifest bump; legacy v1 lane records stay readable as history only and are never compared with v2 snapshots for current lane assessment, so a run crossing the upgrade with a legacy baseline reports unknown change scope and never takes a replacement baseline after work has started.
- **Snapshot benchmark and latency ceiling:** The manual-only `node bootstrap/snapshot-benchmark.ts` builds 100,000 data files (1,000 ignored, 99,000 untracked; 97.66 MiB) and verifies a complete, repeatable capture against expected paths and bytes. On an AMD Ryzen 7 5700X3D (8 cores / 16 logical CPUs), 63 GiB RAM, Linux x86_64 kernel 7.3.8-1-cachyos, Node v26.15.0, `/tmp` tmpfs, cold capture plus comparison measured 2,144.36 ms (2,061.70 + 82.66 ms); three warm filesystem-repeat scans were 2,279.51–2,325.94 ms end-to-end (median 2,311.09 ms). Cold uses an empty application hash cache; each cold/warm scan read all 100,001 files and had zero application hash-cache hits with the production 10,000-entry LRU. OS page cache was not forcibly dropped. The enforced ceiling is 5,000 ms end-to-end, based on the measured baseline and providing about 2.15× the slowest measured warm run. The benchmark is excluded from the default suite.
- `bootstrap_read_input` is active only when the node has inbound edges, belongs to a loop body, runs in `collaborative`/`legacy` mode, or had any brief field truncated.
- `bootstrap_request_direction` is active only when human intervention is enabled on a factory-managed run.
- Pure-command direct runs require neither the `coms.ts` extension nor a dispatcher model. Factory publication and launch from a stored factory definition still require `coms.ts`, including for pure-command plans. `bootstrap_recover retry_delivery` can use direct Unix-socket Coms for a command destination without the dispatcher extension; agent destinations still require it.
- `kind: "command"` nodes (including deterministic `decision` gates with optional `reject_exit_codes`) run directly under `bootstrap/command-runner.ts` rather than a Pi agent session and expose no interactive agent tools; they record `host_ref` (and `pane_id` in Herdr) in `.ready.json` when launched inside a Host. Exit codes, sanitized excerpts, and risk-lane gates govern loop approval, rejection, and blocking, and command handoff delivery uses `sendViaUnixComs` (with the absolute `PI_COMS_ACK_TIMEOUT_MS` timer and `coms:`-prefixed persisted errors), writes `completion.edge_deliveries` in both graphs and `review_plan` chain loops, and falls back to Host PTY wake-up (recording `transport`/`transport_reason` on the offer) when an agent successor's Coms socket returns `coms: unreachable:` or `coms: delivery unknown:`, while skipping PTY wake-up with an explicit non-wakeable reason for `kind: "command"` destinations in both live fallback and `bootstrap_recover retry_delivery`. Like agent loop members, `kind: "command"` nodes inside a review loop (targets, intermediate nodes, or decision gates) stay alive (parked) on their Coms endpoint after attempts with settled delivery while the loop is open, exiting once the loop finalizes or terminates, and on restart restore their latest attempt while the loop remains open. Restarts re-park only after settled delivery. With an undelivered result an agent worker stays alive and refreshes delivery before parking; a command runner intentionally exits because it has no agent session to wake. If review later rejects, the exited node exposes a dead feedback edge instead of leaving the loop waiting indefinitely. A saved disposition does not release `write_paths` ownership on restart. An already-claimed or `.pgid.json`-spawned attempt without a result is never re-run. Waiting command nodes check their own disposition, awaited upstream review-loop finalization, settled/human-wait timestamps, and active write-ownership waits; a waiting command whose dependencies cannot admit it can settle `blocked` without spawning. On every factory attempt (and on direct-run attempts when the file is present or learned constraints are enabled) they verify the run's immutable attempt-1 task input (`BOOTSTRAP_TASK_INPUT_PATH`), and a graph-loop revision target sees the rejecting reviewer's result in `BOOTSTRAP_PREDECESSOR_PATHS` alongside all declared inbound edge results (including both edges of a two-input join). These rules apply to both direct runs and factory runs. A graph join command downstream of a different, finalized review loop receives that source's finalized attempt result in `BOOTSTRAP_PREDECESSOR_PATHS`, even on attempt 1. On crossing the `release.json` barrier, including after a restart (and after any aborted pre-release turn settles on Pi workers), both `worker.ts` and `command-runner.ts` run the release-time scan and inspect already-written, unclaimed durable offers addressed to their current attempt (including pending revision offers on parked loop restarts) through the same verification and exclusive-claim path so fast root command handoffs whose wake-ups arrived before release are never dropped.

- Per-attempt write-scope observation (`bootstrap/write-scope.ts`) runs inside both `bootstrap/worker.ts` and `bootstrap/command-runner.ts` using shared `bootstrap/snapshot.ts` before/after snapshots (`warning_only` by default), independent of Host status. The existing precedence (`explicit -> project -> global -> built-in`) resolves Direct-run mode at launch and Factory mode at publication; a Factory definition version retains the selected mode, while launch-time live policy may only strengthen it. The effective mode is bound into the run manifest and worker configs, so revisions and recovery do not reread it and queued inputs retain their bound Factory version. In `blocking` mode, a complete attributable violation fails the Attempt and incomplete or non-attributable evidence is `unverified`, so it cannot authorize success. The durable assessment records the Node, Attempt, offending paths, and allowed scope; the failed result blocks dependents and settles review loops under existing failure rules, without a Decision reject verdict, revision reservation or budget use, successor handoff, or file rollback (ADR 0007 remains unchanged). Ordinary actionable test rejections retain the existing verdict, reservation, and handoff path. Warning-only observations still do not alter outcomes.

## Operations

Each operation shows the command sequence and the meaning Bootstrap assigns to
its result. The `hc evidence` column tags hc facts with their source. Sources
are the installed `hc` command's help (`hc <command> --help`), `hc --skill`, or
`hc schema`; **not documented** means none of those sources specifies the
behavior.

| Operation | Herdr (current commands) | hc (contract commands) | Semantic result and hc evidence |
| --- | --- | --- | --- |
| **Preflight** | Require `HERDR_ENV=1`, `HERDR_PANE_ID`, and `herdr` on `PATH`; run `herdr pane get "$HERDR_PANE_ID"` and retain its `workspace_id`. | Check `hc` is on `PATH`; run `hc server status --json` and require a response with `core.id` and `version`. In an hc calling context, validate the terminal identity with `hc get --json "$HC_TERMINAL_ID"` and require returned `address === HC_TERMINAL_ID`. | Preflight failure names the selected backend and operation. **Verified by live run (hc 0.1.22):** `hc server status --json` returns nested `core.id`/`core.name` and top-level `version`, `pid`, etc. (run from the test runner process). **Documented-only / unverified:** `hc get --json "$HC_TERMINAL_ID"` from inside an `hc` terminal was not exercised in runs 2–4 (the full `a–i` spike includes an unaltered-env terminal `self-probe`, not yet run; source: `hc server status --help`, `hc get --help`, `hc schema` (`StatusResult`, `terminal.get`)). |
| **Launch** | Create a per-node launcher script (passing isolated Pi flags `--no-extensions`, `--no-mcp`, `--no-prompt-templates`, `--no-themes`, `--offline`, plus `--no-skills` and `--allowed-skills none` when `skills:` is empty or omitted without opting into inheritance (`inherit_skills: true` or `isolation.inheritSkills: true`); a non-empty list passes `--allowed-skills <csv>`. Pass `--no-context-files` when `context_files: false` resolves from Persona frontmatter or `isolation.contextFiles: false` in `bootstrap.json`. See [Allowed skills](README.md#allowed-skills) and [Repository context files](README.md#repository-context-files) for precedence. Pass explicit `-e` extensions—including `coms.ts`, persona `extensions:`, `herdr-agent-state.ts` when isolated (preferring `<agentDir>/extensions/herdr-agent-state.ts`, and loading `<cwd>/.pi/extensions/herdr-agent-state.ts` only when `cwd` is trusted in `<agentDir>/trust.json` or `defaultProjectTrust: "always"` in `<agentDir>/settings.json`, skipping untrusted project copies), `builtin:mcp` + `builtin:codemode` + `builtin:tool-search` when `inherit_mcp && !inherit_extensions`, declared `builtin:llama.cpp`/`builtin:codemode`/`builtin:tool-search` when matched, and `worker.ts`; see [factory version policies](../docs/factory-versions.md) for legacy launch exceptions), then run `herdr tab create --workspace "$workspace_id" --label "$label" --cwd "$directory" --no-focus --env PI_COMS_DIR=… --env PI_COMS_TIMEOUT_MS=300000`; submit it with `herdr pane run "$pane_id" <launcher-command>`. The created tab, pane, terminal and label form the Herdr handle. | Write the per-node launcher script unsetting inherited `HERDR_*` variables (`HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`, `HERDR_SOCKET_PATH`) and exporting `PI_COMS_DIR`, `PI_COMS_TIMEOUT_MS` (and `PI_COMS_MAX_HOPS` for agent nodes), with the same resolved Pi isolation flags and explicit `-e` extensions (without `herdr-agent-state.ts`), then run `hc run --json --bg --name "$name" --cwd "$directory" --label bootstrap_run="$task_id" --label bootstrap_node="$instance_id" --no-parent --no-notify /bin/sh <launcher-script>`. Save the returned `address` with the chosen `name` in the hc handle (`workspace_id` in the manifest is `"hc"`). | Node launches run across a bounded parallel worker pool (`HOST_LAUNCH_CONCURRENCY = 4`) while manifest saves remain serialized in deterministic plan order; if any node fails (including per-node preparation failures) or launch is aborted, all in-flight `launchNode` calls drain and every created handle is persisted before returning the error so `bootstrap_cleanup` closes all created terminals with zero orphans (if a `ManagedManifestContradictionError` freezes manifest writes mid-flight, created handles are recorded atomically to `launch-handles/<task_id>.json` without modifying the preserved manifests; on a pre-release failure, owned terminals are closed best-effort via `closeOwnedEntries` with `persist: false` even when manifests are preserved — for command nodes this may still write harmless disposition/ownership-release markers into the session directory while keeping the preserved index and local manifests byte-identical — leaving `launch-handles/<task_id>.json` as fallback; if writing `launch-handles/<task_id>.json` fails, the write error is attached to `manifest.error` and `manifest.cleanup_errors` and persisted best-effort to a recovery-error sidecar (`launch-handles-errors/<task_id>.json` and, before cleanup, `<session_dir>/launch-recovery-error.json`, sanitized/bounded on read and cleared on cleanup) readable by subsequent `bootstrap_status` calls). Herdr's public tab/pane IDs can compact after a close; hc's returned address is stable on its core. **Verified by live run (hc 0.1.22)**: `hc run --json --bg` stdout is compact `{address, agent, cwd, name, state, turn}` (missing `labels`, `argv`, `created_ms`, `screen`, `cols`, `rows` from `RunResult`), and `HcHost.launchNode` requires only `address` (optional `name`). Compared with the supplied `isolation.env`, `hc` added only `COLORTERM=truecolor`, `HC_SCOPE`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, and `TERM_PROGRAM=ghostty` (identical key sets across all `terminalEnvs`; `HC_RUNTIME=1` is in the daemon environ only, never in terminals), while `HC_SESSION`, `HC_SOCKET`, `SHELL`, `TERM`, `HOME`, `PATH`, `LANG`, and `XDG_*` were already in the supplied environment and passed through. Whether `hc` injects `HC_SESSION`/`HC_SOCKET` into terminals on a core where they were unset, and how nested `hc` calls resolve using only the unaltered terminal-provided env, remain **unverified** (the run-2 fixture's `hc send` rebuilt `HC_SESSION`/`HC_SOCKET` explicitly; the full `a–i` spike adds an unaltered-env terminal `self-probe`, not yet run). `hc run` CLI help has no environment flag, so the launcher script exports the node environment before `exec` (**verified — source: `hc run --help`**). |
| **Report terminal existence** | Resolve the recorded pane/terminal from `herdr api snapshot` (or workspace and pane listings on older servers); `herdr pane get "$pane_id"` is also used for the wake-up check. | Discover run candidates with `hc ls --all --json --label bootstrap_run="$task_id"` and confirm each candidate (plus the saved `address` if absent from the listing) with `hc get --json "$address"`, requiring returned `address === "$address"` (rejecting `hc get`'s name fallback); its `state` is `live` or `finished`. | Report `present`, `gone`, or `ambiguous`: `finished` still means the hc terminal record exists, while `gone` means the exact saved resource is absent (`error.kind === "not_found"`, exit code 3 with no other `error.kind`, or `hc get` resolving a different `address` by name); conflicting label/identity matches or unrecorded label-only matches are `ambiguous`. Do not infer worker liveness from this result. **Verified by live run (hc 0.1.22)** for `hc ls --all --json --label ...` (`{hidden_finished, terminals:[compact]}`), `hc get --json` (full record with `labels`), and `not_found` exit code `3`; **source: `hc get --help`, `hc --skill`, `hc schema`.** |
| **Close a node** | Verify ownership, then run `herdr pane close "$pane_id"` if the owned pane moved or its tab contains other panes; otherwise run `herdr tab close "$tab_id"`. This preserves unrelated panes in a rearranged tab. | Discover/confirm the saved address and ownership labels (`bootstrap_run`, `bootstrap_node`) via `hc ls --all --json --label bootstrap_run="$task_id"` and `hc get --json "$address"` (never by name alone); refuse ambiguity without closing. If `live`, run `hc kill --json "$address"` followed by `hc rm --json "$address"`. If already `finished`, remove it directly with `hc rm --json "$address"`. If already gone (`not_found`), report `already_gone` (not an error); never treat `unavailable`/transient errors as gone. | Herdr closes a tab or pane. hc hangs up/escalates to end the program, then removes the finished terminal: resource closure means the terminal is both finished and removed. Herdr public IDs may compact; hc addresses remain stable. **Verified by live run (hc 0.1.22)**: `hc kill --json` transitions `live` to `finished`, `hc rm --json` removes `finished` terminals (`{"removed": address}`), and `hc kill --json` on an already-`finished` terminal succeeds with exit `0` returning the unchanged terminal record (`HcHost.closeNode` still skips `kill` when already `finished`). **Source: `hc kill --help`, `hc rm --help`, `hc schema`.** |
| **Send a wake-up** | Only after checking the destination process is alive, its durable offer is unclaimed and its pane exists (`herdr pane get`), run `herdr pane send-text "$pane_id" "[BOOTSTRAP_WAKE handoff=$handoff_id]"`, then `herdr pane send-keys "$pane_id" Enter`. Preserve the pending marker if submission is uncertain. | After the same durable checks and `host.nodeExists`, run `hc send --json "$address" "[BOOTSTRAP_WAKE handoff=$handoff_id]"`; never pass `--force` or `--if` / gate on the Host's status. On the destination side, accept the bare wake-up line or at most one `<hc from="…" [reach="…"]>…</hc>` wrapper stripped before matching (the offer on disk stays the only authority). | Return `sent`, `skipped` with a reason, or `failed` with a reason. Map `blocked` (exit code 9) to `skipped` (`blocked`); map `finished` (exit code 11) and `not_found` (exit code 3) to `skipped` because the program is no longer wakeable (`finished` remains a record; `not_found` has no record); map `unavailable` and other send errors to `failed` with the error reason. `hc send` presses Enter (`\r`) itself and waits for a person's unfinished draft to clear before sending. **Verified by live run (hc 0.1.22) for plain raw-mode programs:** `hc send` delivers the bare text + `\r` from the test runner process, an unrelated terminal, parent→child, and child→parent with NO `<hc from=… reach=…>` wrapper observed (`wrapped: false`, `reach: null`). Caveat: in run 2, the fixture sends (`unrelated`, `parent→child`, `child→parent`) ran with `HC_SCOPE` excluded and `reach: null`, so "no wrapper observed" is accurate for those runs, while `HC_SCOPE`-preserving sends (in the full `a–i` run) and **whether a real `pi` agent launched through `hc run … launcher` receives an `<hc from="…" [reach="…"]>` wrapper** (documented in `hc --skill`: "Reports arrive tagged") remain **STILL UNVERIFIED** (destination keeps accepting bare line or one wrapper). **Booting-program send verified by live run (hc 0.1.22):** `hc send` exits 0 and writes to the PTY immediately; whether early input survives depends on the program's own startup handling (the fixture's 60 ms startup drain discarded it; in cooked mode CR arrives as LF; Redelivery covers it per ADR 0003). **Status-dependent `hc send` verified by live run (hc 0.1.22, `bootstrap-hc-findings-6bLWs8`):** without `--force`, `hc send --json` to a `blocked` terminal exits `9` with `error.kind === "blocked"` (`hint`: `"typing would answer its dialog; read its screen first (hc read <t>), or --force"`) and delivers 0 bytes; to a `working` terminal exits `0` (`{"started":true,"status":"working","turn":0}`, ~1.0 s) and delivers bare text + `\r`; to a `done` terminal exits `0` (`{"started":false,"status":"done","turn":0}`, ~6.0 s) and delivers bare text + `\r` (Bootstrap's 70 s `HC_WAKE_SEND_TIMEOUT_MS` accommodates `hc send` draft/settle waiting; Bootstrap never passes `--force` and maps `blocked`/9 to `skipped`). |
| **Discover a run's owned nodes** | Prefer `herdr api snapshot`; if unsupported, run `herdr workspace list`, then `herdr tab list --workspace "$workspace_id"` and `herdr pane list --workspace "$workspace_id"`. Match the run/node label and confirm the recorded terminal identity before treating a resource as owned. | Filter with `hc ls --all --json --label bootstrap_run="$task_id"`; for each candidate, run `hc get --json "$address"` and confirm both ownership labels and the saved address/terminal identity. Never decide ownership from the name alone. | The contract requires label filtering followed by per-terminal confirmation. **Verified by live run (hc 0.1.22):** compact human `hc ls` omits labels (`compactShowsLabel: false`), JSON `hc ls --all --json --label …` filters by label and returns `{hidden_finished, terminals:[compact]}` without labels, and `hc get --json <address>` returns the full terminal record including `labels`. **Source: `hc ls --help`, `hc schema`.** |

`hc send` waits for a person's draft; the caller must treat an hc refusal as
`skipped` only when the refusal identifies a blocked terminal. It must never
force a send. The handoff offer on disk remains the only authority, so a
skipped wake-up leaves the offer available for Redelivery. Return `skipped`
with a reason when the offer is already claimed, the destination process is no
longer alive, the terminal is gone, or hc refuses because the terminal is
blocked. Return `failed` with a reason for transport, command, or ambiguous
ownership errors.

## Backend selection and recovery

Choose the backend once, in this order:

1. An explicit `PI_BOOTSTRAP_HOST=herdr` or `PI_BOOTSTRAP_HOST=hc` wins. An
   invalid value is an error; do not silently select another backend.
2. Otherwise use a validated calling context: an hc terminal identity selects
   hc; a Herdr pane identity (`HERDR_ENV=1` and `HERDR_PANE_ID`) selects Herdr.
   Validate the identity with that Host. If both contexts are present, hc wins
   as a Bootstrap selection rule. The hc caller identity is represented by
   `HC_TERMINAL_ID`. **Verified — source: `hc schema` (`terminal.run` caller
   and `terminal.get`); Herdr context: current `bootstrap/host.ts`.**
3. With no Host context, select hc only when its binary is on `PATH` and
   `hc server status` answers. Otherwise fail clearly, naming both `hc`
   (herdr-core) and `herdr` as the available choices. **Verified — command
   syntax: source `hc server status --help`.**

Do not select hc from `HC_TERMINAL_ID` alone. A normal shell running the
dispatcher may have no hc terminal identity; the no-context rule must probe
the binary and core. A selected backend failing preflight is an error, not a
signal to switch backends.

Store the choice in the run manifest as `host_backend`. Recovery, cleanup and
redelivery use that recorded value, regardless of the recovery caller's
environment. If an older manifest has no `host_backend`, read it as `herdr`.

## Handles, fields and ownership

Keep existing Herdr manifest fields and their meanings, including `tab_id`,
`pane_id`, `terminal_id`, and the node label. Existing `bootstrap_cleanup`
selection by tab ID remains compatible; a Herdr tab ID can become stale after
another tab closes because Herdr compacts public IDs. Add an opaque per-launch
`host_ref` owned by the backend: for Herdr it mirrors the existing resource
fields; for hc it stores the terminal name and the address returned by
`hc run`. The hc name helps operators find a terminal, but ownership comes
from the recorded address plus matching labels, never the name.

Herdr currently labels each node as `<task_id>:<instance_id>` and checks the
stable terminal identity before closing. For hc, use labels
`bootstrap_run=<task_id>` and `bootstrap_node=<instance_id>`. Generate each hc
name deterministically from the run and node identities: lowercase and
sanitize to hc's documented name alphabet, include a digest of the original
identities to prevent collisions, and truncate to the 32-character limit.
The generated name does not include an attempt id; attempts of the same node
use the same name. If a re-launch encounters a still-live terminal with that
name, the intended behavior is to treat `name_taken` as a launch conflict.
Recovery may reconcile the terminal only when its saved `host_ref` address and
matching run/node labels confirm ownership; otherwise it fails closed for
operator cleanup. It must not adopt the terminal by name alone or invent a
second name. This collision handling is a Bootstrap rule, not an implemented
behavior. **Verified by live run (hc 0.1.22) — `name_taken` (exit 1) occurs
only while a live terminal holds the name; after `hc kill`, the name is
reusable immediately even before `hc rm` (as well as after `hc rm`), so two
terminals (one `finished`, one `live`) can share a name — confirming ownership
must come from `address` plus labels, never the name; source: `hc run --help`,
`hc schema` (`terminal.run`).** Nodes are separate terminals
independent of the dispatcher; `--no-parent` avoids
inheriting its parent relationship, so cleanup stays explicit, and
`--no-notify` prevents notes being typed into the parent. **Verified — source:
`hc run --help`.**

For hc discovery, filter by the run label, then confirm each candidate's
terminal identity and both labels through `hc get`. A label or name match
alone is never permission to close a terminal. **Verified by live run
(hc 0.1.22):** compact human `hc ls` omits labels (`compactShowsLabel: false`),
`hc ls --all --json` omits labels on compact terminal items, and `hc get --json`
includes `labels`; confirmation via `hc get` is required.

## Status vocabularies

These Host/application statuses are advisory and are separate from Bootstrap's
resource state (`planned`, `creating`, `tab_created`, `launch_submitted`,
`ready`, `released`, `closed`) and execution state.

| Source | Reported words | Meaning here |
| --- | --- | --- |
| Herdr agent-state extension | `working`, `blocked`, `idle` | Current extension publishes these states. It does not report completion as workflow state. **Source: `herdr-agent-state.ts`.** |
| hc OSC 7501 record | `idle`, `working`, `done`, `blocked`, `error` | These are the program's reported words; null means no active status (unreported, cleared, or exited). Pi 1.6.1 reports `app=pi`. Bootstrap must not translate Host status into execution outcomes. **Schema verified — source: `hc schema` (`Status`, `Terminal.status`); Pi behavior documented by Pi docs and binary, with startup observed in a live isolated hc terminal.** |

When `bootstrap_complete` durably saves a result and queues all required handoffs (or none are required), it still calls `ctx.shutdown()` (non-loop nodes) or `park()` (loop-body nodes) before returning `terminate: true` so Pi skips the follow-up acknowledgment model request. Validation errors, cancellation/fail-fast refusals, blocked risk-lane returns, and failed or partial deliveries omit `terminate` and keep the turn open. A parked loop-body agent therefore ends its turn with no follow-up model request while its session stays alive for subsequent revision wake-ups; on revision wake-ups (and Waiting Attempt 1 starts) any queued **Steering notes** are claimed exclusively in FIFO order right before returning the turn message (marking those notes `consumed`, i.e. durably claimed) and appended to the injected turn message without triggering a revision on their own while `systemPrompt` remains byte-identical to attempt 1 (if the startup or revision claim lock times out, those notes are deferred to the mid-flight poll and `bootstrap_complete` guard, recorded as `steer` or `complete_guard`). **Running** **Nodes** poll durable steering records while admitted and active (pausing during **Human wait** until any open **Direction request** is answered and consumed, then polling immediately upon exit; retrying lock timeouts on the next tick; a non-lock record-validation error stops mid-flight polling until the next `before_agent_start` and emits a visible warning without failing the active attempt, whereas startup claims and the `bootstrap_complete` guard remain fail-closed on malformed records (including another node's truncated JSON note) while ignoring unknown fields/versions in valid JSON records belonging to other nodes), claim pending non-cancelled FIFO notes exclusively for the active `attempt_id` right before calling `sendMessage` with `{ deliverAs: "steer", triggerTurn: true }` and authority-boundary framing, and track poll-claimed notes (persisted across `/reload` and cleared on failure) until `message_start`/`context` delivers them into a turn; `bootstrap_complete`'s `tool_call` hook checks for both unclaimed pending notes and any unseen poll-claimed notes (including after poll `sendMessage` failures or late arrivals during generation) before committing completion, blocking completion and presenting the note(s) once in its block reason until addressed, while notes recorded after completion commits never revive finished attempts (staying `pending` on **Parked** **Loop body** nodes until a revision or **Finalization**, and settling `unconsumed` on terminal/cancelled/finalized nodes). Steering counts and scrubbed, bounded note details appear in status/report and Factory inspection, with explicit unavailability when `session_dir_removed` is true ([ADR 0005](../docs/adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md), [ADR 0009](../docs/adr/0009-file-backed-steering-notes-in-turn-messages.md)); Host status remains advisory only and never determines completion or wake eligibility (ADR 0003).

Bootstrap adds no hc status extension. Pi 1.6.1 has a native OSC 7501 reporter. Pi's `terminal-setup.md` documents `working`, `blocked`, `done`, `error`, and `idle`, and says reports are sent only after the terminal confirms support. Run 3 verified hc answers the OSC 7501 query bytes Pi sends; the query was fixture-sent, not sent from Pi. In run 5 (`bootstrap-hc-findings-jRcpfo`), a real Pi process started inside the isolated hc core with `PI_PROGRAM_STATUS` unset and no input; `hc get --json` showed `reported: true` and `status: {app: "pi", state: "idle"}`. This observed Pi's startup report in that isolated terminal, which does not by itself prove Pi's capability query to hc worked end to end. Pi's `environment-variables.md` documents `PI_PROGRAM_STATUS=1` to always report and `PI_PROGRAM_STATUS=0` to disable reporting; otherwise Pi follows the query result.

Pi's installed binary emits fields in `state`, `app`, `kind` (for `blocked`; Pi's blocked callers supply `auth`, `permission`, or `question`), then base64 `msg` order, always terminated with ST (`ESC \`). It sends messages for `blocked` and `error`, and for `working` and `done` when a session name is set; `idle` has no `msg`. It emits `state=clear` when its TUI stops. `clear` is not a word listed in `hc schema`, but run 5 (`bootstrap-hc-findings-jRcpfo`) verified that hc handles it by clearing a seeded idle status (`reported: true`, `status: null`). The same run's fixtures sent exact Pi-shaped ST-terminated reports: hc accepted `blocked` (`kind=auth`, `kind=permission`, and `kind=question`), `working`, `done`, `error`, and `idle`, returning decoded messages in `hc get --json`. A separate Pi-shaped `kind=auth` blocked fixture with valid base64 `msg=` made `hc send` refuse without `--force` (exit 9, `error.kind: "blocked"`, zero delivered bytes). This verifies hc's handling of those fixture payloads. The run did not open a real Pi dialog or drive non-idle Pi transitions, so real non-idle Pi transitions and a real blocked-dialog wake-up remain unverified. If a future or different Pi blocked payload is rejected, a wake-up could reach the open dialog; Redelivery is the only backstop. Host status remains advisory and never determines workflow state (ADR 0003). hc also clears status when the root process exits.

The hc schema documents a 7501 record with `state` and optional `app`, `kind`,
`msg`, `progress`, and `title` (**verified — source: `hc schema` (`Status`)**).
**Verified by live run (hc 0.1.22, `bootstrap-hc-findings-6bLWs8`, `bootstrap-hc-findings-FbreNh`, and `bootstrap-hc-findings-jRcpfo`):**

- **Wire grammar:** `ESC ] 7501 ; state=<word>[:key=value…] ST` where `ST = ESC \` (`\x1b\\`, hex `1b5c`); BEL (`\x07`, hex `07`) is also accepted (`working` BEL and `blocked` BEL produced identical terminal `status` and `hc ls` `"status"`).
- **State words:** `idle`, `working`, `done`, `blocked`, and `error` each work alone (`ESC]7501;state=<word>\x1b\\`), setting `reported: true`, `status: {"state": "<word>"}`, `status_ms`, and `"status": "<word>"` in `hc ls --all --json`.
- **Extra keys:** `app=<s>` (shown as `status.app` in `hc get` and `agent` in `hc ls`), `progress=<int>` (shown as `status.progress` in `hc get`), and `kind=<permission|question|auth>` with `blocked` (all three kinds are live-verified in `status.kind`: `kind=permission` alone and with base64 `msg=`, `kind=auth` with base64 `msg=`, and `kind=question` with base64 `msg=`) are accepted and shown in `hc get --json`. The raw test value `msg=hello` (not valid base64) was rejected with the entire report (`reported: false`, `status: null`, `status_ms: null`; `core.log` stayed empty); `title=Spike` was also rejected. Run 5's Pi-shaped reports with valid base64 `msg=` were accepted; `hc get --json` returned the decoded messages (see below). `message=` is accepted (including with spaces, a colon, UTF-8 unicode, and percent-encoding) and sets `status: {"state": "working"}`, `reported: true`, and `status_ms`, but is not returned in `hc get --json` `status` (its visible effect remains **unverified**). `id=<name>` (both `state=working:id=worker1` and `id=worker1:state=working`) creates `get.records.<name>` (`{"state": "working"}`) and sets `reported: true`, leaving root `status: null` and `hc ls` without `"status"`.
- **Capability query:** sending `ESC]7501;?\x07` (`1b5d373530313b3f07`) or `ESC]7501;?\x1b\\` (`1b5d373530313b3f1b5c`) makes `hc` write `ESC]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth` back on stdin with the matching terminator (`…07` / `…1b5c`); queries already carrying `:states=…` receive no reply.

## hc verification notes

| Behavior | Evidence |
| --- | --- |
| `run`, `ls`, `get`, `kill`, `rm`, `label`, `send`, and `server status` command forms and listed options | **Verified by live run (hc 0.1.22)** for `server status`, `run --bg`, `ls --all --label`, `get`, `kill` (including no-op exit 0 on already-`finished`), `rm`, and `send` (`blocked`, `working`, `done`, non-blocked); `label` command **verified (documented) — source: `hc label --help`**. |
| A terminal address such as `t7` identifies that terminal on its core; returned `address` is the terminal reference; CLI stdout shape of `hc run --json --bg` | **Verified by live run (hc 0.1.22):** `hc run --json --bg` stdout is compact `{address, agent, cwd, name, state, turn}` (without `labels`, `argv`, `created_ms`, `screen`, `cols`, `rows` from `RunResult`); `HcHost.launchNode` only requires `address` (optional `name`). **Source: `hc schema` (`Terminal.address`, `RunResult`).** |
| `hc send` pastes and submits with Enter (`\r`), waits for a person's unfinished draft, and refuses blocked programs unless `--force` | **Verified by live run (hc 0.1.22, `bootstrap-hc-findings-6bLWs8`):** bare text + `\r` delivery on plain raw-mode terminals; without `--force`, `hc send --json` to `blocked` (`1b5d373530313b73746174653d626c6f636b65641b5c`) exits `9`, `error.kind: "blocked"` (`hint`: `"typing would answer its dialog; read its screen first (hc read <t>), or --force"`), delivering 0 bytes (`input.hex: ""`); to `working` exits `0` (`{"started":true,"status":"working","turn":0}`, ~1.0 s), delivered; to `done` exits `0` (`{"started":false,"status":"done","turn":0}`, ~6.0 s), delivered (supporting the 70 s `HC_WAKE_SEND_TIMEOUT_MS` in `HcHost.sendWakeUp`). Bootstrap never passes `--force` and maps `blocked`/9 to `skipped`. **Source: `hc send --help`, `hc --skill`, `hc schema`.** |
| `hc send` note wrapper around submitted text | **Verified by live run (hc 0.1.22) for plain programs:** no `<hc from=… reach=…>` wrapper was added (`wrapped: false`, `reach: null`) from the test runner process, unrelated terminal, parent→child, or child→parent. Caveat: in run 2, the fixture sends ran with `HC_SCOPE` excluded and `reach: null`, so "no wrapper observed" is accurate for those runs, while `HC_SCOPE`-preserving sends (in the full `a–i` run) were not yet run. The `<hc from="…" [reach="…"]>` wrapper is documented (`hc --skill`: "Reports arrive tagged") for template-run agents/notes; **whether a real `pi` agent launched through `hc run … launcher` receives a wrapper is STILL UNVERIFIED** (destination parser keeps accepting bare line or one wrapper). |
| Pi's native OSC 7501 reporter | **Documented by Pi 1.6.1 docs and installed binary; startup verified live (hc 0.1.22, `bootstrap-hc-findings-jRcpfo`):** a real Pi process in the isolated hc core reported `reported: true`, `status: {app: "pi", state: "idle"}` with `PI_PROGRAM_STATUS` unset (which does not by itself prove Pi's capability query to hc worked end to end). Exact Pi-shaped ST-terminated fixtures verified hc accepts and decodes base64 `msg=` for `blocked` (`kind=auth`, `kind=permission`, `kind=question`), `working`, `done`, and `error`, accepts `idle`, and clears a seeded idle status on `state=clear` (`reported: true`, `status: null`). A Pi-shaped `kind=auth` blocked fixture made `hc send` exit `9`/`error.kind: "blocked"` with 0 delivered bytes. Real non-idle Pi transitions and an actual blocked Pi dialog and wake-up remain **unverified**. |
| Name reuse (`name_taken` while live; reusable immediately after `hc kill` before `hc rm`, and after `hc rm`) | **Verified by live run (hc 0.1.22).** |
| Status record fields and state words; exact OSC 7501 byte framing/escaping and `records` by id | **Verified by live runs (hc 0.1.22, `bootstrap-hc-findings-6bLWs8`, `bootstrap-hc-findings-FbreNh`, and `bootstrap-hc-findings-jRcpfo`):** prior minimal state, extra-key, query, and `records` findings above remain; raw, non-base64 `msg=hello` is still rejected. Run 5's Pi-shaped ST-terminated bytes verified decoded base64 `msg=` (`blocked:app=pi:kind=auth:msg=TG9nIGluIHRvIHg=` → `status: {app: "pi", kind: "auth", msg: "Log in to x", state: "blocked"}`; `kind=permission` → `"Confirm action"`; `kind=question` → `"Choose an option"`; `working`/`done` with `UGkgc2Vzc2lvbg==` → `"Pi session"`; `error` with `RmFpbGVkIG9uY2U=` → `"Failed once"`), `idle` without `msg`, and `state=clear` after `idle` (`reported: true`, `status: null`). The installed Pi formatter order is `state`, `app`, `kind` (for `blocked`; Pi's blocked callers always supply `kind`), then base64 `msg`, ST-terminated; those fixture messages contain no control characters. `message=` remains accepted without appearing in `hc get` `status` (**visible effect remains UNVERIFIED**); `id=worker1` continues to populate `get.records.worker1`. **Source: `hc schema` (`Status`), Pi 1.6.1 installed binary.** |
| Isolated-core test recipe and terminal environment inheritance | **Verified by live run (hc 0.1.22):** `hc server start --json` runs under systemd shims with `shimCalls: []` in caller cgroup, `HC_RUNTIME=1` appears only in daemon `/proc/<pid>/environ`, and compared with `isolation.env` `hc` added only `COLORTERM=truecolor`, `HC_SCOPE`, `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, and `TERM_PROGRAM=ghostty` (identical key sets across terminals), while `HC_SESSION`, `HC_SOCKET`, `SHELL`, `TERM`, `HOME`, `PATH`, `LANG`, and `XDG_*` were already in the supplied env and passed through. Whether `hc` injects `HC_SESSION`/`HC_SOCKET` when unset and how nested `hc` calls resolve with unaltered terminal env (`self-probe` in the full `a–i` run) remain **unverified**. |
| Sending while the agent is still booting | **Verified by live run (hc 0.1.22):** `hc send` exits 0 (`{"started":null,"status":null,"turn":0}`) and writes to the PTY immediately; whether early input survives depends on the program's own startup handling (the fixture's 60 ms startup drain discarded it; in cooked mode CR arrives as LF); Redelivery covers it (ADR 0003). |
| Compact `hc ls` label display vs `hc ls --all --json --label` and `hc get --json` | **Verified by live run (hc 0.1.22):** compact human `hc ls` omits labels, `hc ls --all --json --label …` filters by label and returns compact records without labels, and `hc get --json` returns full records including `labels`. |

The remaining unverified items — (1) whether a real `pi` agent launched through `hc run … launcher` receives an `<hc from="…" [reach="…"]>` wrapper, (2) the unaltered-env terminal self-probe (`hc server status --json`, `hc get --json "$HC_TERMINAL_ID"`), whether `hc` injects `HC_SESSION`/`HC_SOCKET` when unset, and `HC_SCOPE`-preserving fixture sends (not selected in run 5), (3) the visible effect of `message=` (accepted by `hc`, not shown in `hc get` `status`), and (4) real non-idle Pi transitions, end-to-end Pi capability-query negotiation, and an actual blocked Pi dialog and wake-up tested end to end — stay explicitly tagged unverified. Run 5 verified startup reporting from a real Pi in an isolated hc terminal and hc's handling of the fixture-sent Pi status payloads.

## Static production typecheck

The `typecheck` suite is a local compiler check, not a Host integration test: `node bootstrap/run-tests.ts typecheck` runs strict, no-emit TypeScript checking against the real declarations shipped with a supported Pi npm package and does not create Host terminals. It also runs between deterministic and runtime when invoking `node bootstrap/run-tests.ts all`; live tests remain opt-in and excluded. A standard binary Pi install ships no TypeScript declarations, so `PI_BOOTSTRAP_TYPECHECK_PI_ROOT` is effectively required; point it at an npm-installed `@earendil-works/pi-coding-agent` package root. `PI_BOOTSTRAP_TYPECHECK_TSC` can override compiler discovery. The check supports Pi 1.5.x through 1.8.0 inclusive and reports out-of-range or mismatched Pi/Pi AI/Pi TUI versions as `UNVERIFIED`. Missing prerequisites print `UNVERIFIED` by default and fail with `--strict`, while compiler diagnostics fail in both modes. The config is temporary and outside the extension checkout. Node 22 declarations do not establish Node 26 type coverage. See the [test runner guide](README.md#tests).

## Live spike procedure

Run this only after the operator approves the live hc check. **Start the live
run from a terminal not hosted by `hc`** (if started from an `hc`-hosted
terminal, the cgroup guard fails closed so the isolated core cannot share or
escape into an `hc` cgroup). From the repository root on Linux, with Node 26+,
`hc`, and util-linux `script` on `PATH`, run:

```sh
env -u PI_BOOTSTRAP_LIVE_HERDR PI_BOOTSTRAP_LIVE_HC=1 \
  PI_BOOTSTRAP_HC_FINDINGS_DIR="$PWD/.scratch/host-backends" \
  timeout 620 node bootstrap/run-tests.ts live
```

To run only a subset of questions (for example `b` and `h`), pass
`PI_BOOTSTRAP_LIVE_HC_ONLY=b,h` (still gated on `PI_BOOTSTRAP_LIVE_HC=1`; unknown
question IDs fail closed; omitting it runs all questions `a–i`). Both full and
filtered runs enforce all isolation guards and teardown.

The suite creates a fresh private directory under `/tmp` (`bootstrap-hc-*`)
with its own `HC_SESSION`, explicit `HC_SOCKET`, HOME, temporary directory, and
XDG config, cache, data, state, and runtime directories. It takes only a
filtered `PATH` (directories needed for `hc`, `herdr-core`, `sh`, `script`, and
`node`, with the scratch `bin/` shim directory placed first) and locale
(`LANG`, `LC_ALL`) from the parent, and sets `SHELL=/bin/sh` and
`TERM=xterm-256color`. `DBUS_*`, `HERDR_*`, `HC_*`, `XDG_*`, and
`INVOCATION_ID` from the parent are never inherited.

**Systemd isolation:** On Linux, `hc server start` can delegate daemon startup
to the user's systemd manager (`systemd-run --user`, `systemctl`, `loginctl`,
`busctl`), which could touch the operator's systemd user manager or collide
with unit names. To prevent this, `<root>/bin` is placed first on `PATH` with
failing (exit 1) logging shims for `systemd-run`, `systemctl`, `loginctl`,
`busctl`, `sudo`, and `pkexec`, expected to fall back to a direct child; only
the live run will show whether it does (it fails safe either way: if `hc`
cannot start without `systemd-run`, the run aborts and reports it). After
`hc server start --json`, `readCoreStatus` verifies the socket path and inode,
reads the core ID and PID from `hc server status --json`, rejects any core
whose `/proc/<pid>/environ` contains `INVOCATION_ID` or does not match the
scratch settings (allowing only `HC_RUNTIME=1` as a daemon marker on the core,
and never `HC_TERMINAL_ID` or any other extra `HC_*`/`XDG_*`/`DBUS_*`/`HERDR_*`),
and requires the core's `/proc/<pid>/cgroup` paths to equal
the test process's own cgroup paths (failing closed with an actionable message
if either belongs to an `hc` or `herdr-core` unit, or if the core moved to any
different cgroup). Terminal operations and server stop require that same
verified identity. Both `/proc/<pid>/cgroup` and the shim call log
(`shim-calls.log`) are recorded in `isolation` findings. All addresses are
local.

**Recorded in prior live runs (`hc 0.1.22`):**
- `hc server start --json` succeeded under the systemd shims with `shimCalls: []`.
- `hc server status --json` and `hc server start --json` stdout both carry
  `core.id`/`core.name` nested under `core`, and top-level `version`, `pid`,
  `uptime_ms`, `live`, `finished`, `holder`, `holders`, `installed_by`,
  `keeps_running_after_logout`, and `logout_linger_user` (confirming ticket
  03's probe requirement of `core.id` and `version`).
- Run 2 verified answers `(a)` (plain raw-mode bare delivery + `\r`, with `HC_SCOPE` excluded on fixture sends), `(c)`
  (isolation recipe, `HC_RUNTIME=1` on daemon only, `hc` adding `COLORTERM=truecolor`, `HC_SCOPE`,
  `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET`, and `TERM_PROGRAM=ghostty` while passing through `HC_SESSION`,
  `HC_SOCKET`, `SHELL`, `TERM`, `HOME`, `PATH`, `LANG`, and `XDG_*`), `(d)` (`hc send` exits 0 and writes to
  the PTY immediately; survival depends on the program's own startup handling — the fixture's 60 ms startup
  drain discarded it, and in cooked mode CR arrives as LF), `(e)` (compact `run`/`ls` vs full `get` and
  label-less PTY `ls`), `(f)` (name reuse after `kill` before `rm`), `(g)` (status shape), and `(i)` (`kill`
  on `finished` exits 0 returning unchanged record). Questions `(b)` and `(h)` failed in run 2 because
  semicolon-delimited `;state=…` and JSON OSC 7501 payloads were not accepted (`status: null`, `reported: false`).
- Run 3 (`hc 0.1.22`, `bootstrap-hc-findings-FbreNh`) verified OSC 7501 capability-query replies (`1b5d373530313b3f07` -> `1b5d373530313b3f3a7374617465733d69646c652c776f726b696e672c646f6e652c626c6f636b65642c6572726f723a6b696e64733d7065726d697373696f6e2c7175657374696f6e2c6175746807`; `1b5d373530313b3f1b5c` -> `…1b5c`; `:states=…` suffix queries got no reply) and that `ESC]7501;state=working\x1b\\` (`1b5d373530313b73746174653d776f726b696e671b5c`) is accepted (`hc get --json` `reported: true`, `status: {"state":"working"}`; `hc ls --all --json` `"status":"working"`). Later multi-key reports (`app`, `msg`, `title`, `progress`, `kind`) left `status` unchanged at `working`, and `(b)` aborted before `(h)` ran.
- Run 4 (`hc 0.1.22`, `bootstrap-hc-findings-6bLWs8`, isolated fresh-terminal probes with `PI_BOOTSTRAP_LIVE_HC_ONLY=b,h`) verified `(b)` and `(h)`: all five minimal state words (`idle`, `working`, `done`, `blocked`, `error`, ST + `working`/`blocked` BEL) work alone (`get` `status: {"state": <word>}`, `reported: true`, `status_ms` set; `ls` `"status": "<word>"`); `app=`, `progress=37`, and `blocked` + `kind=permission` appear in `hc get` `status`; raw `msg=hello` (not valid base64) and `title=` reject the whole record (`reported: false`, `status: null`, `core.log` empty — explaining run 3); `message=` (spaces, `:`, UTF-8, percent-encoded) is accepted without appearing in `hc get` `status` (visible effect unverified); `id=worker1` (`state=working:id=worker1` and `id=worker1:state=working`) populates `get.records.worker1` with root `status: null`; and `hc send --json` without `--force` refuses `blocked` (exit `9`, `error.kind: "blocked"`, 0 bytes delivered), delivers to `working` (exit `0`, `started: true`, ~1.0 s), and delivers to `done` (exit `0`, `started: false`, ~6.0 s).
- Run 5 (`hc 0.1.22`, `bootstrap-hc-findings-jRcpfo`, isolated `b,h` run) verified the exact Pi-shaped ST-terminated report cases. Fixture-sent base64 `msg=` reports for `blocked` (`kind=auth` → `"Log in to x"`, `kind=permission` → `"Confirm action"`, `kind=question` → `"Choose an option"`), `working`/`done` (`"Pi session"`), and `error` (`"Failed once"`) were accepted and `hc get --json` returned their decoded text; `idle` (`state=idle:app=pi`) was accepted without `msg`. A seeded Pi-shaped idle status followed by `state=clear` left `reported: true` and `status: null`. A separate fixture-sent Pi-shaped blocked report (`state=blocked:app=pi:kind=auth:msg=TG9nIGluIHRvIHg=`) was accepted; `hc send --json` without `--force` exited `9` with `error.kind: "blocked"` and delivered 0 bytes. The same run launched the real Pi 1.6.1 binary inside that isolated hc core, with `PI_PROGRAM_STATUS` unset and no user input; hc reported `reported: true`, `status: {"app":"pi","state":"idle"}`. This observed real Pi startup reporting (without proving Pi's capability query end to end) and did not exercise non-idle Pi transitions, open a Pi dialog, or test a wake-up against one.

**Observed by the operator/orchestrator during the first live run (not recorded in findings):**
- The daemon's parent was the init/user manager process, same cgroup as the
  caller, with `HC_RUNTIME=1` in `/proc/<pid>/environ` (the operator's own core
  shows the same).

**Resources created during the live run:**
- Scratch root `/tmp/bootstrap-hc-*` (removed after confirmed core and holder
  exit; retained on failure or unconfirmed stop for diagnosis), containing `bin/`,
  `home/`, `tmp/`, `config/`, `cache/`, `data/`, `state/`, `runtime/`,
  `shim-calls.log`, and fixture mailbox/capture files (`*.boot`, `*.ready`,
  `*.input`, `*.flushed`, `*.request`, `*.response`, `*.release`).
- Disposable PTY fixtures (`bootstrap/test-support/hc-live-terminal.ts`) named
  `probe`, `receiver`, `sender`, `child`, `status`, `booting`, `booting-late-raw`, and
  `other-label`, capturing raw stdin, testing pre-read buffering vs late raw
  mode + 60 ms startup drain, running the unaltered-env terminal self-probe, and emitting candidate OSC 7501 records.
- Non-PTY terminals (`/bin/sleep 240` and `/bin/true`) named `owned`, `reuse`,
  `reuse-after-rm`, and `finished-kill` (probing labels, name reuse, and
  `hc kill` on an already-`finished` terminal for question (i)).
- Findings directory `bootstrap-hc-findings-*` under
  `PI_BOOTSTRAP_HC_FINDINGS_DIR` (or the OS temp directory when unset),
  containing `hc-spike-findings.json` and `hc-spike-findings.md` (including
  partial results if a probe fails).

**Teardown and orphaned core recovery:** The suite kills and removes its
terminals, stops the verified core, and checks that the core PID and all
recorded holder PIDs have exited; on the verified path, a failing
`hc server stop --json` is recorded separately as `stopError` rather than as a
verification failure. If `readCoreStatus` verification fails after
`hc server start --json` (while the socket path and `HC_SESSION` match the
scratch values), teardown falls back to running the isolated
`hc server stop --json` with the scratch environment and then checks that any
valid core PID (`2..0x7fffffff`) recorded from `hc server start --json` has exited
(sending `SIGTERM` only after confirming a non-empty `HC_SESSION` match in
`/proc/<pid>/environ`, and re-reading `/proc/<pid>/environ` to re-verify
`HC_SESSION` immediately before any `SIGKILL`). If verification fails, the run exits early, or
shutdown cannot be confirmed, the suite retains `/tmp/bootstrap-hc-*` and prints
the exact `isolation.stopCommand` (`env -i ... hc server stop --json` using the
isolated env recorded in `isolation.env` in `hc-spike-findings.json`). If a
core or holder PID outlives `hc server stop` after the socket is already gone,
it also prints a `kill <corePid> <holderPids>` hint from
`isolation.teardownPids`. Run that printed command (never `hc server stop` in
your normal environment) to stop an orphaned isolated core.

Use the observed results after the operator's run to update the verification
tags and, if needed, tickets 04, 06, and 07.

## Non-goals

- Remote hc (`hc run --on …`) is out of scope. The CLI option is **verified — source: `hc run --help`**; this contract does not use it.
- Moving the session directory out of the checkout is out of scope.
