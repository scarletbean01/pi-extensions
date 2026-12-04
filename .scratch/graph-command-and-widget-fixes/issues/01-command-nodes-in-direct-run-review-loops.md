# 01: Command nodes in direct-run review loops: attempt-2 input and reviewer feedback

**What to build:** Fix the two P0 failures of command nodes inside review loops of a direct run.

1. **Attempt-2 task input (P0-1).** On revision attempt N ≥ 2 the direct-run branch of command-node admission (`bootstrap/command-runner.ts` ~1458-1468) looks for `<instance>.N.input.json`, which is never written (`lifecycle.ts` ~2593 writes attempt 1 only). Make it read the same immutable input an agent worker reads (`attemptKey(review_plan, instance_id)`, see `node-admission.ts` `requireManagedTaskInput` and `worker.ts` ~1671-1685), verify learned constraints against it on every attempt, and point `BOOTSTRAP_TASK_INPUT_PATH` (`command-runner.ts` ~808) at a file that exists on every attempt.
2. **Reviewer feedback in graph loops (P0-2).** `BOOTSTRAP_PREDECESSOR_PATHS` is built from `inboundEdgesOf(config)` (`command-runner.ts` ~792-797). On a revision, `config.predecessor` is set to the loop reviewer (~1426-1432) but graph runs always carry `inbound_edges`, so the reviewer's result path is missing (root target: `{}`). Include the reviewer's result for the current predecessor attempt on revisions, in graph topology exactly as chain topology already does, without dropping real inbound edges.

Spec: `../spec.md` (Decisions: parity rule). Findings: `../findings/cmd-findings.md` P0-1, P0-2 and Repro A and B (re-verify every cited line against the code before editing).

**Blocked by:** None

**Delegation tier:** agy `gemini-4-hydrogen-high`

**Status:** not started

- [ ] A direct-run graph and a direct-run chain with a review loop whose target, intermediate or decision node is a command node complete revision attempt 2 and later with `use_learned_constraints: true` (Repro A), the same outcome as the factory-managed run of the same plan.
- [ ] With `use_learned_constraints` on, a tampered or missing attempt-1 input still fails closed on attempt 2+ (the check is not skipped).
- [ ] On every attempt, `BOOTSTRAP_TASK_INPUT_PATH` names an existing file whose content hash matches the run's immutable input.
- [ ] On a graph review loop revision, `BOOTSTRAP_PREDECESSOR_PATHS` of a root command target contains the reviewer's result path (Repro B), and a non-root target contains both its real inbound edge(s) and the reviewer.
- [ ] Chain-topology behaviour and attempt 1 of every topology are unchanged (existing `command-node.test.ts`, `review-loop` and `lifecycle` suites still pass).
- [ ] New tests cover Repro A and B in direct form and assert the factory-managed form behaves identically.
- [ ] `bootstrap/README.md` and `bootstrap/HOST.md` contain no claim contradicted by this change.
