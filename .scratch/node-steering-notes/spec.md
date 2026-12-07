# Runtime Steering Notes for Graph Nodes

Status: ready-for-agent. Prepared 2026-12-07 from a `grill-with-docs` session and confirmed testing seams. Vocabulary follows `GLOSSARY.md` (**Agent**, **Run**, **Direct run**, **Software factory**, **Factory definition version**, **Run graph**, **Node**, **Command node**, **Attempt**, **Attempt output**, **Decision node**, **Verdict**, **Loop body**, **Parked**, **Finalization**, **Direction request**, **Human wait**, **Routing choice**, **Steering note**, **Risk lane**, **Learned constraint**, **Constraint proposal**, **Host backend**). Architectural decisions are recorded in ADRs 0001, 0003, 0005, and 0009.

## Problem Statement

Once a Bootstrap **Run** (a **Direct run** or a **Software factory** run) is executing, operators have no way to give targeted runtime instructions to an individual **Agent** **Node**:

1. **No operator-initiated runtime steering**: Human input during execution only exists when an intervention-enabled **Agent** explicitly asks via a **Direction request**, or upfront via project-wide **Learned constraints** read once at launch.
2. **Costly course corrections**: If an operator spots a **Running** **Node** going in the wrong direction, or wants to focus an upcoming **Waiting** or **Parked** **Node** (such as an implementer or a **Decision node** reviewer) without cancelling and restarting the entire **Run**, there is no durable, host-neutral way to deliver that instruction.
3. **No durable audit trail or feedback loop**: Ad-hoc manual interaction in a terminal pane is invisible to `/bootgraph`, `bootstrap_status`, `bootstrap_report`, `/factory inspect`, the read-only Factory web viewer, and post-run **Constraint proposals**, and cannot target **Waiting** or **Parked** **Nodes**.

## Solution

Add **Steering notes** — human-authored runtime instructions attached to a single **Agent** **Node** in an active **Direct run** or **Software factory** run — backed by durable session-directory records claimed exclusively by workers and delivered in turn or trigger messages (ADR 0009):

1. **Dedicated `/bootsteer` slash command**: One human-facing command supporting both a guided interactive flow (pick active **Run** → pick eligible **Agent** **Node** → compose multi-line note in an editor) and fast inline forms (`/bootsteer [task_id] <node_id> <instruction>`, `/bootsteer list`, `/bootsteer cancel`), with active-run defaulting and tab completions.
2. **Lifecycle-aware, at-most-once delivery**:
   - **Waiting** or **Parked** **Nodes** queue notes in FIFO order and receive them in the next **Attempt**'s trigger or revision message (never mutating `systemPrompt`, preserving ADR 0005); adding a note to a **Parked** **Node** never triggers a revision on its own.
   - **Running** **Nodes** poll durable steering records, claim each note exclusively at most once, inject it mid-flight via `steer` delivery so the **Agent** pivots after its current tool call, and guard `bootstrap_complete` so late-arriving unconsumed notes are addressed before submission.
   - **Nodes** in **Human wait** queue steering notes until their open **Direction request** is answered and consumed.
   - **Command nodes** and terminal/finalized **Nodes** reject steering notes; finished attempts are never revived.
3. **Strict authority and content boundaries**: Notes enforce a bounded non-blank text limit (max 2,000 characters, control characters sanitized) and steer execution strictly within the **Node**'s existing assignment, write ownership, **Risk lane** (`closed` approval gates remain enforced), and **Decision node** **Verdict** rules.
4. **Read-only observability across all surfaces**: Surface compact steering indicators in `/bootgraph` and scrubbed, bounded note details in `bootstrap_status`, `bootstrap_report`, `/factory inspect`, and the read-only Factory web viewer (degrading gracefully when `session_dir_removed` is set).
5. **Factory governance integration**: Count a durably consumed **Steering note** on a **Software factory** run as human-intervention eligibility for post-run **Constraint proposals**, without mutating any **Factory definition version**.

## User Stories

