# 03: Pilot one real review loop with Luna high

**What to build:** After automated acceptance checks pass, use structured review in one manually launched direct Run on a small, real, scoped task. The builder uses Luna with thinking set to high and the reviewer uses the existing reviewer Persona. Record whether the findings made required fixes and optional suggestions clear. See the [source spec](../spec.md).

**Blocked by:** 02 — Carry structured review into Factory runs (which depends on 01).

**Status:** done (pilot run `pilot-ticket-03-one-real-structured-revi-bc5ba8f3`; notes in `~/.cache/review-loop-work/notes/03-pilot-structured-review-luna-high.md`)

- [x] Run the scoped task with the Agent Decision node opted in. Do not change Factory blueprint defaults or use a scripted Verdict in the real pilot.
- [x] Record the run reference, effective Verdicts, saved findings per review Attempt, which items the builder was asked to address, and how many revisions were spent. Note whether the builder stayed within the required revision scope.
- [x] Compare observed findings with the brief and evidence. Note any polish labeled as a blocker, any missed blocker, and any advisory that the builder treated as required. If the run doesn't encounter a case, mark it unobserved rather than claiming it passed or manufacturing a finding.
- [x] Record the qualitative outcome and any follow-up questions for non-convergence detection or escalation. Do not infer revision savings from one Run or start those deferred features as part of the pilot.
