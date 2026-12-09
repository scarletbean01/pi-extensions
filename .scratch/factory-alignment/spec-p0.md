# Factory alignment P0: verification substrate, structural seams, and mechanical Write scope

Status: ready-for-agent. Prepared 2026-12-09 from the resolved decision tickets of the [Factory alignment map](map.md): [static typecheck gate](issues/01-define-static-typecheck-gate.md#resolution), [module boundaries](issues/02-choose-module-boundaries-for-operations-and-lifecycle.md#resolution), [working-tree snapshotting](issues/03-specify-scalable-working-tree-snapshotting.md#resolution), and [write-scope enforcement](issues/04-define-mechanical-write-scope-and-writer-attribution.md#resolution). Vocabulary follows `GLOSSARY.md` (**Software factory**, **Run**, **Direct run**, **Node**, **Attempt**, **Agent**, **Command node**, **Decision node**, **Loop body**, **Write scope**, **Risk lane**, **Operator clearance**). Preserve ADRs 0001–0009. The decision tickets hold the detail; this spec collapses them into one buildable plan and does not restate rationale.

## Problem Statement

Operators who run Bootstrap **Software factories** and **Direct runs** are asked to trust verification that is weaker than it looks:

1. **Types are never checked.** Node strips annotations without checking them, and the only automated gate is the `node --test` suites. A 22k-line codebase accumulates type errors nobody sees, so a refactor can compile and pass tests while being type-unsound.
2. **Verification does not scale.** The working-tree snapshot used by checks and **Risk lanes** gives up past 5,000 files or 64 MiB. On a larger repository every unscoped check degrades to unknown scope: a check can never pass, and **Risk lanes** are stuck at `closed` or `wide`, so `contained` is unreachable.
3. **Write scope is advisory.** An implementing **Agent** can pass deterministic tests by editing or weakening the tests themselves, because nothing mechanically compares what a **Node** changed with the paths it declared. Declared `write_paths` only serialize overlapping writers.
4. **Parallel writers on one checkout contaminate each other's evidence.** Two branches with disjoint `write_paths` run concurrently in the same directory, so whole-tree before/after comparison attributes one writer's changes to the other, for both **Write scope** and **Risk lane** assessment.
5. **The two largest files hide critical invariants.** The factory operations module (about 8,000 lines) and the run lifecycle module (about 6,600 lines) hold durability, fencing and lock-order invariants in monoliths, and the next phases (blueprints, telemetry, memory) would each grow them further.

## Solution

From the operator's perspective, after P0:

- A **`typecheck` suite** runs a strict, install-free TypeScript check of all production sources against a supported Pi installation's real declarations. It is part of `all`. When the compiler or declarations are missing the suite reports `UNVERIFIED` in default mode and fails under `--strict`. The existing diagnostics are fixed, not allowlisted.
- **Snapshots** are bounded, byte-exact filesystem captures that behave the same on Git, non-Git, linked-worktree and project-subdirectory checkouts, including ignored and untracked files. Incomplete evidence is reported as incomplete, never as "unchanged". Checks and **Risk lanes** work on a repository of 100,000+ files.
- **Write scope** is mechanically checked per **Attempt**. It is warning-only by default and blocking by opt-in, resolved and frozen when a factory version is published. A proven violation in blocking mode fails the attempt with durable evidence and does not spend a revision or fabricate a reject verdict.
- **Checkout-exclusive observation** means no other participating work overlaps an observed **Attempt** (or a **Risk lane** loop) on the same physical checkout, so changes are attributable. Different checkouts are unaffected.
- The two monoliths are **split by workflow** behind their existing public interfaces, with no behavior, format, lock-order or dispatcher-surface change, leaving clean seams for P1–P3.

## User Stories

### Typecheck gate

1. As a maintainer, I want a `typecheck` suite in the test runner, so that type errors in production sources fail verification instead of shipping silently.
2. As a maintainer, I want the suite included in `all` once the baseline is clean, so that one command is the full verification.
3. As a contributor without a Pi installation or `tsc`, I want `deterministic` to keep running, so that I can still run unit tests offline.
4. As a maintainer on a host missing the compiler or supported declarations, I want default mode to print `UNVERIFIED` naming what is missing, so that I never mistake a skipped check for a pass.
5. As a CI owner, I want `--strict` to fail when the compiler or declarations are missing, so that a misconfigured runner cannot report green.
6. As a maintainer, I want explicit overrides for the compiler path and the packaged Pi root, so that non-default installs work without editing the repository.
7. As a maintainer, I want the temporary check configuration generated outside the extension checkout, so that no `package.json`, `node_modules` or stub types pollute Pi's extension discovery directory.
8. As a maintainer, I want declaration paths validated before the compiler runs, so that a bad path produces a clear message rather than hundreds of misleading diagnostics.
9. As a maintainer, I want the report to name the compiler and declaration versions, so that results are reproducible and the Node 22 declaration caveat for `node:sqlite` is visible.
10. As a maintainer, I want production sources and their transitive imports checked under strict settings, with test files deferred as check roots, so that the gate is meaningful without blocking on test-support typing.
11. As a maintainer, I want the baseline diagnostics fixed rather than allowlisted or the strictness weakened, so that the gate means what it says from day one.
12. As a maintainer, I want compiler diagnostics to fail the suite in both default and strict mode once it runs, so that a real type error is never downgraded to a warning.

### Snapshotting

13. As an operator on a very large repository, I want verification snapshots to complete, so that checks can pass and **Risk lanes** can reach `contained`.
14. As an operator on a non-Git directory, I want the same capture behavior as a Git checkout, so that results do not depend on repository type.
15. As an operator running in a linked Git worktree or a project subdirectory, I want capture rooted at the actual project directory, so that the right files are compared and a future worktree run needs no redesign.
16. As a reviewer, I want ignored and untracked files included in the snapshot, so that a change hidden by `.gitignore` cannot escape verification.
17. As a reviewer, I want the capture to compare file presence, kind, executable state, and the content hash of actual bytes (or the exact symlink target), so that a clean `git status`, an index entry or `HEAD` is never accepted as proof of identical bytes.
18. As a reviewer, I want symlinks captured as their targets without following them out of the project, and a retargeted link assessed against both old and new targets for **Risk lanes**, so that a link cannot smuggle a change.
19. As a maintainer, I want the root `node_modules`, the root `.pi/agent-sessions`, and `.git` administrative entries (root and nested) excluded, so that capture ignores noise and the bookkeeping Bootstrap itself writes.
20. As an operator with submodules or nested repositories, I want their checked-out files captured rather than just commit IDs, so that edits inside them are seen.
21. As an operator, I want a declared scope to still filter the capture, and an omitted scope to mean the whole project outside the exclusions, so that existing scoped checks keep working.
22. As an operator, I want unreadable paths, detected concurrent mutation, and exhausted file, byte or time budgets (including one oversized untracked file) to make the snapshot *incomplete* rather than unchanged, so that missing evidence cannot authorize success.
23. As an operator, I want a passing check with incomplete evidence reported `unverified`, and unknown lane scope to floor at `closed` when a closed lane is configured and `wide` otherwise, so that existing consumers keep their conservative behavior.
24. As an operator, I want a Git index lock alone not to invalidate a capture, so that an active tool does not spuriously fail verification.
25. As an operator upgrading mid-run, I want older records to stay readable as history but never compared with new snapshots for current verification or a `contained` lane, so that mixed-version evidence cannot produce a false pass.
26. As an operator whose run crosses the upgrade with a legacy lane baseline, I want unknown change scope reported rather than a fresh baseline taken after work began, so that the baseline is never silently reset.
27. As a maintainer, I want verification records at v3 and lane snapshots at v2 with no SQLite or run-manifest version bump, so that the change is contained.
28. As a maintainer, I want a measured end-to-end latency baseline on a documented 100,000-file fixture larger than 64 MiB with ignored and untracked inputs, reported cold and warm separately, so that the latency ceiling is set from data before P0 is called done.

### Write scope enforcement

29. As an operator, I want each **Attempt**'s observed changes compared with its declared `write_paths`, so that a **Node** cannot modify files outside its **Write scope** unnoticed.
30. As an operator, I want a **Node** with omitted or empty `write_paths` (including a **Command node**) to be permitted no observed change, so that "no declaration" means read-only.
31. As an operator, I want `read_paths`, `required_artifact_paths` and output contracts never to grant write permission, and in-checkout build outputs to be declared in `write_paths` if they must persist, so that permission is always explicit.
32. As an operator, I want a rename to affect both source and destination paths, and permission for a symlink path not to authorize its target, so that a move cannot cross the scope boundary.
33. As an operator, I want net endpoint changes to be what counts, so that files created and removed (or edited and reverted) within one attempt do not raise false violations.
34. As an operator, I want Write scope to default to warning-only in P0 with blocking as an explicit opt-in, so that existing graphs keep running while I migrate.
35. As an operator, I want the mode resolved explicit value, then project default, then global default, then built-in default, so that precedence is predictable.
36. As a factory publisher, I want the selected mode frozen into the published **Factory definition version**, so that a queued input behaves the same regardless of later config edits.
37. As an operator, I want live operator policy re-checked at launch where it may only strengthen, never weaken, a published requirement, so that policy and published intent never conflict silently.
38. As an operator, I want the effective mode bound to the run and not reread on revisions or recovery, so that behavior is stable for the run's lifetime.
39. As an operator in warning-only mode, I want a definite violation reported only with attributable evidence (otherwise "unknown scope"), and no change to attempt outcomes, so that the warning mode is informative but harmless.
40. As an operator in blocking mode, I want a passing test, artifact or earlier check never to substitute for passing Write scope evidence, and incomplete evidence to be `unverified` and unable to authorize success, so that the gate cannot be bypassed.
41. As an operator, I want a proven violation to record the node, attempt, offending paths and allowed scope as durable evidence, fail the attempt, block its dependants and settle its loop under existing failure rules, so that the finding is auditable.
42. As a maintainer, I want a scope violation never to fabricate a **Decision node** reject verdict, reserve a revision, create a successor handoff, or roll back files, so that there is no second feedback path and the command decision-routing contract (ADR 0007) is preserved.
43. As a reviewer, I want ordinary actionable test failures to keep using the existing verdict, reservation and handoff path, so that only genuine scope violations change behavior.

### Checkout-exclusive observation

44. As an operator, I want coordination keyed to the physical checkout (not run ID, path spelling, Git repository, or declared glob), so that two runs on the same directory are always recognized.
45. As an operator with blocking Write scope or active **Risk lanes**, I want other work on that checkout excluded from each **Attempt**'s observation window, with Agents and Command nodes both treated as potential writers, so that every change is attributable.
46. As an operator, I want members of one review loop to run in dependency order with non-overlapping observation windows without re-acquiring a conflicting loop hold, so that a loop cannot deadlock itself.
47. As an operator using **Risk lanes**, I want outside work excluded from the cumulative loop baseline through finalization, including parked periods, revisions and human waits, and the per-attempt scope check kept separate from that cumulative comparison, so that a parked revision cannot absorb a sibling's changes.
48. As an operator, I want both **Direct runs** and factory launches on the updated harness to participate even in warning-only mode, so that a non-enforcing run cannot overlap an exclusive observation.
49. As an operator, I want existing concurrency preserved when neither run needs exclusivity, and existing Capacity holds and overlapping-path ownership unchanged, so that throughput does not regress.
50. As a maintainer, I want exclusivity built from the existing admission and recovery mechanisms (no new dispatcher scheduler), so that complexity stays contained.
51. As an operator, I want a different physical checkout to have its own guard and keep running, so that unrelated work is not serialized.
52. As an operator, I want interference or loss of valid observation reported as unknown scope rather than blamed on a node, and the hold kept (status `needs_attention`, existing recovery and settlement) when a writer may still be active, so that I never act on a guess about Host liveness.
53. As an operator, I want it stated plainly that this is cooperation among participating runs and not a filesystem sandbox, so that I do not over-trust it against manual editors, older harnesses or background processes.

### Structural refactor

54. As a maintainer, I want the factory operations facade split by workflow (version publication/restore, input admission and FIFO launch, direction/exhaustion requests, constraint proposals, settlement/clearance/retirement, passive inspection) behind one internal storage module, so that each module hides its SQL and state invariants.
55. As a maintainer, I want each mutating workflow to own its complete transaction, with reservation and release authorization kept as separate commits and settlement and **Operator clearance** each committing their transitions together, so that atomicity is not broken by the split.
56. As a maintainer, I want passive opens kept separate from writer recovery and launch preflight, so that inspection never recovers a hot journal or upgrades a database and receipt lookup never needs the coordination database.
57. As a maintainer, I want the run lifecycle split into planning, launch, passive observation, and cancellation/recovery/cleanup behind the existing service interface, so that the public surface and test imports are unchanged.
58. As a maintainer, I want launch to keep its request-key-then-run lock order, the synchronous release handoff, and the distinction between an uncertain commit and a definite pre-release failure, so that crash-safety is preserved.
59. As a maintainer, I want read-only telemetry, launch-time memory, and attempt snapshot capture to have their own seams (a separate read-only projection, typed digest-pinned launch evidence, and shared snapshot code at the worker and command runner), so that P1–P3 land without re-growing either facade.
60. As a maintainer, I want no schema change, hook framework, or dispatcher tool change from the refactor, so that it is behavior-preserving and verifiable.

## Implementation Decisions

### Typecheck gate
- A new `typecheck` suite joins the runner's suites and is included in `all` once the baseline is clean; `deterministic` stays runnable without Pi or `tsc`; `runtime` stays the separate check of loader behavior.
- It uses a preinstalled TypeScript compiler and the declarations from a supported Pi installation, with explicit overrides for both. The check configuration is generated outside the extension checkout, with ESM/Bundler resolution and explicit mappings for Pi's extension-loader aliases (Pi AI's extension view and the packaged TypeBox). No installs, no checkout-local `node_modules`, no fallback stubs. Declaration paths are validated first; compiler and declaration versions are reported.
- Check roots are the production entry points and production sources (and transitive imports) of Bootstrap, factory, coms and the widget. Strict mode, no emit, library checking skipped. Test files and test support are deferred as roots. Existing diagnostics (193 measured in the prototype) are fixed, not allowlisted; the count is evidence of work, not a threshold.
- Missing compiler or declarations: `UNVERIFIED` by default, failure under `--strict`. Compiler diagnostics always fail once the suite runs. The prototype's reproduction notes (on its `prototype/` branch) are the starting evidence; the prototype itself is not merged.