### Authoring and `/bootsteer` UX

1. As an operator running a **Direct run** or **Software factory** run, I want to invoke `/bootsteer` with no arguments and be guided through picking the active **Run**, picking an eligible **Agent** **Node** (seeing whether it is `running`, `waiting`, or `parked`), and typing my instruction in a multi-line editor, so that I can steer any node without memorizing IDs.
2. As an operator with only one active **Run** (or one active **Run** attached in `/bootgraph`), I want `/bootsteer` to skip the run picker automatically and `/bootsteer <node_id> <instruction>` to default to that run, so that adding a quick steering note takes minimal typing.
3. As an operator with multiple active **Runs** and no uniquely attached `/bootgraph` run, I want `/bootsteer <task_id> <node_id> <instruction>` to target the named run explicitly and `/bootsteer <node_id> <instruction>` in interactive mode to prompt me to choose the run (or fail clearly if non-interactive), so that notes never land on the wrong run.
4. As an operator typing `/bootsteer` in Pi, I want argument tab completions for subcommands (`list`, `cancel`), active `task_id`s, eligible `node_id`s, and pending `note_id`s, so that I can compose inline commands accurately.
5. As an operator cancelling out of an interactive picker or editor (Esc / empty submission), I want `/bootsteer` to abort cleanly without recording any **Steering note**, so that accidental invocations have no side effects.
6. As an operator running a **Software factory** run, I want **Steering notes** to work through the same `/bootsteer` command without modifying or rebinding the run's **Factory definition version**, so that published factory definitions remain immutable.

### Validation and target eligibility

7. As an operator who passes a **Command node** ID to `/bootsteer`, I want the command to reject it with a clear message explaining that **Command nodes** cannot receive **Steering notes**, so that deterministic command execution stays unchanged.
8. As an operator who passes a terminal or finalized **Node** (such as `success`, `failed`, `cancelled`, `skipped`, or finalized **Loop body** node), I want `/bootsteer` to reject adding a note with a clear reason, so that notes are never silently accepted for a node that cannot run again.
9. As an operator who passes an inactive, already-settled, or unknown **Run** ID or unknown `node_id`, I want `/bootsteer` to reject the request clearly, so that typos never create orphaned steering files.
10. As an operator submitting blank text or whitespace-only text, I want `/bootsteer` to reject the note with a clear validation error, so that empty turns are never injected into an **Agent**.
11. As an operator submitting text longer than 2,000 characters, I want `/bootsteer` to reject the note with a clear error naming the 2,000-character limit, so that runtime steering stays bounded and concise.
12. As an operator pasting text containing unsafe control characters (such as NUL bytes or terminal escape sequences), I want the steering store to reject or sanitize control characters consistently with existing Bootstrap input sanitization, so that transcripts, logs, and UI displays cannot be corrupted.
13. As a system maintainer, I want **Steering notes** to remain strictly human-authored through `/bootsteer` with no coordinator LLM tool registered, so that an orchestrating model cannot silently steer nodes on the human's behalf in v1.

### Waiting, Running, Parked, Human wait, and race semantics

