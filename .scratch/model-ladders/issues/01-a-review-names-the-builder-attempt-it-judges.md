# 01: A review names the builder attempt it judges

**What to build:** A preparatory refactor with no change in behaviour. Today a review loop assumes that a builder's attempt and the review of it share a number. Record explicitly which builder **Attempt** each review judges, and make every reader use that record, so that a later ticket can let a builder fail and try again before anyone reviews it. See the spec's *Attempts and loops* and *Further Notes*.

**Spec:** [spec.md](../spec.md). User stories: —.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Every reader that pairs a builder attempt with a review uses one shared lookup: admission, handoffs, recovery, budget, reports, review history, the non-convergence diagnostic, Risk lane baselines and delegate history.
- [ ] A test with deliberately different builder and reviewer attempt numbers proves the lookup returns the right pair.
- [ ] Runs saved before this change still read correctly, with the pairing derived from the shared number.
- [ ] Plan fingerprints and visible output are unchanged, and existing tests pass without edits to their assertions.
- [ ] Any remaining code that relies on equal numbers is listed in this ticket's notes with the reason it is safe.
- [ ] The deterministic and typecheck suites pass.