### Snapshots
- One bounded filesystem inventory and hashing path serves Git and non-Git checkouts, rooted at the real project directory. Git may assist discovery but is never the proof of identity.
- Identity: relative path presence, kind, executable state where supported, SHA-256 of regular-file bytes or the exact symlink target (captured without following out of the project).
- Exclusions: root `node_modules`, root `.pi/agent-sessions`, `.git` administrative entries at the root and in nested checkouts. Ignored and untracked files are included; nested repository contents are captured as files.
- Declared scope filters; omitted scope covers the whole project outside exclusions.
- Incompleteness (unreadable paths, concurrent mutation, file/byte/time budget exhaustion, a single oversized untracked file) yields an incomplete snapshot, never "unchanged". Consumers keep their outcomes: `unverified`, and lane floor `closed`/`wide`.
- Formats: verification v3 and lane snapshot v2, no SQLite or manifest bump. Older records are history only. Legacy and new snapshots are never compared for current verification or `contained`.
- Acceptance: complete, repeatable capture on a 100,000-file fixture over 64 MiB including ignored and untracked inputs; cold and warm latency reported separately on documented hardware; the ceiling is set from the measured baseline before P0 is declared done. This supersedes the roadmap's earlier index-only shortcut and its old latency assumption.

### Write scope and checkout exclusivity
- Attribution: key coordination to the physical checkout. Under blocking Write scope or active **Risk lanes**, exclude other work on that checkout from each Attempt's observation window; Agents and Command nodes are all potential writers. A review loop's members run in dependency order with non-overlapping windows and do not re-acquire a conflicting loop hold. For **Risk lanes**, the cumulative loop baseline is protected through finalization (parked periods, revisions, human waits), and the per-attempt scope check stays separate.
- Both Direct runs and factory launches on the updated harness participate even in warning-only mode. Existing concurrency, Capacity holds and overlapping-path ownership are unchanged when exclusivity is not needed. Built on existing admission and recovery, no dispatcher scheduler. Per-checkout guard; no worktree provisioning.
- This is cooperation, not a sandbox. On interference or lost observation, report unknown scope, do not blame a node; keep the hold while a writer may be active (`needs_attention`, existing recovery and settlement).
- What counts: complete before/after attempt snapshots; observed project-relative paths compared to `write_paths`; renames affect source and destination; a symlink path's permission does not authorize its target; omitted or empty `write_paths` permits no observed change (including Command nodes); `read_paths`, `required_artifact_paths` and output contracts never grant writes; net endpoint changes only.
- Configuration: default warning-only; blocking is opt-in. Explicit value, then project default, then global default, then built-in. The mode is resolved and frozen when a factory version is published and resolved at launch for a Direct run. Live operator policy is re-checked at launch and may only strengthen. The effective mode binds to the run and is not reread on revisions or recovery; a queued input's bound version is never rewritten.
- Outcomes: warning-only reports a definite violation only with attributable evidence, else unknown scope, and does not change attempt outcomes or demand exclusivity by itself. Blocking mode credits no substitute evidence; incomplete evidence is `unverified`. A proven violation records node, attempt, offending paths and allowed scope as durable evidence, fails the attempt, blocks dependants and settles the loop under existing failure rules, with no fabricated reject verdict, no revision reservation, no successor handoff and no automatic rollback. ADR 0007 stays intact.