14. As an operator steering a **Waiting** **Node** (not yet started, waiting on inbound **Edges** or a **Join**), I want my **Steering note** to queue durably and be included automatically when that **Node**'s **Attempt** starts, so that the agent begins with my guidance right away.
15. As an operator steering a **Running** **Node** mid-**Attempt**, I want its worker to detect the new durable note automatically and inject it via `steer` delivery after the current tool call finishes, so that the agent pivots immediately without waiting for a full turn chain or restarting the run.
16. As an operator whose **Steering note** lands moments before a **Running** **Node** calls `bootstrap_complete`, I want `bootstrap_complete` to detect the unclaimed pending note, inject it, and block completion until the agent addresses it, so that last-moment steering is not silently dropped.
17. As an operator whose **Steering note** is recorded just after a non-loop **Node**'s `bootstrap_complete` has already committed, I want the note to remain recorded as `unconsumed` and never revive the finished **Attempt**, so that settled outcomes remain authoritative.
18. As an operator steering a **Parked** **Node** inside a **Loop body**, I want the note to queue for the next revision **Attempt** without triggering a revision on its own, so that the **Decision node** still controls loop routing.
19. As an operator whose **Steering note** missed a **Loop body** **Node**'s completing **Attempt** (just before it became **Parked**), I want the unconsumed note to remain `pending` for the next revision **Attempt** if one happens, and settle as `unconsumed` on **Finalization** if no revision occurs, so that loop-body steering is not lost to a tight race.
20. As an operator who adds a **Steering note** to a **Loop body** **Node** that is consumed on Attempt 1, I want the note to be consumed once and not re-injected verbatim on Attempt 2 (since the **Parked** agent keeps its session transcript across revisions per ADR 0005), while staying recorded in durable history, so that revisions avoid duplicate prompt clutter.
21. As an operator adding a **Steering note** while the target **Node** is in **Human wait** (blocked on an open **Direction request**), I want the note to remain queued until the **Direction request** is answered and consumed, so that steering never bypasses or unblocks a pending **Direction request**.
22. As an operator whose **Run** is cancelled or fails while a **Steering note** is still `pending`, I want the note to settle as `unconsumed` and never be claimed by a shutting-down or dead worker, so that cancellation remains clean and deterministic.
23. As a worker reloading or polling repeatedly on the same active **Attempt**, I want exclusive durable claim records to guarantee every **Steering note** is claimed and injected at most once, so that duplicate polls or process restarts never replay the same instruction twice.
24. As an operator running Bootstrap on either the `herdr` or `hc` **Host backend**, I want **Steering notes** to behave identically without relying on Coms push or Host pane typing, so that delivery is independent of terminal multiplexer quirks (ADR 0003, ADR 0009).

### Authority boundaries and prompt hygiene

25. As an operator steering a **Node** with declared write ownership (`write_paths`), I want the **Steering note** to guide execution strictly within the node's existing assignment and write scope without expanding writable paths, so that parallel write isolation remains intact.
26. As an operator steering a **Decision node** (such as a reviewer), I want the **Steering note** to guide what the reviewer inspects without directly binding its **Verdict** or bypassing a `closed` **Risk lane** human-approval requirement, so that **Routing choices** and risk-lane controls stay authoritative.
27. As an **Agent** receiving a **Steering note** that conflicts with my assignment, write ownership, or **Risk lane** constraints, I want explicit framing instructing me to honor everything within my boundaries and surface any unresolvable conflict via a **Direction request** (if enabled) or in my **Attempt output** (failing with conflict detail rather than violating boundaries), so that I never silently violate plan invariants.
28. As a performance-conscious user running multi-node graphs and review loops, I want **Steering notes** to be delivered strictly in trigger, revision, or mid-flight turn messages and never mutated into `systemPrompt`, so that ADR 0005 KV-cache prefix reuse across personas and parked loop revisions stays intact.

### Multiple notes, listing, and cancellation

29. As an operator attaching multiple **Steering notes** to the same **Waiting** or **Parked** **Node**, I want them preserved and delivered together in strict FIFO order when the next **Attempt** claims them, so that sequential refinements read naturally.
30. As an operator sending multiple **Steering notes** to a **Running** **Node** over time, I want each note claimed and injected in FIFO order as it arrives, so that follow-up corrections apply in the order I wrote them.
31. As an operator inspecting notes with `/bootsteer list [task_id] [node_id]`, I want to see each note's ID, target **Node**, effective state (`pending`, `consumed`, `cancelled`, or `unconsumed`), consuming `attempt_id` (when consumed), timestamps, and scrubbed text, so that I always know whether my instruction took effect.
32. As an operator who notices a typo or changes my mind before a **Waiting** or **Parked** **Node** consumes a note, I want `/bootsteer cancel [task_id] [note_id]` (with an interactive picker when `note_id` is omitted) to durably mark that `pending` note as `cancelled` so the worker will never claim it.
33. As an operator attempting to cancel a **Steering note** that has already been `consumed` (or already `cancelled`/`unconsumed`), I want `/bootsteer cancel` to refuse with a clear message explaining its current state, so that consumed audit history remains immutable.

