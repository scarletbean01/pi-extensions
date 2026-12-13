# Bootstrap Software Factory: Alignment Analysis & Roadmap

This document evaluates the Bootstrap **Software factory** extension against two external references and the repository's own production code:

1. **Factory's Claude Platform case study** (`https://claude.com/customers/factory`) and linked **Code Droid technical report** (`https://www.factory.ai/news/code-droid-technical-report`).
2. **Florian Bruniaux's _Agentic Software Factories: Orientation Map_** (`https://github.com/FlorianBruniaux/claude-code-ultimate-guide/blob/main/guide/workflows/agentic-software-factories.md`).

Terminology follows [`GLOSSARY.md`](../GLOSSARY.md) (**Persona**, **Agent**, **Skill**, **Allowed skills**, **Software factory**, **Factory definition version**, **Factory input**, **Launch attempt**, **Capacity hold**, **Operator clearance**, **Run**, **Direct run**, **Run graph**, **Node**, **Command node**, **Attempt**, **Attempt output**, **Attempt status**, **Decision node**, **Verdict**, **Loop body**, **Parked**, **Finalization**, **Direction request**, **Human wait**, **Routing choice**, **Steering note**, **Risk lane**, **Learned constraint**, **Constraint proposal**, **Host**, and **Host backend**). This is an architectural analysis and roadmap document only; it changes no runtime code or ADRs.

---

## 1. Executive Thesis & Spectrum Placement

### Where Bootstrap Software Factory sits on the 6-level spectrum

Mapped onto the Orientation Map's six-level progression (Level 0 single session → Level 1 `/batch` → Level 2 Agent Teams → Level 3 Dynamic Workflows → Level 4 Plan-Validate-Execute Pipeline → Level 5 third-party orchestrators → Level 6 closed commercial factories such as Factory.ai, Maleus, Blitzy, and Devin):

**Bootstrap Software Factory is a local-first, self-hosted persistent DAG control plane bridging Level 4 and Level 5.** Rather than chasing Level 6 cloud-platform breadth, it solves the exact governance gap the Orientation Map identifies as the primary reason teams buy closed platforms — *durable auditability, deterministic merge/routing gates, bounded stop-the-line budgets, and non-LLM human approval controls* — while running directly on local Pi sessions over `herdr` or `hc` ([ADR 0004](adr/0004-nodes-launch-through-a-host-seam.md)).

### Core Architectural Thesis

