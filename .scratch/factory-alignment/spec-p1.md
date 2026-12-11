# Factory alignment P1: factory blueprints, protected specification tests, and acceptance auditing

Status: ready-for-agent. Prepared 2026-12-09 from the resolved decision ticket [Decide review-loop topology and protected-test structure for factory blueprints](issues/05-decide-blueprint-loop-topology-and-protected-tests.md#resolution) of the [Factory alignment map](map.md), building on [spec-p0.md](spec-p0.md). Vocabulary follows `GLOSSARY.md` (**Software factory**, **Factory blueprint**, **Factory definition version**, **Persona**, **Node**, **Command node**, **Decision node**, **Loop body**, **Write scope**, **Risk lane**, **Direction request**). Preserve ADRs 0001–0009. The decision ticket holds the detail; this spec collapses it into one buildable plan and does not restate rationale.

**Depends on P0.** The protected-test guarantee exists only because P0's mechanical **Write scope** enforcement and shared snapshot evidence are built first. Do not ship P1 blueprints before P0 enforcement is available.

## Problem Statement

Operators who want a useful **Software factory** today must hand-author a whole graph, and the graphs most people would write are unsafe in two ways:

1. **There is no starting point.** Assembling a valid graph means knowing the loop invariants, the Persona shape, the model-alias convention and the verification wiring. Every operator re-derives them, and many stop at a single agent.
2. **The implementer can grade its own homework.** An implementing **Agent** that can edit tests can make a failing suite pass by weakening the tests. Nothing in a hand-written graph separates the author of the specification tests from the author of the code, so a green run does not mean the brief's acceptance criteria were met.
3. **Expensive review is wasted on broken code.** An LLM reviewer in the loop wakes on code that does not even compile or pass its checks, burning tokens on findings a deterministic check would have produced for free.
4. **Nobody audits the brief against the result.** Tests that pass may cover a different thing than what was asked. No **Node** reports which acceptance criteria are uncovered or which tests are tautological, so the author of the intent never hears about gaps.

## Solution

From the operator's perspective, after P1:

- `/factory publish --template <name>` pre-fills the existing publish editor with one of **three bundled Factory blueprints**: `review-droid`, `code-droid-fast`, and `code-droid-verified`. Persona bodies are embedded in the template. Validation and the human confirmation step remain the only commit path.
- `code-droid-fast` is the zero-token verification variant, in which a failing command decision sends the implementer back. `code-droid-verified` gates an LLM `reviewer` behind required checks, so the reviewer only sees code that already passed them. The two are separate blueprints because **Loop bodies** stay disjoint.
- In both code blueprints a `test-author` owns the test paths and sits upstream of the loop, and the `implementer` owns only source paths. Under blocking **Write scope** the implementer cannot weaken the specification tests.
- A defective test is never repaired by a loop member. The loop exhausts its revisions and settles `needs_attention`, the intended human gate.
- A read-only `acceptance-auditor` closes each code blueprint as a terminal sink. It reports covered and uncovered criteria and weak tests. It never approves gaps; a hard gate exists only when the operator adds an optional human **Direction request** step.
- `review-droid` is a read-only parallel fan-out ending in a `review-synthesizer` whose structured result is advisory. Its mutation probe runs only on its own reviewer, against a scratch copy.
- All three blueprints publish with blocking **Write scope**. They reference only the model aliases `fast`, `build` and `reason`, and publication fails naming any alias that is missing.
- There is no SQLite or manifest change, no ambient skills, and no byte added to the dispatcher tool schemas.

## User Stories

### Blueprint discovery and publishing

1. As an operator, I want `/factory publish --template <name>` to pre-fill the existing editor, so that I start from a working graph instead of a blank page.
2. As an operator, I want exactly three bundled blueprints (`review-droid`, `code-droid-fast`, `code-droid-verified`), so that the choice is small and each one is well-tested.
3. As an operator, I want the existing validation and human confirmation to remain the only way a blueprint becomes a published **Factory definition version**, so that a template never bypasses review.
4. As an operator, I want an unknown template name to fail with the list of bundled names, so that a typo is obvious.
5. As an operator, I want Persona bodies embedded in the template, so that publishing needs no extra files and the result is reproducible.
6. As a maintainer, I want templates to live as reference JSON in the extension repository, so that they are versioned, reviewable and testable like code.
7. As an operator, I want templates to reference only the aliases `fast`, `build` and `reason`, so that one small convention covers every role.
8. As an operator with a missing alias, I want publication to fail with a message naming that alias, so that I know exactly what to define.
9. As an operator, I want no silent fallback to the session model when an alias is missing, so that a cheap node never quietly runs on the wrong tier.
10. As an operator, I want the factory guide to document the three roles with an example `modelAliases` block, so that I can configure aliases without reading source.
11. As a maintainer, I want templates to add zero bytes to the dispatcher tool schemas and zero `factories.sqlite` or manifest changes, so that the 8-tool ceiling and storage stay untouched.
12. As a maintainer, I want no ambient skills in any bundled Persona, so that ADR 0008 holds by default.

### Code blueprints and protected tests

13. As an operator, I want a `test-author` to own the test paths and run upstream of the loop, so that the specification tests exist before implementation starts.
14. As an operator, I want the `implementer` to be authorized to write source paths only, so that it cannot edit the tests it is judged by.
15. As an operator, I want the implementer's edit under a test path to fail mechanically under blocking **Write scope**, so that weakening a test is caught by the harness and not by the model's good behavior.
16. As an operator, I want a defective test to exhaust the loop's revisions and settle `needs_attention`, so that a human decides and no loop member rewrites the specification.
17. As an operator, I want no re-entry edge back to the `test-author`, so that the protected-test property cannot be bypassed through the graph.
18. As an operator choosing `code-droid-fast`, I want a failing command check to send the implementer back with zero LLM tokens, so that cheap failures stay cheap.
19. As an operator choosing `code-droid-verified`, I want the implementer's required checks to run before the `reviewer` wakes, so that the reviewer never sees code that fails its checks.
20. As an operator, I want a failing check never to wake the `reviewer`, so that review tokens are spent only on code that passes.
21. As a maintainer, I want the two code blueprints kept separate and **Loop bodies** disjoint, so that no engine change or ADR is needed in P1.
22. As a maintainer, I want strictly concentric shared-target loops recorded as a deferred option, revisited only when a real blueprint cannot be expressed without it, so that the one-loop-per-node rule is not loosened speculatively.
23. As a project owner, I want lane globs configured in project config and not shipped in templates, so that risk classification stays a project decision.
24. As an operator of `code-droid-verified`, I want the guide to say that the `reviewer` is where **Risk lane** approval depth applies, so that I know where a human approval is requested.

### Acceptance auditing

25. As the author of a brief, I want an `acceptance-auditor` to compare each acceptance criterion in the task input with the diff and the executed tests, so that I learn what was and was not covered.
26. As the author of a brief, I want its result to list `covered_criteria`, `uncovered_criteria` and `tautological_or_weak_tests`, so that gaps and hollow tests are named.
27. As an operator, I want the auditor to be read-only and a terminal sink with no decision, so that it cannot approve, reject or reroute anything.
28. As an operator, I want audit gaps to appear in its result and the run report and never be auto-approved, so that a gap is never silently accepted.
29. As an operator who wants a hard gate, I want to be able to add an optional human **Direction request** step, so that blocking on gaps is a deliberate, human choice.

### Review droid

30. As a reviewer, I want `review-droid` to fan out read-only reviewers (context mapping, correctness, security boundary, mutation probe) in parallel, so that independent perspectives run at once.
31. As an operator, I want read-only reviewer nodes to declare no writable paths, so that any write fails them under blocking **Write scope**.
32. As an operator, I want `review-synthesizer` to use an all-success join, so that a failed reviewer blocks it with a named cause and a partial review is never presented as complete.
33. As a pull-request author, I want the synthesizer's structured result (summary, risk class, inline findings with path, line, severity and suggestion, and uncovered acceptance gaps) to be advisory with no verdict, so that it informs and does not gate.
34. As a maintainer, I want the mutation probe to exist only on its own reviewer inside `review-droid`, with shell access limited to a scratch copy, so that no write-capable probe runs inside a code loop.
35. As a maintainer, I want the probe's safety to rest on the snapshot check of the real checkout plus a persona instruction, and no new sandbox claimed, so that the docs never overstate isolation (P4 is out of scope).

### Write scope posture

36. As an operator, I want all three blueprints to publish with blocking **Write scope**, so that the protected-test guarantee is on by default.
37. As an operator, I want operator policy to be able to strengthen but never weaken the template's mode, so that a project cannot silently downgrade a published guarantee.
38. As an operator, I want the guide to state that overriding to warning-only removes the protected-test guarantee, so that the trade is explicit.

## Implementation Decisions

### Blueprint catalog and materialization
- Exactly three starter blueprints ship in P1: `review-droid`, `code-droid-fast`, `code-droid-verified`. Adding more is a later decision.
- `/factory publish --template <name>` materializes a bundled reference definition into the existing publish editor. The existing validation and human confirmation are the only commit path. Template discovery is a static bundled catalog inside the extension; there is no database table and no new dispatcher action.
- Persona bodies are embedded in each template as inline persona definitions in the draft. The publish path resolves them from the draft and freezes them in the retained definition; nothing is written to any agents directory and a template persona never collides with an operator persona of the same name. The inline-persona field is optional on the draft and needs no SQLite or manifest version bump (decided with the operator at ticket time). Templates add no ambient skills ([ADR 0008](../../docs/adr/0008-no-ambient-skills-by-default.md)).
- Zero `factories.sqlite` or `manifest.json` / `WorkerCompletion` changes, and zero added bytes to the dispatcher tool schemas (the serialized ceiling in the tools test stays satisfied).

### Model aliases
- Templates reference only `fast`, `build` and `reason`. A missing alias fails publication with a message naming it; no fallback to the session model. The factory guide documents the three roles (`fast` for scouting and structural indexing, `build` for implementation and test authoring, `reason` for planning, review and auditing) with an example alias block.

### Loop topology
- The disjoint-loop invariant stands; there is no engine change and no ADR in P1.
- `code-droid-verified`: the `implementer` runs with required checks (including the `typecheck` suite introduced by P0 once available) feeding the LLM `reviewer`, so the reviewer only sees code that already passed them.
- `code-droid-fast`: a separate zero-token variant whose command decision routes failures back to the `implementer`.
- Strictly concentric shared-target loops stay a recorded, deferred option needing its own ADR and spec (it would touch one-loop-per-node, loop-long ownership, revision budgeting, finalization and the loop badge).

### Protected tests and audit
- `test-author` (writes test paths only) sits upstream and outside the **Loop body**; the `implementer` writes source paths only. Under blocking **Write scope** the implementer cannot weaken specification tests.
- Start with bug-fix regression tests in `code-droid-fast`, not every test in every blueprint. Before admitting the `implementer`, a command check runs the new regression test against the unfixed source and verifies the expected behavioral failure. Start with one supported test runner that can identify the named test and its expected assertion failure. An already-passing test, setup error, or failure the check cannot classify blocks admission with the reason shown to the operator; a nonzero exit or a generic error message alone is not proof. The existing post-build command gate must then see that same protected test pass. Use blocking **Write scope** for test integrity; do not add a separate digest-lock feature or change the schema.
- A defective test is not repairable by any loop member. If the pre-build check catches it, the builder never starts; if it first surfaces inside the loop, the loop can exhaust its revisions and settle `needs_attention`. There is no test-author re-entry edge.
- `acceptance-auditor` is a read-only (`reason`) terminal sink with no decision. It reports covered criteria, uncovered criteria and tautological or weak tests, drawn from the task input, the diff and the executed tests. Its output is part of its result and the run report. It never auto-approves gaps. A hard gate exists only through an operator-added optional **Direction request** human step.
- `review-droid` is a parallel read-only fan-out ending in `review-synthesizer` with an all-success join. The synthesizer's structured result is advisory with no verdict. The scratchpad mutation probe exists only on `review-droid`'s mutation-probe reviewer, whose shell is limited to a scratch copy; its safety rests on the snapshot check of the real checkout plus persona instruction. No new sandbox is claimed.

### Write scope and lanes
- All three templates publish with blocking **Write scope**; operator policy may only strengthen it. Read-only nodes have empty write paths, so any write fails them. Overriding to warning-only removes the protected-test guarantee, and the factory guide says so.
- Templates ship no **Risk lane** globs; projects configure lanes in project config. The guide notes that `code-droid-verified`'s `reviewer` is where lane approval depth applies.

### Cross-cutting
- No SQLite (`v13`) or manifest/completion (`v9`) bump in P1.
- Update `docs/factory-guide.md` (blueprints, alias roles, Write scope posture), `bootstrap/README.md`, and `GRAPH-SPEC.md` where it describes loop topology, checking for stale claims, plus the orchestrator skill guides outside the repository.

## Testing Decisions

A good test asserts externally visible behavior (does the draft validate, what does publication refuse, which nodes were admitted or woken, what outcome settled) and does not pin template prose or persona wording. Use existing seams; only the first adds a test file.

1. **Launch-planner dry-run seam plus the dispatcher schema budget test.** Each bundled template runs through the launch planner as a dry run and must validate. Assert each template's frozen draft carries blocking **Write scope**, publishing fails naming a missing alias, and the serialized dispatcher tool schemas gain zero bytes against the ceiling.
2. **Publish command seam** (existing publish tests): `--template` pre-fills the editor, an unknown name lists the bundled names, and the existing confirmation remains the sole commit path.
3. **P0 evidence and lane seam** (existing, on real temporary checkouts): an `implementer` edit under a test path fails mechanically; a failing check never wakes the `reviewer`; a defective test exhausts the loop to `needs_attention` and is not rewritten; a read-only node that writes fails. Use deterministic stand-in agents; the real models are not exercised.

Prior art: the existing template/dry-run, publish, loop-decision, command-decision and tool-schema budget tests, and the P0 Write scope cases.

## Out of Scope

- Concentric shared-target loops and any `GRAPH-SPEC.md` or loop-engine change.
- More than three blueprints, and a user-defined template catalog or registry.
- Telemetry and outcome recording (P2), institutional memory (P3), and worktrees, sandboxing or external intake adapters (P4).
- A filesystem sandbox for the mutation probe.
- An automatic hard gate on audit gaps; only an operator-added human step blocks.
- Skills as a template delivery mechanism.

## Further Notes

- Suggested ticket seams for `to-tickets`: template catalog and `--template` materialization with the alias failure; `code-droid-fast`; `code-droid-verified`; `acceptance-auditor` contract and persona; `review-droid` fan-out and synthesizer; documentation. The two code blueprints share the `test-author` and `acceptance-auditor` pieces, so those land first.
- This spec was produced from resolved decision tickets and did not re-open any of them.