### Visibility across `/bootgraph`, status, reports, `/factory inspect`, and the Factory web viewer

34. As an operator watching a live run in `/bootgraph`, I want a compact steering indicator on nodes that have pending or consumed **Steering notes** (respecting existing layout width and height caps), so that I can see at a glance which nodes have been steered.
35. As an operator checking `bootstrap_status` or `bootstrap_report`, I want structured steering summaries and scrubbed, bounded note details included per node/run, so that both live status checks and post-run reports reflect human steering.
36. As a factory operator running `/factory inspect`, I want steering notes for the inspected run surfaced in scrubbed, bounded form alongside run state and direction requests, so that factory supervision shows all human runtime interventions in one place.
37. As a user browsing the Factory web viewer, I want read-only visibility of each run's scrubbed, bounded **Steering notes** (node, state, consuming attempt, timestamps, text) across live and historical views while the server stays strictly `GET`-only, so that I can audit runtime steering visually without widening the viewer's security boundary.
38. As a user inspecting a run after `bootstrap_cleanup` ran with `delete_session_files=true`, I want the Factory web viewer and inspect surfaces to degrade gracefully when `session_dir_removed` is true (never crashing or falsely claiming zero notes existed when session files are gone), matching existing **Attempt output** degradation.

### Factory governance, retention, and documentation

39. As a factory operator who steered a node during a **Software factory** run that otherwise had no revisions or **Direction requests**, I want the consumed **Steering note** to qualify the finished run as having human-intervention eligibility for post-run **Constraint proposals**, so that recurring runtime steering can be proposed as a reusable **Learned constraint** under human confirmation.
40. As an operator cleaning up a finished run with default `bootstrap_cleanup` (without `delete_session_files=true`), I want steering records to remain preserved alongside reports and manifests, and to be removed only when `delete_session_files=true` is explicitly requested.
41. As a user or maintainer reading Bootstrap documentation, I want the Bootstrap README, Factory guide, Factory web viewer guide, and release notes updated to document `/bootsteer` and **Steering notes** using canonical `GLOSSARY.md` terms (and passing automated doc consistency tests), so that documentation stays accurate and free of avoided synonyms.

## Implementation Decisions

### Steering store module and durable record model

- Create a dedicated steering store module inside the Bootstrap subsystem responsible for recording, listing, cancelling, claiming, and projecting **Steering notes** under the run's session directory (`steering/` subdirectory).
- Every durable steering file enforces the same path-containment and no-symlink regular-file checks used across the session store and factory evidence readers.
- **Note record**: written atomically on creation with a schema version, unique `note_id`, monotonic sequence number (for deterministic FIFO ordering even within the same millisecond), `task_id`, `run_token`, target `node_id`, target `instance_id`, `created_at` ISO timestamp, `author: "human"`, and validated/sanitized `text`.
- **Cancellation record**: cancelling a `pending` note writes a separate atomic cancellation record (`note_id`, `cancelled_at`) only after checking no claim record exists. Because a worker claim uses an exclusive create, if a worker claims the note concurrently while a cancellation is attempted, the claim record wins cleanly: the cancellation check observes the existing claim and reports that the note was already consumed (or if cancellation wins before claim, the worker observes the cancellation record before claiming and skips it).
- **Exclusive claim record**: when a worker consumes a note for an **Attempt**, it creates an exclusive claim record (`publishExclusive`) containing `note_id`, `task_id`, `node_id`, `instance_id`, `attempt_id`, `claimed_at`, and `delivery_mode` (`"startup"` | `"revision"` | `"steer"` | `"complete_guard"`). Exclusive creation guarantees at-most-once consumption across duplicate polls, retries, and `/reload`.
- **Derived effective state**: never mutate historical records to mark terminal expiration. One pure projection function computes each note's effective state from durable records plus observed node/run state:
  - Claim record exists → `consumed` (with `attempt_id`, `claimed_at`, `delivery_mode`).
  - No claim record, cancellation record exists → `cancelled` (with `cancelled_at`).
  - No claim or cancellation record, and the target **Node** can still execute an attempt (`waiting`, `running`, `parked`, or `waiting_for_human` while the **Run** is not cancelled/settled) → `pending`.
  - No claim or cancellation record, and the target **Node** is terminal/finalized or the **Run** is cancelled/settled → `unconsumed`.
