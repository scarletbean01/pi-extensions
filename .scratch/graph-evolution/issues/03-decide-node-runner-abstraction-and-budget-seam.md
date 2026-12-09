# Define the shared Node runner abstraction, schema budget, and settlement seam

Type: grilling
Status: resolved
Assignee: scarlet_bean
Blocked by: none

## Question

Today Bootstrap models two node kinds (`NodeKind = "agent" | "command"` in [`bootstrap/session-store.ts`](../../../bootstrap/session-store.ts) and [`bootstrap/contracts.ts`](../../../bootstrap/contracts.ts)): Pi **Agents** launched through the **Host** seam ([ADR 0004](../../../docs/adr/0004-nodes-launch-through-a-host-seam.md)) and local **Command nodes** executed by [`bootstrap/command-runner.ts`](../../../bootstrap/command-runner.ts). Meanwhile, dispatcher tool schemas are pinned at 8 tools and sit within 300 characters of the `24,882`-char budget in [`bootstrap/tools.test.ts`](../../../bootstrap/tools.test.ts#L92-L104), and persisted storage (`factories.sqlite`, `manifest.json`, `WorkerCompletion`) requires deliberate version batching.

Decide the shared foundation across all three evolution tracks (hierarchical graph, delegate-wrappers, and CI/CD nodes):

1. **Node & runner taxonomy:** Should external harness delegate-wrappers, hierarchical parent/composite nodes, and CI/CD nodes be new top-level `NodeKind` values, runner/adapter configurations under existing kinds, or a generalized runner registry behind a small uniform **Node** contract?
2. **Uniform lifecycle invariants:** Which Bootstrap guarantees are mandatory for *every* node runner (exclusive admission claim, `TaskInputRecord` / `upstream-index.json`, `output_contract` + SHA-256 artifacts, mechanical **Write scope**, **Risk lanes**, cancellation, and **Settlement**), and which are capability-gated (e.g. **Parked** revisions, **Steering notes**, **Direction requests**)?
3. **Schema & tool-budget discipline:** How should plan declarations for these new capabilities stay within (or justify a disciplined ADR update to) the dispatcher tool-schema budget and batch `manifest.json` / `WorkerCompletion` / `factories.sqlite` schema bumps across the three specs?
4. **Canonical vocabulary:** Establish the top-level **Node** / runner terms in [`GLOSSARY.md`](../../../GLOSSARY.md) so downstream track tickets share one language.

## Answer

Recorded in [ADR 0010](../../../docs/adr/0010-shared-node-runner-seam-and-two-axis-settlement.md) and hardened in [`GLOSSARY.md`](../../../GLOSSARY.md):

1. **Closed `NodeKind` taxonomy behind one deep Node runner seam:**
   - Plan/manifest schemas expose a small, closed set of domain-distinct `NodeKind` values: `"agent"`, `"command"`, `"delegate"`, and `"cicd"` (leaving hierarchical node representation to [Choose the hierarchical graph execution model: static subgraphs, dynamic decomposition, or bounded hybrid](04-decide-hierarchical-graph-execution-model.md)).
   - Internally, eliminate the 15-module `NodeKind` switch spread and `worker.ts`/`command-runner.ts` lifecycle duplication by extracting one shared **Node lifecycle engine** (release barrier, exclusive handoff/join/ownership admission, per-attempt snapshots & mechanical Write scope, Risk lanes, `output_contract` + SHA-256 artifacts, `upstream-index.json`, atomic outcome claim, cancellation polling, handoff delivery, and durable **Execution handle** persistence) consumed by **two thin hosting shells**: `worker.ts` (Pi extension for `"agent"`) and one generic `node-runner.ts` CLI host (evolving from `command-runner.ts`) that dispatches to small per-kind adapters registered with static capability metadata.
   - Extend [ADR 0004](../../../docs/adr/0004-nodes-launch-through-a-host-seam.md) so the runner seam supports `launch_mode: "host_terminal" | "headless_process"` (`"agent"` requires `"host_terminal"`; non-Pi runners may opt into headless local launch without opening a `herdr`/`hc` pane, with exact per-kind defaults decided in Tickets 06 and 07). [ADR 0003](../../../docs/adr/0003-handoff-offer-is-the-only-authority.md) remains invariant: Host state is never workflow truth.

2. **Mandatory lifecycle invariants vs. static runner capabilities:**
   - **Always mandatory in the shared lifecycle engine:** exclusive admission & handoff authority (ADR 0001/0003), authoritative `TaskInputRecord` + `upstream-index.json`, `output_contract` + SHA-256 artifact provenance, **Risk lanes** on approving **Decision nodes**, pre-signal **Cancellation intent** + atomic outcome arbitration, and fail-closed **Settlement**.
   - **Mechanical Write scope & checkout exclusivity:** mandatory by default for every runner with local checkout access (`agent`, `command`, `delegate`, local git/build CI ops). Only adapters whose implementation mechanically has zero local checkout write surface (e.g., pure remote API polling or a composite container whose children enforce Write scope individually) may declare `local_checkout_access: "none"` to avoid needlessly serializing the local checkout.
   - **Capability-gated features:** `launch_mode`, `local_checkout_access`, `loop_revision_mode: "parked_process" | "resumable_session" | "clean_slate"` (distinguishing live resident **Parked** Pi agents carrying local `resume_risk` from exited resumable harnesses carrying zero resident local process `resume_risk` between attempts, and stateless clean-slate runners), `steering_notes`, `direction_requests`, `token_telemetry`, `decision_verdicts`, and `external_effects`.
   - **Uniform capability-mismatch semantics:** `intervention` on `direction_requests: false` → plan validation error; `decision` on `decision_verdicts: false` → plan validation error; `closed` **Risk lane** hit at runtime on `direction_requests: false` → settles `blocked` (generalizing [ADR 0007](../../../docs/adr/0007-command-decision-node-verdicts.md)); **Steering note** on `steering_notes: false` → rejected at submission; loop bodies with `resumable_session` or `clean_slate` runners → allowed via clean per-attempt dispatch.

3. **Unified Execution handle & two-axis Settlement seam:**
   - Replace the command-only `<key>.pgid.json` special case with a runner-agnostic durable **Execution handle** contract (`checkLiveness` + `terminateAndVerify`, covering PID/PGID, cgroup/subreaper scopes, optional Host refs, and remote external run refs).
   - `factory-settlement.ts` evaluates **two explicit settlement axes**:
     1. **Local execution settlement:** hard gate on checkout exclusivity and `resume_risk`; any alive or unknown local runner/descendant populates `resume_risk`, which **Operator clearance** can never override.
     2. **External/remote settlement:** tracks async external work (e.g., CI workflows). Unsettled or unknown external handles keep the factory's **Capacity hold** held until terminal to avoid remote branch/CI collisions; once local `resume_risk` is clear, **Operator clearance** may explicitly detach an uncertain or hung external handle (`external_settlement: "detached"` + **Outstanding attention**).

4. **Dispatcher tool-schema budget & cross-track persisted schema batching:**
   - **Tool budget:** Hold the **8-tool ceiling** strictly (`bootstrap/tools.test.ts`; zero new dispatcher tools — operator controls stay in `/factory` / `/boot*` slash commands and the read-only web viewer). Keep `bootstrap_generate` compact via a small uniform runner config surface plus factory definitions / blueprints / `plan_file` for rich static configs. Permit at most **one explicit ADR-backed cap increase** above `24,882` chars (currently `23,665` chars, `1,217` headroom) only if concrete minimal fields across the three tracks genuinely exceed it, updating the pinned schema hash deliberately per approved spec.
   - **Persisted schema batching:** On top of `factory-alignment` `P0`–`P3` (`manifest.json`/`WorkerCompletion` v11, `factories.sqlite` v14), introduce **one shared feature-triggered `v12` foundation bump** on `manifest.json` / `WorkerConfig` / `WorkerCompletion` with additive, feature-scoped sub-versioned payloads (`version: 1` for `execution_handle`, `delegate_evidence`, `cicd_evidence`, hierarchy metadata) so tracks can graduate and ship in any order without integer version collisions. Existing `v2`–`v11` runs stay unchanged and passively readable; `v12` manifests declare active runner kinds and extension sub-versions so readers fail closed on unknown extensions. Keep `factories.sqlite` at **zero bump** for the foundation (reserving migrations strictly for tracks with durable factory-level state, e.g., CI/CD intake/export).

5. **Canonical vocabulary ([`GLOSSARY.md`](../../../GLOSSARY.md)):**
   - Added **Node runner**, **Delegate node**, **CI/CD node**, and **Execution handle**; updated **Node**, **Decision node**, and **Settlement** to use the unified runner and two-axis settlement vocabulary.
