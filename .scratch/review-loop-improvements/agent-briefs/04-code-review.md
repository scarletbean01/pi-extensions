# Code Review Brief — review-loop ticket 04 (planned fallback to a Verdict)

Repo: `/home/deplague/.pi/agent/extensions`, branch `review-loop-improvements`.

## What to review

- Diff: `git diff bceb8e0...HEAD` (three-dot). Commit list: `git log bceb8e0..HEAD --oneline` (one commit: `23f3c9d Implement ticket 04: planned escalation fallback to verdict`, 24 files, +3070/−293).
- Do NOT modify the working tree, do not commit, do not push. Read-only review plus running tests is fine.

## Spec source (Spec axis)

- `.scratch/review-loop-improvements/issues/04-run-one-planned-fallback-to-a-verdict.md` (ticket checklist)
- `.scratch/review-loop-improvements/spec-follow-ons.md` (authoritative spec: opt-in and plan binding, trigger and budget, admission/ownership/finalization, Testing Decisions, Out of Scope)
- `docs/adr/0014-continue-review-loops-with-a-planned-fallback.md`, `docs/adr/0013-bind-structured-review-to-the-plan.md`
- `GLOSSARY.md` for vocabulary.

## Standards source (Standards axis)

No CODING_STANDARDS.md/CONTRIBUTING.md exists in this repo; use the repo's existing conventions as evidenced by neighboring bootstrap/*.ts code, plus this smell baseline (Fowler, Refactoring ch.3). Repo-documented/established conventions override the baseline; baseline smells are always judgement calls, never hard violations; skip anything tooling enforces.

Baseline smells: Mysterious Name; Duplicated Code; Feature Envy; Data Clumps; Primitive Obsession; Repeated Switches; Shotgun Surgery; Divergent Change; Speculative Generality; Message Chains; Middle Man; Refused Bequest.

## Process

Run two independent passes with fresh context (use the Task/subagent tool if available; otherwise do them strictly sequentially and keep the sections separate). Then write your findings to `~/.cache/review-loop-work/review-04.md` with exactly this structure:

```
# Review — ticket 04 (commit 23f3c9d)

## Standards
(per file/hunk: (a) violations of established repo conventions — cite the file/pattern; (b) baseline smells — name the smell, quote the hunk. Mark hard vs judgement call.)

## Spec
((a) spec/ticket requirements missing or partial; (b) unasked-for behaviour (scope creep); (c) requirements implemented but wrong. Quote the spec/ticket line for each finding.)

## Summary
One line per axis: finding count + worst issue within that axis.
```

## Context already verified (don't redo)

- `node bootstrap/run-tests.ts deterministic`: 1998/1998 pass on HEAD (orchestrator run).
- Targeted suites (`escalation-fallback`, `structured-review`, `factory-structured-review`, `graph-loops`, `ownership`, `review-loop`, `tools`): pass per implementer.
- You may run additional targeted tests you think are missing (e.g. a spec point with no scripted coverage — call that out on the Spec axis).

Keep each axis report under 400 words. Precision over volume: a wrong "violation" costs more than a missed nit.