- **Integrity handling**: malformed or corrupted steering/claim files surface explicit validation errors rather than silently dropping records, while missing `steering/` directories (for runs without notes) resolve cleanly to an empty list.

### Content validation, sanitization, and scrubbing

- Enforce non-blank trimmed text and a maximum length of 2,000 characters on note creation.
- Sanitize or reject unsafe control characters (rejecting NUL bytes and stripping/rejecting terminal escape sequences consistent with existing constraint and display sanitizers) while preserving normal newlines and tabs for multi-line instructions.
- Provide a scrubbed, bounded display projection helper reused by `/bootsteer list`, `bootstrap_status`, `bootstrap_report`, `/factory inspect`, and the Factory web viewer so secrets/control sequences and oversized snippets never leak into operator UIs.

### Target eligibility and active-run resolution

- Expose steering operations (`addSteeringNote`, `listSteeringNotes`, `cancelSteeringNote`, `listSteerableRuns`, `listSteerableNodes`) through the Bootstrap lifecycle service so both **Direct runs** and **Software factory** runs go through one code path.
- **Eligible targets**: a note may be added only when:
  - The target **Run** exists, is active (not cancelled, settled, or cleaned up with `session_dir_removed`), and has a live session directory.
  - The target `node_id` exists in the run's manifest, has `kind !== "command"` (rejecting **Command nodes** explicitly), and its derived execution state allows a current or future **Attempt** (`waiting`, `running`, `waiting_for_human`, or `parked`).
  - Rejects terminal/finalized nodes (`success`, `partial`, `failure`, `failed`, `blocked`, `skipped`, `cancelled`, finalized loop nodes, or `needs_attention` terminal states) with a descriptive error naming the node's current state.
- **Active-run defaulting**: when `task_id` is omitted:
  - Prefer the uniquely attached active run in `/bootgraph` if present.
  - Otherwise, if exactly one active run exists in the session store, select it automatically.
  - Otherwise, if interactive UI is available, open `ui.select` listing active runs (with task ID, topology/factory context, and active node count); if non-interactive or zero active runs exist, return a clear error.

### Dedicated `/bootsteer` slash command and tab completions

- Register a single top-level `/bootsteer` command in the Bootstrap dispatcher extension (available outside worker sessions, matching `/boot` and `/bootgraph`). Do not register any coordinator LLM tool for steering in v1.
- Supported invocations:
  - `/bootsteer` → interactive guided flow: resolve/select active **Run** → `ui.select` eligible **Agent** **Node** (showing `node_id`, persona, current state `running`/`waiting`/`parked`/`human-wait`, and pending/consumed note count) → `ui.editor` for multi-line instruction entry → record note and notify with `note_id`, target node, and delivery expectation (mid-flight vs queued).
  - `/bootsteer <node_id> <instruction>` → fast inline path using active-run defaulting (or `ui.select` if multiple runs are active interactively). Disambiguate `<task_id> <node_id> <instruction>` cleanly by checking whether the first token matches a known `task_id` (or reserved subcommands `list` / `cancel`).
  - `/bootsteer list [task_id] [node_id]` → display formatted table/summary of recorded notes with `note_id`, `node_id`, effective state, consuming `attempt_id`, timestamp, and scrubbed text.
  - `/bootsteer cancel [task_id] [note_id]` → cancel a `pending` note; when `note_id` is omitted interactively, open `ui.select` over currently `pending` notes for the resolved run. Reject cancelling non-`pending` notes clearly.
