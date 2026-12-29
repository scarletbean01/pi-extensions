# 15: Per-model metrics and viewer display

**What to build:** An operator can see whether a cheap first rung pays for itself. Factory metrics count results per model, and the web viewer shows the climb. See the spec's *Display*.

**Spec:** [spec.md](../spec.md). User stories: 54–57.

**Blocked by:** [11: See the climb in the graph and reports](11-see-the-climb-in-the-graph-and-reports.md), [13: A used-up ladder asks a person instead of restarting](13-a-used-up-ladder-asks-a-person.md)

**Status:** ready-for-agent

- [ ] For each model, metrics report how many nodes it finished, how many it passed up the ladder and how often it was unavailable.
- [ ] A move to a fallback persona is counted separately from a move to the next rung.
- [ ] Missing or damaged evidence is reported as unavailable with a reason, never as zero.
- [ ] The numbers appear in `/factory metrics`, its JSON output and the viewer.
- [ ] The viewer shows a node's current model, try and rung, and its attempt history with reasons and skipped rungs.
- [ ] Text from models or providers is scrubbed and bounded like other viewer content.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

- From ticket 13 review r4 (non-blocking 2): while a replacement ladder agent is actively working (before `ladder-final.json` exists), `factory/viewer/attempt-resolution.ts` (`resolveSafeLadderSpeakerActor`, `resolveSharedNodeContext` progress check, and `entry.status === "closed"` branch of `resolveSingleAttemptFromContext`) can report the working replacement as uncertain or damaged:
  1. It reads the replacement's readiness and progress while still checking the root entry's `status` (which is `closed` because the first agent was replaced), showing `"Uncertain: The node's resource closed before an outcome was recorded"`.
  2. With `cheap x1, strong x2`, once `strong` starts its second try after a rejection (`.3`), `resolveSafeLadderSpeakerActor` picks the attempt that started the replacement (`.2`), throwing `"Progress attempt mismatch"` until the ladder finishes.
  Fix by using the replacement's own resource status and taking the attempt number from the latest attempt the replacement has started.
- Deferred from ticket 14 review r2 (findings 2, 3, 4):
  1. **Finding 2 (P2) — `factory/viewer/attempt-resolution.ts` (`resolveNodeAttempts`)**: when a ladder builder fails every try before any review, the fallback's attempt number is `1`, so `resolveNodeAttempts` counts down from the fallback's number and drops the builder's own failed attempts from the node's history. List the builder's own attempts separately and put the fallback's in front.
  2. **Finding 3 (P3) — `factory/viewer/attempt-resolution.ts` (`resolveSharedNodeContext`, `resolveNodeObservationWithContext`)**: `maxAttempts` includes the fallback attempt only for the reviewer or fallback instance, so the builder node (and error path) can show `"attempt 3 of 2"` for a fallback with `max_revisions: 1`. Use the fallback-aware maximum whenever the fallback is the reported attempt and in the error path.
  3. **Finding 4 (P3) — `bootstrap/observation.ts`, `factory/viewer/requests.ts`**: when a single-model fallback fails to start or reports failure after a ladder builder, include the fallback persona and its failure reason in the ladder exhaustion request text too (currently only single-model builders include the fallback startup failure reason).
