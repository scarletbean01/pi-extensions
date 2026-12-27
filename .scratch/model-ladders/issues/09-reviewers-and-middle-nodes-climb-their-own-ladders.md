# 09: Reviewers and middle nodes climb their own ladders

**What to build:** A reviewer or middle node in a loop can have a ladder too. It moves up only because of its own failures, never because the builder's work was rejected. See the spec's *Attempts and loops*.

**Spec:** [spec.md](../spec.md). User stories: 23, 24.

**Blocked by:** [08: Rejections climb the builder's ladder](08-rejections-climb-the-builders-ladder.md)

**Status:** ready-for-agent

- [ ] A reviewer that fails is replaced on its own ladder and judges the same builder attempt again, without using up a builder try.
- [ ] A fresh reviewer gets the review history, so it can follow up on earlier findings.
- [ ] A middle node's failure is retried on its own ladder before the loop moves on.
- [ ] A node that has moved up stays on that rung for later revisions.
- [ ] Without a ladder, a reviewer's or middle node's failure settles the loop as it does today.
- [ ] The default budget adds each member's own ladder tries minus one, as the spec describes.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