- Implement `getArgumentCompletions` on `/bootsteer` suggesting `list`, `cancel`, active `task_id`s, eligible `node_id`s for the resolved run, and `pending` `note_id`s after `cancel`.

### Worker steering pickup, mid-flight delivery, and race guards

- **Prompt formatting & authority framing**: format claimed **Steering notes** in a dedicated clearly-delimited block (including `note_id`, timestamp, and note text, in FIFO order when bundled) accompanied by a concise authority reminder: the note guides execution within the node's existing assignment, write ownership, **Risk lane**, and **Decision node** **Verdict** rules; it cannot alter graph topology, expand write scope, bypass `closed` approvals, or directly bind a verdict; if an unresolvable conflict exists, ask via `bootstrap_request_direction` (if enabled) or report the conflict in `bootstrap_complete` (`failure` if unable to proceed safely).
- **ADR 0005 preservation**: never include **Steering notes** in `systemPrompt`. All notes are injected strictly into turn messages (startup trigger message, loop revision message, or mid-flight `steer` message).
- **Startup and revision pickup (Waiting and Parked nodes)**:
  - When a **Node** is admitted for Attempt 1 (from `waiting`) or a revision Attempt `N` (from `parked`), atomically claim all currently `pending` non-cancelled FIFO notes for that node bound to the new `attempt_id` (`delivery_mode: "startup"` or `"revision"`) and append the formatted steering block to the attempt's trigger/revision message.
  - Adding a note while a node is **Parked** does not send any wake-up or trigger a revision; the note waits passively until either a **Decision node** rejects and initiates a revision attempt (which claims it) or **Finalization** closes the loop (settling the note as `unconsumed`).