1. **Bootstrap already outperforms single-session `/goal` loops and most Level 5 orchestrators on execution integrity.**
   - Unlike Claude Code's `/goal` primitive (Orientation Map §7.1), where a fast LLM grades completion from conversation prose and can be satisfied by a confident summary, a 2-node Bootstrap loop (`implementer` → `Command node` **Decision node**, [ADR 0007](adr/0007-command-decision-node-verdicts.md)) executes deterministic `argv` checks (`shell: false`) at **zero evaluator tokens**, separates actionable test failures (`reject_exit_codes` → bounded revision) from broken tooling (`signal` / spawn error → immediate `failure`, zero budget wasted), and enforces path-derived **Risk lanes** ([`lanes.ts`](../bootstrap/lanes.ts)).
   - Unlike stateless fresh-worker-per-retry loops (which discard prompt caches on trivial fixes) or unbounded single-context loops (which accumulate context rot), Bootstrap combines **two timescales of context**: KV-cached **Parked** revisions ([ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md)) for tactical fixes (`attempt 1..k`) and **clean-slate fresh-input escalation** on loop exhaustion ([`factory-direction.md`](factory-direction.md#L24-L32)) for strategic pivots.
2. **P0 hardened the local verification substrate before adding cloud features.**
   - The former 5,000-file / 64 MiB snapshot cliff is closed for current verification v3 and lane v2: they use the shared byte-exact `captureSnapshot` path (250,000 files, 512 MiB, 30 s bounds), not the legacy-only `snapshotScope` wrapper. Ticket 15 measures a complete 100,000-file / 97.66 MiB capture.
   - Blocking Write scope rejects attributable net changes outside an Attempt's `write_paths`; protected-test blueprints that deliberately keep tests outside the implementer's scope are P1. Neither is a filesystem sandbox.
   - Factory operations and run lifecycle are split by workflow, and `all` includes strict production typechecking. P0 keeps SQLite `v13`, manifest `v9`, and the dispatcher tool-schema ceiling unchanged (`24,591 / 24,882` chars in [`tools.test.ts`](../bootstrap/tools.test.ts#L102)).
3. **Smart alignment therefore means:** harden verification fidelity and structural seams first (**P0**), ship curated SDLC Droid blueprints with protected specification tests and upstream acceptance-gap auditing at **zero SQLite/manifest schema cost** (**P1**), add numerator + denominator quality/value telemetry (**P2**), scale subsystem memory lazily without busting [ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) KV caches (**P3**), and isolate concurrent checkouts via opt-in worktrees and OS sandboxes without conflating the two (**P4**).

---

## 2. Operating-Model Responsibility Matrix

The Orientation Map defines a software factory not as a product, but as a six-part responsibility and evidence split (*"agents do the work, humans provide the gates"*).

| Responsibility (Orientation Map) | Accountable Owner | Shipped Bootstrap Mechanism | Authoritative Durable Evidence | Real Gap & Failure Mode |
| --- | --- | --- | --- | --- |
| **1. Intent, scope, and risk tolerance** | Human operator / intent author | `/factory publish`, `/factory update`, `/factory submit`, `.pi/bootstrap.json` `"lanes"` & `graph.ceilings`, target-bound interactive UI confirmations | Immutable `factory_versions` (`v1..vN`), `factory_inputs` receipts (`16 KiB` verbatim brief), `manifest.json` v8 lane & limit records | Briefs are untyped prose; no built-in read-only auditor checks whether written tests actually cover every brief criterion (tests can exit `0` while missing the point) |
| **2. Bounded execution** | Runtime harness & **Run graph** | Agent-driven DAG ([ADR 0001](adr/0001-agents-drive-graph-execution.md)), isolated launch ([ADR 0006](adr/0006-isolated-agent-launch-default.md), [ADR 0008](adr/0008-no-ambient-skills-by-default.md)), `max_revisions` (1–10), `max_total_attempts`, per-attempt timeouts (paused during verified **Human wait**), `write_paths` plan-order serialization, `/bootsteer` runtime **Steering notes** ([ADR 0009](adr/0009-file-backed-steering-notes-in-turn-messages.md)) | `manifest.json`, exclusive `handoff`/`claim` & `finalize` files, `steering/` notes & exclusive claims, `upstream-index.json`, `factory-coordination.sqlite` `(dev, ino)` holds | Known overlapping writers serialize; blocking Write scope or active Risk lanes require exclusive observation among updated participants. Factory capacity still allows one managed run per physical checkout. |
| **3. Mechanical verification** | Repository harness / policy engine | `kind: "command"` **Command nodes** & command **Decision nodes** ([ADR 0007](adr/0007-command-decision-node-verdicts.md)), `bootstrap_verify` before/after snapshots, `output_contract` + SHA-256 artifact checks, deterministic **Risk lanes** ([`lanes.ts`](../bootstrap/lanes.ts)) | `command_evidence` (`exit_code`, `signal`, `duration_ms`, `.pgid.json`), `.verification.json`, `<reviewer>.1.lane-before.json` & `<reviewer>.<n>.lane-after.json` | Blocking Write scope rejects attributable out-of-scope net changes, not the underlying filesystem writes. Incomplete snapshots cannot establish a pass. |
| **4. Ambiguous exception or high-impact release** | Named human or pre-authorized policy | `bootstrap_request_direction` + `/factory respond` **Routing choices**, `closed` **Risk lane** mandatory human `route: "approve"`, exhaustion escalations (`retry` / `takeover` / `discard`), `/factory clear` **Operator clearance** | `factory_direction_requests` (`response_recorded` vs `consumption`, `route_binding`, manager incarnation ID), digest-verified `clearance` records | **Risk lanes** gate approval at a fixed **Decision node**; they cannot skip/spawn lighter vs. heavier reviewer subgraphs dynamically because all nodes launch eagerly at release ([ADR 0001](adr/0001-agents-drive-graph-execution.md)) |
| **5. Future process improvement** | Versioned improvement loop | `factory_propose_constraint` (post-run, gated on verified revision or human-response provenance) + human `/factory review-proposal`, `retire-constraint`, `resolve-conflict` writing `.pi/constraints.json` | `factory_constraint_proposals` (SQLite v12, `record_digest`, `eligibility_json`), `manifest.json` v9 `learned_constraints` (`digest`, `used_ids`) | No held-out / replay verification of candidate rule diffs before promotion ("candidate diff and held-out evaluation"), and `.pi/constraints.json` caps at 32 active single-line rules (`<= 2 KiB`) |
| **6. Whether shipped change delivered intended value** | Author of intent (product / lead) | **Unmodeled.** Factory lifecycle terminates at run **Settlement** / **Operator clearance** (with on-demand read-only `bootstrap_report` regeneration; factory runs never write `report.json` or `report.md`) | None after settlement | Zero post-settlement tracking of merged vs. reverted changes, escaped defects, or pre-declared product/adoption signals |

---

## 3. Deep Alignment Against `claude.com/customers/factory` (Factory Droids)

The `claude.com/customers/factory` case study and linked Code Droid technical report describe autonomous **Droids** built around Eno Reyes's cognitive decomposition (*planning, subgoal decomposition, reflection on failure, task refinement while acting, short- and long-term memory, information retrieval, and tool use*), powered by multi-model tiering (frontier reasoning models such as Opus paired with fast high-volume models such as Haiku).

> **Evidence discipline (Orientation Map §2 & §5):** Factory's published impact figures (550,000 hours saved, 20% cycle-time reduction, 3x code-churn reduction) are vendor-reported aggregates without customer-published baselines or defect-escape denominators, while field reports place unsupervised agent defect rates at ~1.5x–2x human code. Alignment must target **verifiable architectural mechanisms**, never unverified autonomy claims.

| Cognitive / Product Dimension | Factory (`claude.com/customers/factory` & Technical Report) | Bootstrap Software Factory Reality | Architectural Tension & Smart Alignment Path |
| --- | --- | --- | --- |
| **Multi-model tiering & deterministic offloading** | Opus for planning/complex decisions; Haiku for fast high-volume steps; dynamic subtask routing | Per-persona `model:` + `thinking:`, project/global `modelAliases` in `bootstrap.json`, plus **zero-token `kind: "command"` nodes** ([ADR 0007](adr/0007-command-decision-node-verdicts.md)) | **Advantage Bootstrap** on deterministic steps (0 model tokens vs. Haiku calls). Missing only standardized `fast` / `build` / `reason` alias conventions and starter blueprints |
| **Planning & subgoal decomposition** | Upfront plan generation & spec approval before writing code; structured milestone/feature criteria | Static pre-validated DAGs (`topology: "graph"`), `output_contract` schemas, dry-run `plan_id` staging; dynamic graph mutation forbidden ([`GRAPH-SPEC.md`](../GRAPH-SPEC.md)) | Keep static DAGs ([ADR 0001](adr/0001-agents-drive-graph-execution.md)), but ship a first-class **Scout → Planner (structured `subgoals` + `acceptance_map`, optional `bootstrap_request_direction` spec gate) → Build → Verify** blueprint |
| **Reflection on failure & context hygiene** | Reflects on intermediate failures; Mission workers isolate tasks in clean slates while validators stay independent | **Two-timescale hybrid + live steering:** in-loop **Parked** agents preserve live KV-cached transcripts across bounded revisions ([ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md)); `/bootsteer` ([ADR 0009](adr/0009-file-backed-steering-notes-in-turn-messages.md)) injects mid-flight **Steering notes** in turn messages; exhausted loops escalate to human-confirmed fresh-brief FIFO submissions | **Strong.** Preserve the hybrid (KV-cache speed for 1–3 tactical revisions, `/bootsteer` for live pivots, clean slate after exhaustion) and track steering frequency in P2 telemetry |
| **Short-term & long-term memory + codebase retrieval** | Short- and long-term memory structures plus structural codebase comprehension (*HyperCode*) across large enterprise repos | **Short-term:** parked transcripts + `bootstrap_read_input` (`task_input`, `upstream_index`, `result`, `artifact`). **Long-term:** `.pi/constraints.json` (`<= 32` active single-line rules, `<= 2 KiB` brief cap) + unpinned Pi **Skills** | Never stuff repo maps into `systemPrompt` (breaks [ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md)). Split long-term memory into always-on `.pi/constraints.json` rules vs. **digest-pinned lazy subsystem shards** (comparing `bootstrap_read_input` extension vs. pinned project **Skills** — see §6 P3) |
| **Code Droid** (ticket → plan → verified PR) | Ingests Jira/Linear tickets, plans, edits, validates via tests, opens PRs | Raw JSON `/factory publish` ([`draft.ts`](../factory/draft.ts)) + manual plain-text `/factory submit` ([`editor.ts`](../factory/editor.ts)); local checkout edits only | Ship valid `code-droid` templates (respecting [`decisions.ts`](../bootstrap/decisions.ts) disjoint-loop rules — see §6 P1) + protected specification-test split + thin external CLI ticket/PR adapters |
| **Review Droid** (PR context & inline review) | Contextualizes PRs, leaves inline comments, reduces human review load (echoed by Botify's finding that *first review* was its highest-ROI agent workflow) | Generic read-only personas and `output_contract`; dry-run warns when read-only nodes retain `edit`/`write` tools ([`README.md`](../bootstrap/README.md#L210)) | Ship a `review-droid` fan-out blueprint (domain reviewers + scratchpad mutation-probe verifier + join synthesizer + `acceptance-auditor`) with strict read-only tool policies |
| **Enterprise repository scale & concurrency** | Operates concurrently across repositories with hundreds to thousands of engineers | **Capture and performance bounds:** (1) 1 active run per `(dev, ino)` checkout (`factory-coordination.sqlite`); (2) snapshot completeness is bounded at 250,000 files / 512 MiB / 30 s; Ticket 15 sets a 5,000 ms end-to-end benchmark ceiling for 100k-file capture plus comparison | Use bounded, byte-exact shared filesystem snapshots (P0; 100k-file latency measured) before adding opt-in per-run git worktrees (**P4**) |
| **Measured SDLC outcomes** | Tracks time saved, cycle-time delta, and code-churn reduction | On-demand per-run `node_counts` (`attempts`, `rollbacks`) only ([`factory-guide.md`](factory-guide.md#L208-L214)); no cross-run rollup or token ledger in `.result.json` | Add read-only cross-run telemetry pairing speed/cost numerators with first-pass, rollback/churn, check-failure, escalation, and post-settlement defect denominators (**P2**) |

---

## 4. Five Governance Questions & Technical Self-Audit

The Orientation Map (§4–5) warns that README claims mean nothing unless verified at the exact runtime entry point (citing Fusion's 986-line adversarial verification module imported via `import type` only, and 727k LOC of velocity outrunning architecture). Below is a code-verified audit of Bootstrap Software Factory's non-test source files.

### 4.1 Audit Against the Five Governance Questions

1. **Deterministic gate, or LLM self-grading?** — **Wired, with cooperative rather than OS-enforced isolation.**
   - *Wired in production:* **Command nodes** and command **Decision nodes** ([`command-runner.ts`](../bootstrap/command-runner.ts), [ADR 0007](adr/0007-command-decision-node-verdicts.md)); snapshot-backed `bootstrap_verify` ([`worker.ts`](../bootstrap/worker.ts#L3116), [`verification.ts`](../bootstrap/verification.ts)); and deterministic path-based **Risk lanes** (`captureLaneSnapshot` at [`worker.ts`](../bootstrap/worker.ts#L2139) & [`command-runner.ts`](../bootstrap/command-runner.ts#L851); `evaluateDecisionApprovalRiskLane` at [`worker.ts`](../bootstrap/worker.ts#L2535) & [`command-runner.ts`](../bootstrap/command-runner.ts#L1177)).
   - *Test integrity:* A passing test cannot substitute for passing Write scope evidence in blocking mode. The default is warning-only; a graph must opt in and declare the implementer's scope to exclude protected tests.
   - *Shared-checkout attribution:* Blocking Write scope uses checkout-exclusive Attempt observations. Active Risk lanes protect the cumulative loop baseline through finalization. Different checkouts can continue; non-participating processes can still interfere.

2. **Is there a stop-the-line mechanism?** — **Strong Pass.**
   - `max_revisions` (`1..10`) and `max_total_attempts` enforce hard ceilings from `bootstrap.json` ([`decisions.ts`](../bootstrap/decisions.ts#L80-L94)); exhausted loops settle into `on_exhausted` (`needs_attention` / `failed`) and raise durable exhaustion **Direction requests** ([`factory-direction.md`](factory-direction.md#L23-L32)); `/factory stop` fences new admissions/launches; uncertain launches or unconfirmed `.pgid.json` process-group kills hold capacity fail-closed until `/factory settle` or human `/factory clear` ([`factory-settlement.md`](factory-settlement.md)).

3. **Is every decision traceable?** — **Strong Pass on execution & governance; gap on git/post-merge linkage.**
   - `factory_versions` freezes topology, prompts, resolved `provider/model` + thinking level, and tool/skill/extension/MCP/context policies ([`factory-versions.md`](factory-versions.md#L39-L40)); `release.json` + SQLite super-journal commits bind `bound_version`, `release_token_digest`, and `release_nonce_digest` ([`factory-launch.md`](factory-launch.md#L30-L33)); `manifest.json` v9 pins `.pi/constraints.json` SHA-256 `digest` and `used_ids`; `factory_direction_requests` and `factory_constraint_proposals` record actor session/incarnation IDs and row digests; `/factory delete` retires without purging ([ADR 0002](adr/0002-deleting-a-factory-retires-it.md), SQLite v13).
   - *Gap:* Neither `WorkerReady` nor `WorkerCompletion` ([`session-store.ts`](../bootstrap/session-store.ts#L338-L383)) records Pi's JSONL transcript path, token/cache counters, or resulting git commit SHAs.

4. **Does the spec stay authoritative after the first generation?** — **Engine definitions: yes. Product intent: partial.**
   - Queued **Factory inputs** stay bound to their admission-time `bound_version` across `/factory update` and `/factory restore`, and [`docs.test.ts`](../bootstrap/docs.test.ts) mechanically verifies this extension's own docs against registered commands and tool schemas.
   - For target repositories operated *by* a factory, plain-text briefs have no machine-checked link between stated acceptance criteria and the tests exercising them.

5. **Is every advertised verification feature wired into the production code path?** — **Audited below.**

| Mechanism | Non-Test Wiring Status | Production Call Sites Verified | Hard Operational Boundary |
| --- | --- | --- | --- |
| **Command nodes & exit-code verdicts** | **Wired** | [`command-runner.ts`](../bootstrap/command-runner.ts) (`spawn(..., { shell: false })`, `.pgid.json` kill verification) | Child processes calling `setsid()` escape original process-group tracking ([`factory-guide.md`](factory-guide.md#L60)) |
| **Snapshot check freshness (`bootstrap_verify`)** | **Wired** | [`worker.ts`](../bootstrap/worker.ts), [`verification.ts`](../bootstrap/verification.ts), [`evidence.ts`](../bootstrap/evidence.ts) | Incomplete captures fail closed at 250,000 files / 512 MiB / 30 s; complete 100k-file captures are benchmarked |
| **Path-derived Risk lanes (`contained`/`wide`/`closed`)** | **Wired** | `captureLaneSnapshot` ([`worker.ts`](../bootstrap/worker.ts#L2139), [`command-runner.ts`](../bootstrap/command-runner.ts#L851)); `evaluateDecisionApprovalRiskLane` ([`worker.ts`](../bootstrap/worker.ts#L2535), [`command-runner.ts`](../bootstrap/command-runner.ts#L1177)) | Capture exceeding 250,000 files / 512 MiB / 30 s degrades to `closed`/`wide`; same-UID write access to `.pi/agent-sessions/<task>/` allows snapshot forgery |
| **Learned constraints & human-confirmed proposals** | **Wired** | `readProjectConstraints` ([`launch-evidence.ts`](../bootstrap/launch-evidence.ts)); `factory_propose_constraint` ([`bootstrap.ts`](../bootstrap.ts#L504), including `steering:<note_id>` eligibility) | Pre-rename TOCTOU window noted in [`factory-guide.md`](factory-guide.md#L234); no held-out rule evaluation |
| **Runtime `/bootsteer` Steering notes ([ADR 0009](adr/0009-file-backed-steering-notes-in-turn-messages.md))** | **Wired** | `/bootsteer` ([`bootstrap.ts`](../bootstrap.ts#L2143)); `claimPendingSteeringNotes` ([`steering.ts`](../bootstrap/steering.ts#L1030), [`worker.ts`](../bootstrap/worker.ts#L754), [`worker.ts`](../bootstrap/worker.ts#L2267), [`worker.ts`](../bootstrap/worker.ts#L2350)); viewer ([`factory/viewer/steering.ts`](../factory/viewer/steering.ts)) | Strictly human-authored within existing node assignment, `write_paths`, and `closed` **Risk lane** boundaries |
| **Mechanical Write scope** | **Wired** | [`write-scope.ts`](../bootstrap/write-scope.ts), [`checkout-observation.ts`](../bootstrap/checkout-observation.ts) | Warning-only by default; opt-in blocking rejects proven violations without rollback or revision routing |

### 4.2 Unbounded Velocity Trap & "Schema Tax" Self-Audit

Auditing this codebase against Orientation Map §5 surfaces four concrete engineering constraints that must govern the roadmap:

1. **Workflow boundaries:** Keep the [`factory/operations.ts`](../factory/operations.ts) and [`bootstrap/lifecycle.ts`](../bootstrap/lifecycle.ts) facades stable and keep transactions and lock ownership inside their workflow modules.
2. **Static verification gate:** Node strips annotations without checking them. Run `node bootstrap/run-tests.ts all --strict` to require both the production compiler gate and behavioral suites.
3. **Multiplicative storage-version tax:** `factories.sqlite` is at schema **v13** (using exact-version allowlists where any write migration immediately locks out older readers and viewers with HTTP `503`), `factory-coordination.sqlite` is at **v2**, and run manifests/completions span versions **1–9** backed by frozen regression decoders (`previous-v2..v5-session-store.ts`). Unnecessary persisted schema bumps multiply maintenance across operations, evidence readers, and viewer projections.
4. **Hard dispatcher tool-schema budget (`291` chars headroom):** [`tools.test.ts`](../bootstrap/tools.test.ts#L92-L103) pins `schemas.length === 8` and asserts total serialized dispatcher tool JSON `<= 24,882` characters (currently `24,591`). Roadmap features **cannot** casually add dispatcher LLM tools or verbose schema prose; human workflows belong in `/factory` / `/bootsteer` slash commands and the read-only web viewer, while model-facing additions must budget every byte.

---

## 5. Three-Layer Threat & Isolation Model (Avoiding False Security Claims)

Discussions of multi-agent factories routinely conflate git worktrees, write-scope checks, and security sandboxes. Any roadmap change must distinguish three separate threat boundaries:

| Boundary Layer | What It Protects Against | Mechanism That Actually Solves It | What It Does **NOT** Stop |
| --- | --- | --- | --- |
| **1. Cooperative concurrency & snapshot isolation** | Parallel runs or branches editing colliding files, `git status` noise, and cross-branch `lanes.ts` / `verification.ts` snapshot bleed | Physical-checkout observation guard + bounded byte-exact snapshots (separate worktrees are P4) | An LLM calling `edit`/`write` on out-of-scope files inside its own worktree, or `bash` writing to `../` |
| **2. Cooperative / accidental LLM scope & test-integrity enforcement** | Acceptance of attributable out-of-scope net changes in captured files, including tests outside the implementing **Agent**'s declared scope | Blocking Write scope detects these changes after execution and fails the Attempt (P0); split `test-author` / `implementer` `write_paths` keep tests outside implementation scope (P1) | The writes themselves, tampering with excluded `.pi/agent-sessions/` data, or writes elsewhere on the host |
| **3. Hostile / prompt-injected tool execution & daemon escape** | Tampering with `.lane-before.json`, `manifest.json`, `factories.sqlite`, or leaving `setsid()` background processes alive after timeout/cancel | OS-level isolation (`bwrap` / Landlock / mount + PID namespaces / cgroups) mounting state DBs & session proof dirs inaccessible/read-only to worker processes | Semantic bugs within legitimately authorized `write_paths` (addressed by creator-verifier review + mutation probes) |

---

## 6. What to Adopt vs. Deliberately Reject

| Candidate Capability | Verdict | Architectural Rationale & ADR Alignment |
| --- | --- | --- |
| **Bounded byte-exact snapshots + blocking Write scope** | **Built (P0)** | Captures 100,000+ files and detects attributable out-of-scope net edits with **zero `factories.sqlite` DDL bump** |
| **Curated Droid blueprints (`review-droid`, `code-droid`, `acceptance-auditor`, protected tests & mutation-probe review)** | **Adopt (P1)** | Compiles directly to existing `GenerateRequest` drafts (**zero storage/manifest bump, zero dispatcher schema bytes**); brings intent authors back into verification and institutionalizes [`HANDOFF.md`](../.scratch/software-factory-implementation/HANDOFF.md)'s scratchpad mutation-probe review |
| **Concentric shared-target decision gates (`implementer -> cmd-gate -> llm-reviewer`)** | **Evaluate in P1.4 (Opt-in `GRAPH-SPEC` extension)** | Today [`decisions.ts`](../bootstrap/decisions.ts#L129) forbids overlapping loop bodies. Allowing *strictly concentric loops sharing one `on_reject` target* lets a zero-token **Command node** reject compile/test failures before waking an expensive LLM reviewer, while keeping acyclic `(node, attempt)` execution ([ADR 0001](adr/0001-agents-drive-graph-execution.md)) |
| **Two-half telemetry (cycle time & cost numerators + churn/failure/value denominators)** | **Adopt (P2)** | Tier-A rollups compute read-only from v13/v9 records; Tier-B adds compact attempt token usage + human post-settlement outcome tags (`merged` / `reverted` / `escaped-defect`) |
| **Digest-pinned on-demand subsystem memory** | **Adopt (P3)** | Evaluates pinned project **Skills** vs. `bootstrap_read_input` (`kind: "knowledge"`) so large repo architecture maps stay out of `systemPrompt` ([ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md)) |
| **Opt-in per-run git worktrees + optional OS worker sandbox wrapper** | **Adopt opt-in (P4)** | Lifts the 1-run-per-checkout bottleneck cleanly and separates cooperative worktree isolation from OS-enforced session/DB tamper protection |
| **Dynamic risk-routed multi-reviewer subgraph spawning** | **Defer until lazy launch exists** | Under eager release ([ADR 0001](adr/0001-agents-drive-graph-execution.md)), changed paths are unknown until builders finish, so all downstream reviewers have already booted Host panes. Use path-declared blueprints + `lanes.ts` approval depth first; revisit conditional `edgeState()` predicates only alongside lazy node launch (Ticket 21) |
| **Central LLM scheduler or mid-run dynamic graph mutation** | **Reject** | Breaks [ADR 0001](adr/0001-agents-drive-graph-execution.md) and [ADR 0003](adr/0003-handoff-offer-is-the-only-authority.md), invalidating static capacity budgets, bound-version auditability, and crash recovery |
| **Transcript-graded `/goal` evaluators or LLM-only self-grading** | **Reject** | Fails Governance Question #1 and Orientation Map §7.1; confident prose summaries must never substitute for exit codes, snapshots, and artifact digests |
| **Unbounded `systemPrompt` memory stuffing** | **Reject** | Violates [ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) and [ADR 0008](adr/0008-no-ambient-skills-by-default.md), destroying cross-persona and cross-revision KV-cache reuse |
| **Throughput-only vanity metrics ("hours saved")** | **Reject** | Violates Orientation Map §5–6.4; velocity without first-pass, rollback/churn, check-failure, and defect-escape denominators hides quality collapse |
| **Unattended comment-triggered `/autofix-pr` or autonomous post-incident remediation** | **Reject** | PR-comment bots risk side-door deploy execution on `issue_comment` / Atlantis / Terraform workflows (§7.2), and post-incident remediation is the highest-compounding-error stage in engineering (§6.3, matching OpenAI Sevbot's propose-only boundary) |

---

## 7. Phased Alignment Roadmap (P0–P4)

Ordered by the Orientation Map's rule — *harden the verification and structural substrate on one complete slice before multiplying lanes or autonomy* — and designed to minimize persisted schema and tool-budget churn:

```mermaid
flowchart LR
    P0["P0: Substrate, Filesystem Snapshots & Write Scope"] --> P1["P1: Droid Blueprints & Protected-Test Verification"]
    P1 --> P2["P2: Two-Half Telemetry (Speed + Quality/Value)"]
    P2 --> P3["P3: Digest-Pinned Lazy Repo Memory"]
    P3 --> P4["P4: Worktree Concurrency, OS Sandbox & CLI Adapters"]
```

### Phase & Schema-Impact Summary

| Phase | Core Deliverables | SQLite / Manifest / Tool-Budget Impact | Exit Verification Gate |
| --- | --- | --- | --- |
| **P0: Substrate & Verification Hardening** | `tsc --noEmit` gate; split `operations.ts` & `lifecycle.ts`; bounded byte-exact filesystem snapshots; cooperative Write scope | **0 SQLite or manifest bumps**; opt-in `writeScope.mode: "blocking"`; **0 new dispatcher tools** | `node bootstrap/run-tests.ts all --strict` green; complete, repeatable 100,000-file / >64 MiB snapshot and comparison benchmark on documented hardware; end-to-end ceiling 5,000 ms from measured baseline; parallel `shared_cwd` scope attribution tests pass |
| **P1: SDLC Blueprints & Upstream Intent Protection** | `/factory publish --template` (`review-droid`, `code-droid-verified`, `code-droid-fast`), protected-test ownership split, scratchpad mutation-probe reviewer, `acceptance-auditor`, model-tier alias guide; design evaluation for concentric shared-target loops | **0 SQLite / manifest bumps** for templates; **0 dispatcher schema bytes** (slash-command & persona layer only) | Live smoke runs on `herdr` & `hc`; `implementer` attempt to edit `test/**` fails under blocking Write scope; `acceptance-auditor` surfaces seeded missing test criteria |
| **P2: Two-Half Factory Telemetry** | Tier-A read-only cycle/churn/check/escalation metrics in `inspect` & web viewer; Tier-B attempt token/cache counters + `/factory outcome` post-settlement value markers | **Tier A: 0 schema bumps.** **Tier B: 1 batched bump** (`WorkerCompletion` usage field + 1 SQLite `factory_input_outcomes` table); `factory_inspect` stays within `24,882`-char budget | Viewer & `inspect` totals match raw `upstream-index.json`, SQLite timestamps, and Pi JSONL usage ledgers; numerator never rendered without quality denominators |
| **P3: Digest-Pinned Lazy Institutional Memory** | Architecture decision & implementation for digest-pinned subsystem memory (pinned project **Skills** vs. `bootstrap_read_input` `kind: "knowledge"`), plus optional held-out command check during `/factory review-proposal` | **Batched with or after Tier-B** (1 manifest snapshot digest field; conditional worker-only `bootstrap_read_input` activation; **0 dispatcher tool additions**) | Root & non-root nodes retrieve pinned knowledge on demand; `runtime-provider-request` tests prove byte-identical `systemPrompt` across parked revisions |
| **P4: Isolated Concurrency, OS Sandbox & Guarded Adapters** | Opt-in per-run git worktrees + externalized session dir; explicit conflict-halting integration workspace; optional `bwrap`/Landlock/cgroup worker wrapper; thin CLI ticket-intake & draft-PR bundle scripts | **1 manifest/SQLite workspace-record bump** (opt-in `workspace_strategy: "worktree"`); external adapters stay standalone CLIs outside `bootstrap.ts` | Two factories/runs execute concurrently on worktrees of one repo with isolated lane snapshots; killed `setsid()` child reaped under cgroup wrapper; dirty/conflicting integration halts fail-closed |

---

### P0: Structural Hygiene, Snapshot Scaling & Wired Verification Hardening

P0 is built; the items below describe the shipped substrate.

1. **Static typecheck in `all`:** The `typecheck` suite uses a temporary strict no-emit config and real supported Pi declarations. It installs nothing; live tests remain opt-in.
2. **Factory and run lifecycle workflow modules:**
   - Extract `factory/` modules for storage/row-digests, version publication/restore, FIFO reservation/release, direction/exhaustion requests, constraint proposals, and settlement/clearance/deletion while keeping [`factory/operations.ts`](../factory/operations.ts) as a thin facade preserving all existing test imports.
   - Extract `bootstrap/` modules for plan normalization, Host launch/release draining, status/report projection, and cleanup/recovery from [`bootstrap/lifecycle.ts`](../bootstrap/lifecycle.ts).
3. **Scale verification and Risk lane snapshots with one bounded, byte-exact filesystem capture (`bootstrap/snapshot.ts`):**
   - Git is not identity evidence: verification v3 and lane snapshot v2 capture actual checkout bytes, modes, presence, and symlink targets for tracked, ignored, and untracked files in Git and non-Git projects. Current consumers use 250,000-file / 512 MiB / 30 s bounds (the 5,000-file / 64 MiB `snapshotScope` wrapper is legacy/test-only); exceeding a bound, unreadable path, or detected concurrent mutation remains incomplete evidence. Ticket 15's manual-only benchmark verifies 100,000 files totaling 97.66 MiB, reports cold and warm capture-plus-comparison on documented hardware, and sets the 5,000 ms end-to-end ceiling from those measurements.
4. **Per-attempt Write scope and physical-checkout observation:** Resolve the explicit mode, then project and global `writeScope.mode`, then the built-in `warning_only` default. Factory publication freezes the mode into the version; a queued input uses its bound version, and live policy may only strengthen it at launch. Blocking mode requires attributable evidence; a violation fails without revision routing. Blocking Write scope or active Risk lanes exclude other participating work during observation on the same physical checkout; a Risk-lane loop also holds the guard through finalization. This is not a sandbox.

### P1: Upstream Intent Protection & Specialized SDLC Droid Blueprints

All P1 templates compile directly to standard `GenerateRequest` JSON drafts in `/factory publish --template <name>` (pre-populating the editor for human review and confirmation), requiring **zero SQLite or manifest schema changes**.

1. **Curated multi-tier `modelAliases` convention (`bootstrap.json`):**
   - Document three standard alias roles matching Factory's model split: `fast` (e.g., Haiku / Flash / low-thinking model for `scout` and structural indexing), `build` (mid/frontier coding model for `implementer` and `test-author`), and `reason` (frontier high-thinking model such as Opus for `planner`, `reviewer`, and `acceptance-auditor`), paired with zero-token `kind: "command"` verification nodes.
2. **Ship valid, engine-verified Droid templates (respecting [`decisions.ts`](../bootstrap/decisions.ts) disjoint-loop rules):**
   - **`review-droid` (highest-ROI immediate adoption, matching Botify's first-review finding & Factory's Review Droid):**
     - Parallel read-only fan-out (`tools: read, grep, find, ls`, no `edit`/`write`): `context-mapper` (`fast`) + `correctness-reviewer` (`reason`) + `security-boundary-reviewer` (`reason`) + `mutation-probe-reviewer` (`reason`, allowed `bash` restricted to an isolated `/tmp` or scratch copy to test whether mutations survive tests, institutionalizing [`HANDOFF.md`](../.scratch/software-factory-implementation/HANDOFF.md#L10)) → `review-synthesizer` (`join_policy: "all_success"`, emitting structured `output_contract` with PR summary, risk classification, inline `{ path, line, severity, finding, suggested_fix }[]`, and uncovered acceptance gaps).
   - **`code-droid-fast` (zero-token deterministic inner loop):**
     - `scout` (`fast`, read-only) → `test-author` (`build`, `write_paths: ["test/**", "**/*.test.*"]`) → `implementer` (`build`, `write_paths: ["src/**"]` — **out-of-scope net test edits fail under blocking Write scope**) → `verify-cmd` (`kind: "command"`, `decision: { on_reject: "implementer", reject_exit_codes: [1], max_revisions: 3 }`) → `acceptance-auditor` (`reason`, read-only).
   - **`code-droid-verified` (human-gated spec + adversarial LLM review loop):**
     - `scout` (`fast`) → `planner` (`reason`, emits structured `subgoals` and `acceptance_map`, with optional `bootstrap_request_direction` spec-approval choice before code edits begin) → `test-author` (`write_paths: ["test/**", "**/*.test.*"]`) → `implementer` (`write_paths: ["src/**"]`, `required_checks: ["typecheck", "test"]` via `bootstrap_verify`) → `reviewer` (`reason`, `decision: { on_reject: "implementer", max_revisions: 3 }`, enforcing `lanes.ts` `contained`/`wide`/`closed` gates + scratchpad mutation probes) → `acceptance-auditor` (`reason`, read-only).
3. **Upstream intent verification (`acceptance-auditor` node contract):**
   - Compares every acceptance criterion in `bootstrap_read_input({ kind: "task_input" })` against the diff and executed test cases, outputting `{ covered_criteria, uncovered_criteria, tautological_or_weak_tests }`. It **never** auto-approves gaps; it hands a concise gap list back to the intent author (Orientation Map: *"Bring the author of the intent back into verification"*).
4. **Evaluate one targeted `GRAPH-SPEC` refinement — concentric shared-target loops:**
   - Today, `code-droid-fast` and `code-droid-verified` are separate templates because [`decisions.ts`](../bootstrap/decisions.ts#L129) forbids two **Decision nodes** from sharing `on_reject: "implementer"`. Evaluate an ADR for **strictly concentric shared-target loops** (`implementer -> verify-cmd [command decision] -> reviewer [agent decision]`, both targeting `implementer` under `max_total_attempts`), where `reviewer` is only admitted after `verify-cmd` approves, so compile/test failures never burn `reviewer` LLM tokens.

### P2: Two-Half Factory Telemetry (Speed/Cost Numerators + Quality/Value Denominators)

To avoid the frontier-lab reporting trap noted in Orientation Map §5–6.4 (measuring throughput while omitting defect, escape, and rollback rates), telemetry must always display **numerator and denominator together**, split into two implementation tiers:

- **Tier A — Zero-Migration Read-Only Rollups (from existing SQLite v13 + `upstream-index.json` + `.result.json`):**
  - *Speed & flow:* Queue wait (`accepted_at` → release), execution cycle time (release → settlement), blocked-head time by `blocking_kind`.
  - *Quality & rework denominators:* First-pass settlement rate (0 loop revisions), mean/max `rollbacks` per settled run (by `bound_version`), **Command node** / `bootstrap_verify` rejection & failure rates, human intervention rate (`bootstrap_request_direction` + `/bootsteer`), exhaustion rate, and `uncertain` / **Operator clearance** rate.
  - Surfaced via `/factory inspect` (or `/factory metrics <factory>`), a compact `action: "metrics"` branch on `factory_inspect` (budgeted within the 300-char dispatcher schema ceiling), and a read-only summary card in the [Factory Web Viewer](factory-web-viewer.md).
- **Tier B — Batched Versioned Extensions (Token/Cache Ledger + Post-Settlement Value Signal):**
  - *Per-attempt token & cache accounting:* Record `{ input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, model }` in `WorkerCompletion` at completion time so cost and KV-cache hit share (validating [ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) in production) are preserved even after `~/.pi/agent/sessions/` prunes 7-day transcripts.
  - *Post-settlement product/quality outcome ledger (Operating-Model Row 6):* Add human-only `/factory outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect> [note]` stored in an append-only SQLite table (`factory_input_outcomes`), linking pre-declared brief intent to post-merge reality without coupling the core engine to GitHub/GitLab APIs.

### P3: Digest-Pinned Lazy Institutional Memory & Held-Out Promotion

Scale cross-run memory from 32 short rules (`.pi/constraints.json`) to large enterprise repositories without violating [ADR 0005](adr/0005-stable-prompt-prefix-and-immutable-loop-system-prompt.md) or [ADR 0008](adr/0008-no-ambient-skills-by-default.md):

1. **Three-tier memory architecture:**
   - **Tier 1 — Episodic within-run memory (shipped):** Parked session history, `upstream-index.json`, attempt results, and `/bootsteer` **Steering notes**.
   - **Tier 2 — Always-on policy invariants (shipped `.pi/constraints.json`):** `<= 32` active single-line hard rules (`<= 2 KiB`) injected into the shared run brief for universal non-negotiable constraints.
   - **Tier 3 — Lazy subsystem semantic memory (new):** Subsystem architecture maps, migration playbooks, and domain invariants loaded **only on demand**.
2. **Choose deliberately between two lazy-retrieval mechanisms (before writing a new store):**
   - **Option A — Digest-pinned project `Skills` (leverages Pi's native `SKILL.md` progressive disclosure):** Keep subsystem knowledge in `<project>/.pi/skills/<topic>/SKILL.md`, grant access via Persona `skills:` (**Allowed skills**), and extend factory launch preflight + `manifest.json` to hash and pin declared project skill files (closing `runtime_assumptions.not_frozen` for project skills).
   - **Option B — Versioned `.pi/factory-knowledge/index.json` via `bootstrap_read_input` (`kind: "knowledge"`):** Pin canonical shard digests in `manifest.json`, inject only a compact (~150-byte) topic-ID index line into the shared run brief, and **update [`worker.ts`](../bootstrap/worker.ts) tool gating** so root nodes (`scout`, `planner`) activate `bootstrap_read_input` whenever a non-empty knowledge snapshot is pinned (today simple root nodes deactivate `bootstrap_read_input`!).
   - *Recommendation:* Prefer **Option B** when knowledge must be proposed/retired through the factory's human-confirmed `factory_constraint_proposals` provenance workflow across all personas; use **Option A** for static human-authored procedural playbooks tied to specific personas.
3. **Held-out verification on rule/knowledge promotion (Operating-Model Row 5):**
   - Allow constraint/knowledge proposals to attach an optional deterministic verification command (e.g., a linter, architecture test, or `docs.test.ts` invariant) executed in read-only/check mode during `/factory review-proposal` so human confirmation sees mechanical pass/fail evidence alongside the candidate diff.

### P4: Isolated Concurrency, OS Sandboxing & Guarded External SDLC Adapters (Opt-In)

1. **Opt-in per-run git worktree isolation (`workspace_strategy: "worktree"`):**
   - Follow the strict fail-closed rules drafted in [`14-run-implementation-members-in-isolated-worktrees.md`](../.scratch/bootstrap-orchestration/issues/14-run-implementation-members-in-isolated-worktrees.md) and [`15-integrate-isolated-outputs-with-explicit-conflict-handling.md`](../.scratch/bootstrap-orchestration/issues/15-integrate-isolated-outputs-with-explicit-conflict-handling.md): never infer worktrees implicitly; validate clean recorded base commit before creation; store `.pi/agent-sessions/<task_id>/` under the state root outside the worktree; retain dirty/unmerged worktrees on failure; and scope `factory-coordination.sqlite` holds per `(repo_identity, worktree_slot)` with an explicit operator-configured concurrency ceiling so local CPU/CI verification infrastructure does not buckle under unbounded parallel runs (Anthropic/OpenAI CI bottleneck, Orientation Map §5–6.4).
   - Keep branch integration explicit and conflict-halting in a dedicated integration step — never auto-resolving merge conflicts or silently pushing to `main`.
2. **Optional OS-level worker sandbox & process-group containment (`bwrap` / Landlock + cgroups):**
   - Offer an opt-in Linux wrapper for worker and **Command node** launches that (a) mounts `factories.sqlite`, `factory-coordination.sqlite`, `.pi/agent-sessions/<task_id>/` proof files, and protected `test/**` paths read-only (or inaccessible) to worker child processes, closing the same-UID `bash` tamper boundary, and (b) places **Command node** executions inside a transient systemd/cgroup scope so `setsid()` descendants cannot survive cancellation or timeout ([`factory-guide.md`](factory-guide.md#L60)).
3. **Thin, external CLI intake and PR/review-bundle adapters (outside `bootstrap.ts`):**
   - **Ticket/PR intake CLI (`scripts/factory-intake`):** Fetches a GitHub Issue/PR, Linear issue, or Jira ticket into a canonical markdown brief (preserving explicit acceptance criteria) with a deterministic idempotent submission reference (`gh-issue-142`, `linear-ENG-89`) for `/factory submit`.
   - **Draft-PR & inline-review exporter (`scripts/factory-export`):** Converts a settled run's dynamic read-only report, git diff, `command_evidence`, `risk_lane` summary, and `review-droid` / `acceptance-auditor` structured outputs into a draft PR body or review-comment JSON bundle for human confirmation.
   - **Hard security guardrail (Orientation Map §7.2):** Never enable unattended comment-posting or `/autofix-pr`-style webhook loops on repositories with comment-triggered deployment workflows (`issue_comment`, Atlantis, Terraform Cloud), and keep production deployment and post-incident remediation strictly human-executed.