### Module boundaries
- Factory operations: keep the existing facade. One internal storage module (connection policy, attachment, migrations, row integrity, reusing the existing record codecs). Workflow modules: version publication/restore; input admission and FIFO launch; direction/exhaustion requests; constraint proposals; settlement/clearance/retirement; passive inspection. Each mutating workflow owns its transaction; reservation and release authorization stay separate commits; settlement and clearance each recheck evidence and commit the transition, both Capacity-hold deletions, the managed-run association and request fencing together. Manager authority, deletion guards and shared release-evidence validation remain single sources of truth; the constraint-proposal checkout lock and durable pending-write/file-sync protocol are kept.
- Lifecycle: keep the existing service and exports. Planning (normalization, definition preparation, staged-plan validation/replay) hands prepared launch data to launch. Launch owns lock order, evidence preparation, Host startup/readiness, in-flight draining with retained partial handles, and exclusive `release.json` publication. The factory owns SQLite release authorization and Bootstrap owns marker publication, with the synchronous handoff and the uncertain-versus-definite distinction preserved. Cancellation, recovery, repair and cleanup stay on the run-lock protocol including the direct-run pre-lock cancellation intent. Passive status/report/steering observation is separate from repair and auto-cleanup.
- Downstream seams: telemetry is a separate read-only projection shared by inspect and the web viewer, never calling a repair-capable status path, with missing or damaged evidence report-only; launch-time memory follows the learned-constraints precedent (typed digest-pinned evidence persisted before any Host starts, verified at worker admission, capture kept out of the release hook); snapshot capture stays in the agent worker and command runner through shared snapshot code at per-attempt before/after points.
- Refactor acceptance: preserve existing imports, sync/async contracts, lock order, persisted formats and dispatcher tool surface; no hook framework, no schema change.