- **Mid-flight polling while Running**:
  - Run a lightweight steering poll timer inside the worker (alongside `cancelTimer` and `failFastTimer`, e.g., every ~500ms, `unref`'d, cleared on completion/park/shutdown).
  - Polling runs only when the worker is released, admitted, actively running an attempt, not completed/parked, not in `holdForAttention`, and **not in Human wait** (`waitingForHumanSince === undefined` and no open **Direction request**).
  - When pending notes are found, claim them in FIFO order bound to the active `attempt_id` (`delivery_mode: "steer"`) and inject them into the live Pi session via `pi.sendMessage` with `{ deliverAs: "steer", triggerTurn: true }` so Pi pivots right after the active tool call.
  - When a **Direction request** resolves and the attempt exits **Human wait**, trigger an immediate steering poll check so any notes queued during **Human wait** are picked up right away before ordinary work continues.
- **`bootstrap_complete` race guard**:
  - Inside the worker's `tool_call` hook for `bootstrap_complete` (after verifying no open **Direction request** and before committing completion), check the durable steering directory for any unclaimed, uncancelled `pending` notes for this node.
  - If one or more pending notes exist, claim them in FIFO order bound to the active `attempt_id` (`delivery_mode: "complete_guard"`), inject them via `steer` (or include their full formatted text directly in the block reason and ensure they are recorded in the turn), and return `{ block: true, reason: ... }` instructing the **Agent** to address the newly arrived **Steering note**(s) before calling `bootstrap_complete` again.
  - Once `bootstrap_complete` has already committed a completion record, no further notes may be claimed for that finished attempt.

### Visibility across `/bootgraph`, status, reports, and `/factory inspect`

- **Run graph (`/bootgraph` and graph widget)**: extend the graph view model node metadata with optional steering counts (`pendingSteering`, `consumedSteering`) and render a compact, width-safe steering badge/marker on nodes that have pending or consumed notes without disturbing layout caps or clean graphs that have zero notes.
- **`bootstrap_status` and `bootstrap_report`**: include per-node steering counts and a bounded, scrubbed list of steering notes (ID, node, effective state, consuming attempt, created/claimed/cancelled timestamps, scrubbed text) in both structured JSON details and human-readable summaries.
- **`/factory inspect`**: surface the run's steering notes (scrubbed and bounded) alongside existing run status, attempts, and direction requests.

### Read-only Factory web viewer integration

- Extend the Factory web viewer's read-only data reader (`live`, `inspect`, and run `output` payloads) to read steering notes from the run's session directory via the shared steering projection helper and sanitize/bound all text fields.
- Display steering notes in the viewer UI alongside node/run inspection details (showing target node, effective state badge, consuming attempt, timestamp, and scrubbed text).
- Keep the HTTP server strictly `GET`-only (any non-`GET` method continues returning `405 Method Not Allowed`).
- When `manifest.session_dir_removed` is true (or the session directory is missing after cleanup), report explicit steering unavailability metadata rather than throwing or fabricating an empty list, matching existing **Attempt output** degradation.

### Factory constraint-proposal eligibility integration

- Update the post-run **Constraint proposal** eligibility verifier used by `factory_propose_constraint` so that a finished factory run with at least one durably `consumed` **Steering note** satisfies human-intervention eligibility (`kind: "intervention"`).
- Use a canonical evidence reference format (`steering:<note_id>`) verified directly against the run's durable steering note and claim records (checking `task_id`, `node_id`, `attempt_id`, and valid claim presence) so forged or unconsumed/cancelled notes cannot unlock eligibility.
- Keep existing `factory_constraint_proposals` SQLite schema version 12 and record-digest validation intact (no schema migration required because `kind: "intervention"` and `evidence_ref` already accommodate intervention evidence references).

### Cleanup retention, Host neutrality, and documentation

- **Cleanup retention**: steering records live inside `.pi/agent-sessions/<task_id>/steering/`, so `bootstrap_cleanup` preserves them by default alongside manifests and reports and deletes them only when `delete_session_files=true` is explicitly requested.
- **Host neutrality**: neither recording nor claiming a steering note touches `herdr` or `hc` commands or Coms sockets, so both **Host backends** behave identically.
- **Documentation & tests**: update the Bootstrap README, Factory guide, Factory web viewer guide, and release notes to document `/bootsteer`, **Steering notes**, their authority boundaries, and constraint-proposal eligibility, and extend automated documentation consistency tests so glossary rules (including avoiding "comment", "directive", and "prompt patch") are enforced.

## Testing Decisions

A good test verifies observable external behavior at the highest practical seam — slash-command UX, durable session records, worker message injection and tool-call blocking, factory proposal eligibility, HTTP viewer responses, and real-Pi provider requests — without coupling to private helper internals.

Four existing seams cover the entire feature with no new test harnesses required:

1. **Dispatcher & `/bootsteer` command seam** (prior art: dispatcher tool/command tests and graph-view snapshot tests):
   - Register the real Bootstrap dispatcher extension against the recording Pi API stub (`commands`, `ui.select`, `ui.editor`, `ui.notify`, `getArgumentCompletions`, `bootstrap_status`, `bootstrap_report`, `bootstrap_cleanup`, `/bootgraph`).
   - Verify guided interactive `/bootsteer` flow (single-run auto-skip, multi-run picker, node picker with state labels, Esc/cancel no-op), inline `/bootsteer [task_id] <node_id> <instruction>` disambiguation, `/bootsteer list`, `/bootsteer cancel` (cancelling `pending`, rejecting `consumed`/`cancelled`), and tab completions.
   - Verify validation errors for blank text, >2,000-char text, unsafe control characters, **Command nodes**, terminal/finalized **Nodes**, and inactive/unknown runs.
   - Verify `/bootgraph` renders compact steering indicators within width/height caps and leaves unsteered graphs unchanged; verify `bootstrap_status` and `bootstrap_report` include scrubbed/bounded steering data; verify default `bootstrap_cleanup` preserves steering files while `delete_session_files=true` removes them.

2. **Worker runtime seam** (prior art: worker hook tests and review-loop tests):
   - Register the real Bootstrap worker extension on a temp session directory against the recording Pi worker stub (`sendMessage`, `input`, `before_agent_start`, `tool_call`, `bootstrap_complete`, `bootstrap_request_direction`).
   - Verify **Waiting** and **Parked** nodes claim pending FIFO notes exclusively on attempt start/revision and append them to trigger/revision messages while keeping `systemPrompt` byte-identical (ADR 0005), and verify adding a note to a **Parked** node does not trigger a revision.
   - Verify **Running** nodes poll pending notes, claim each note exclusively at most once across repeated polls and reloads, and deliver via `sendMessage(..., { deliverAs: "steer", triggerTurn: true })`.
   - Verify the `bootstrap_complete` guard blocks completion and delivers any unclaimed pending note that arrived right before submission, and allows completion once addressed.
   - Verify **Human wait** queues notes while a **Direction request** is open and delivers them only after the request is answered and consumed.
   - Verify attempt-finishes-first races: unconsumed notes stay `pending` on a **Parked** loop node until revision or **Finalization**, and settle `unconsumed` on terminal/cancelled nodes without reviving finished attempts.
   - Verify authority framing in injected messages and verify a **Steering note** never bypasses `closed` **Risk lane** enforcement or binds a **Decision node** **Verdict**.

3. **Factory & read-only web viewer seam** (prior art: factory constraint-proposal tests and factory web viewer live/inspect/output tests):
   - Drive real SQLite factory runs + session directories through `factoryOperations` (`/factory inspect`, `factory_propose_constraint`) and the real read-only HTTP web viewer (`createViewerReader` / `startViewer`).
   - Verify a consumed **Steering note** qualifies a finished factory run for post-run **Constraint proposals** (`kind: "intervention"`, `evidence_ref: "steering:<note_id>"`), while `cancelled` or `unconsumed` notes do not.
   - Verify `/factory inspect` and viewer endpoints expose scrubbed, bounded steering notes without mutating any **Factory definition version**, enforce `405` on non-`GET` requests, and degrade gracefully when `session_dir_removed` is true.

4. **Real-Pi provider-request & documentation seam** (prior art: isolated real-Pi provider-request capture tests and documentation consistency tests):
   - Launch a real Pi worker against the local fake provider to confirm `systemPrompt` stays byte-identical when **Steering notes** are queued at startup or delivered mid-flight via `steer`, and confirm mid-flight `steer` delivery reaches the provider on the active attempt.
   - Extend documentation consistency tests to verify `/bootsteer` and **Steering note** documentation across README, Factory guide, Factory web viewer guide, and release notes while enforcing `GLOSSARY.md` avoided terms.

## Out of Scope

- Exposing a coordinator LLM tool (such as `bootstrap_steer`) — **Steering notes** are strictly human-authored in v1.
- Adding write/POST endpoints to the Factory web viewer (it remains strictly `GET`-only).
- Run-wide broadcast steering notes targeting all nodes at once (each note targets one explicit `node_id`).
- In-place editing of **Steering notes** (operators cancel a `pending` note and add a replacement; `consumed` notes are immutable).
- Steering **Command nodes** or re-opening/reviving terminal or finalized **Nodes**.
- Triggering a **Loop body** revision directly by attaching a **Steering note** to a **Parked** node.
- Modifying any published **Factory definition version** or letting steering notes bypass write ownership, `closed` **Risk lane** approvals, or **Routing choice** verdict binding.
- Turning the `/bootgraph` passive widget into an interactive modal overlay.

## Further Notes

- `GLOSSARY.md` (**Steering note** and **Constraint proposal**) and ADR 0009 (`docs/adr/0009-file-backed-steering-notes-in-turn-messages.md`) were already recorded during `grill-with-docs` and verified against `docs.test.ts`.
- During the real-Pi runtime verification slice, double-check exact Pi runtime semantics for `pi.sendMessage(..., { deliverAs: "steer", triggerTurn: true })` both during an active multi-tool turn and when a worker is between tool calls, so the `bootstrap_complete` guard and mid-flight delivery interact cleanly without duplicate turns.
