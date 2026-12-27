# 01: A review names the builder attempt it judges

**What to build:** A preparatory refactor with no change in behaviour. Today a review loop assumes that a builder's attempt and the review of it share a number. Record explicitly which builder **Attempt** each review judges, and make every reader use that record, so that a later ticket can let a builder fail and try again before anyone reviews it. See the spec's *Attempts and loops* and *Further Notes*.

**Spec:** [spec.md](../spec.md). User stories: —.

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Every reader that pairs a builder attempt with a review uses one shared lookup: admission, handoffs, recovery, budget, reports, review history, the non-convergence diagnostic, Risk lane baselines and delegate history.
- [x] A test with deliberately different builder and reviewer attempt numbers proves the lookup returns the right pair.
- [x] Runs saved before this change still read correctly, with the pairing derived from the shared number.
- [x] Plan fingerprints and visible output are unchanged, and existing tests pass without edits to their assertions.
- [x] Any remaining code that relies on equal numbers is listed in this ticket's notes with the reason it is safe.
- [x] The deterministic and typecheck suites pass.

## Notes

- The reviewer freezes its builder assignment in `<reviewer>.<review-attempt>.review-pairing.json` before claiming input. The pairing does not authorize work; the handoff offer and claim still do. A missing record retains the legacy shared-number interpretation unless another review already explicitly claims that builder attempt. In that case there is no assignment yet. The sidecar is not part of the plan fingerprint or visible report output.
- Cancellation propagation (`repair-cleanup.ts`) now resolves the builder's review iteration before blocking a follower. A reserved feedback revision identifies the follower even if its builder fails before a new review is assigned. Steering evidence in `factory/proposals.ts` uses node-attempt authorization; its separate revision-eligibility check uses reservation 2 and reviewer verdict 1 deliberately, since those are reviewer-iteration records, not builder attempt numbers.
- Ordinary iteration scheduling still reserves a whole iteration, starts members at 1, advances middle nodes with the review iteration, and restores contiguous per-node transitions using the plan bounds (`review-loop.ts`, `handoff.ts`, the workers and status/viewer enumeration, including historical feedback-source selection in `factory/viewer/attempt-resolution.ts`). A current attempt's `+1` denotes that same node's local next attempt; a review's `+1` in a reservation denotes the next reviewer iteration. These are safe while the ordinary scheduler has no independent retries. A later scheduler must assign the pairing before routing a review of different-numbered work and revisit the claim scan, limits and display labels.
- The one-pass persona fallback still allocates the builder and reviewer at `max_revisions + 2` after the last ordinary rejection. Its escalation record, reservation, launch, readiness, repair and folded status/viewer slot still share that pass number (`review-plan.ts`, `review-loop.ts`, `launch.ts`, `handoff.ts`, `repair-cleanup.ts`, `observation.ts`, `factory/viewer/attempt-resolution.ts`). Both allocations are made together and neither can retry; general agent succession belongs to later tickets.
- The loop-wide Risk lane baseline is intentionally taken before builder attempt 1. The builder writes its own attempt-scoped before-snapshot, the reviewer writes its own after-snapshot, and the assessment uses the pairing to select per-attempt builder evidence.