### Cross-cutting
- No SQLite (`v13`) or manifest/completion (`v9`) bump in P0, and no change to dispatcher tool schemas (8 tools, 24,882-character ceiling). Run-evidence formats may version (verification v3, lane v2) as above.
- Forward compatibility: nothing may hardcode a single-checkout assumption that blocks per-run worktrees later.
- Update `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` where behavior is described, checking for stale claims, and the orchestrator skill guides outside the repo.

## Testing Decisions

A good test exercises externally visible behavior (suite output, recorded evidence, run and node outcomes, whether work was admitted) rather than pinning implementation bodies to a facade. Use the highest existing seam; there are four and only the first adds a new suite.

1. **Test-runner seam** (`bootstrap/run-tests.ts` via its suite-runner tests): the `typecheck` suite exists and is in `all`; missing compiler or declarations are `UNVERIFIED` by default and fail under `--strict`; compiler diagnostics fail in both modes; `deterministic` is unaffected. The real `tsc` run is validated by running the suite itself, kept out of the unit tests.
2. **Evidence and lane seam** (verification, lane and worker/command-runner tests, on real temporary checkouts, Git and non-Git): identity (content, mode, symlink target), exclusions, ignored/untracked inclusion, submodule and nested-repo content, declared scope filtering, incompleteness cases (unreadable, concurrent mutation, budget, oversized file) producing `unverified` and the lane floor, legacy-record handling, and the Write scope cases below. A separate benchmark script (not in the default suite) measures the 100,000-file fixture, cold and warm.
3. **Coordination seam** (ownership and runtime-ownership tests): disjoint branches, and a Direct run against a factory run, cannot overlap an exclusive window on one physical checkout; an unrelated checkout continues; parked revisions cannot absorb a sibling's changes into the **Risk lane**; loop members proceed without self-deadlock; a surviving writer keeps the hold; interference reports unknown scope.
4. **Refactor regressions** (existing tests, no new ones): crash-window, hot-journal, settlement, cancellation and passive-read suites stay green; source-layout checks are adapted to keep their coverage rather than pin bodies to a facade.

Write scope cases to cover: a legitimate in-scope change; an out-of-scope change; omitted scopes on Agents and Command nodes; a required artifact outside scope; a rename across the scope boundary; warning-only and incomplete evidence; a violation cannot create a successor handoff or consume revision budget while an expected test rejection still can; a queued factory input uses its bound version and live policy cannot weaken enforcement.

Prior art: the existing evidence, lane, ownership, run-tests, review-loop and factory settlement tests, and the loop/command-decision tests for ADR 0007 behavior.

## Out of Scope

- Blueprints, protected-test structure, acceptance auditing (P1), telemetry and outcome recording (P2), institutional memory (P3). Their decisions are mapped separately; only their seams are reserved here.
- Per-run git worktree concurrency, Linux OS sandboxing, and external intake adapters (P4).
- Re-designing runtime **Steering notes** (ADR 0009) or any autonomous remediation or deployment workflow.
- Filesystem-level sandboxing or protection against manual editors, older harnesses, or untracked background processes.
- Checking test files and test support as typecheck roots; this is a later phase.
- Automatic rollback of out-of-scope edits.

## Further Notes

- Suggested ticket seams for `to-tickets`: typecheck baseline and suite; snapshot capture and formats (with the benchmark); per-attempt Write scope comparison and outcomes; checkout-exclusive observation; operations module split; lifecycle module split. The two splits are behavior-preserving and can land before or alongside the snapshot work, but the enforcement tickets should build on the shared snapshot code.
- The map's remaining open items (migration batching across P0–P3, and whether **Risk lanes** ever skip nodes) do not block this spec, because P0 adds no persisted-schema change.
- This spec was produced from resolved decision tickets and did not re-open any of them.
