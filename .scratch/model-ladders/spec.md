# Climb a persona's model ladder before falling back to another persona

Status: ready-for-agent

Uses the [glossary](../../GLOSSARY.md) and follows [ADR 0020](../../docs/adr/0020-climb-a-persona-model-ladder-before-persona-fallback.md). Where this spec and an older spec disagree about `decision.fallback`, this one wins.

## Problem Statement

I want cheap models, such as a local one or Claude Haiku, to attempt work first, and stronger models to step in only when the cheap ones can't do it. Today I can't express that. An agent node runs on the one model its persona names. If that agent fails, crashes or stops without a result, the node fails and everything after it is blocked. The only escalation available needs a second persona, runs for a single pass, fires only when a structured review loop runs out of revisions, and is refused by factories. So I either pay for a strong model everywhere, or watch cheap runs fail and restart them by hand.

## Solution

A persona can name a **Model ladder** on one line:

```yaml
models: nemochonk x3, opus:high x2
```

Its nodes make up to three unsuccessful attempts on the first **Rung**, then move to the next. Failures and reviewer rejections both count. Each new agent starts from the checkout as the last one left it, knowing what went wrong. If the whole ladder is used up inside a review loop, a planned **Persona fallback** can hand the work to a different persona, once. Only then does the node end as it does today.

This works in Direct runs and factories. The dry run shows the worst case up front, and the graph, reports and metrics show which model did what, so I can tell whether the cheap rung pays for itself. Personas with a single `model:` behave exactly as before.

## User Stories

### Authoring

1. As a persona author, I want to list several models with a number of tries each, so that nodes start cheap and escalate only when needed.
2. As a persona author, I want to use model aliases or full provider/model IDs in a ladder, so that it follows the same naming rules as `model:`.
3. As a persona author, I want to give each rung its own Thinking level, so that a stronger rung can also think harder.
4. As a persona author, I want a rung without a count to mean one try, so that simple ladders stay short.
5. As a persona author, I want `model:` personas to behave exactly as before, so that nothing starts retrying without my asking.
6. As a persona author, I want setting both `model:` and `models:` to be an error, so that there is never doubt about which applies.
7. As a persona author, I want errors to name the persona file, field and offending entry, so that I can fix a malformed ladder quickly.
8. As a Factory author, I want inline personas in a draft to accept ladders too, so that I don't need separate persona files.
9. As a subagent user, I want `/sub --persona` to run a ladder persona on its first model and say so, so that personas stay usable outside runs.

### Planning

10. As a planner, I want the dry run to show each node's resolved ladder, so that I can see which models may run.
11. As a planner, I want the dry run to show the worst-case number of attempts, so that I know the most a run could spend.
12. As a planner, I want an unresolvable model name to fail planning, so that typos surface before launch.
13. As a planner, I want an unreachable model not to fail planning, so that a stopped local server doesn't prevent a run that could use the next rung.
14. As a planner, I want ladders that exceed the limits rejected rather than trimmed, so that a run never quietly does less than I wrote.
15. As an operator, I want my existing revision ceiling to cap ladders, so that a project can't get around it.
16. As a planner, I want to set a lower run-wide attempt cap, so that I can bound spending even if that cuts ladders short.
17. As a planner, I want an error when a loop's builder has a ladder and the loop also sets `max_revisions`, so that each loop has one limit.
18. As a planner, I want a changed ladder to count as a changed plan, so that reusing a request ID can't launch something different.

### Climbing the ladder

19. As an operator, I want a failed, crashed, timed-out or resultless attempt to be retried on the same rung while tries remain, so that a one-off mistake doesn't cost a stronger model.
20. As an operator, I want an attempt that never satisfies its output contract or required checks to use up a try, so that unverified work isn't accepted.
21. As an operator, I want a `partial` result to use up a try, so that a weak model can't end the ladder with half the job done.
22. As an operator, I want the last try's `partial` result to stand, so that usable work isn't thrown away.
23. As an operator, I want a rejection to use up a try only for the node being revised, so that other nodes in the loop don't escalate for someone else's mistake.
24. As an operator, I want successful re-runs of a middle node or reviewer to be free, so that long loops don't push them up their own ladders.
25. As an operator, I want cancellation and waiting for a person never to use up a try, so that my own actions don't trigger escalation.
26. As an operator, I want an unreachable model's rung skipped at once, so that an outage doesn't burn through pointless tries.
27. As an operator, I want a blocked Write scope violation to stop the ladder for attention, so that a stronger agent doesn't build on forbidden changes.
28. As an operator, I want the ladder to stop for attention if the previous agent can't be proven stopped, so that two agents never write as the same node.
29. As an operator, I want cancelling the run to stop any further rung from starting, so that cancellation is final.
30. As a downstream node, I want to wait until the ladder and any persona fallback finish, so that I neither block early nor start from an interim result.
31. As an operator using `fail_fast`, I want it to react only to a node's final failure, so that the first weak-model failure doesn't cancel the run.
32. As the owner of an unrelated writer, I want the node's write paths held through every change of agent, so that my work can't slip in between.

### What each agent sees

33. As a rejected agent, I want to continue in my own session, so that I keep my context and its cache.
34. As a fresh agent, I want the assignment, earlier attempts' reports and all review findings, so that I don't repeat known mistakes.
35. As a fresh agent, I want to be told that earlier changes are in the checkout and that I may rewrite them, so that I'm not tied to a poor approach.
36. As a reviewer, I want to keep my session when the builder changes model, so that I remember what I asked for.
37. As an operator, I want the reviewer not to be told which model did the work, so that its Verdict isn't biased.

### Persona fallback

38. As a planner, I want a different persona to take over once the builder's ladder is used up, so that a different prompt and tools get a chance.
39. As a planner, I want the fallback persona's own ladder honoured, so that its `models:` line isn't ignored.
40. As a planner, I want the fallback to fire whether the ladder ended in a rejection or a failure, so that a crash on the last try doesn't skip it.
41. As a planner, I want at most one persona fallback per loop, so that escalation always ends.
42. As a planner, I want the fallback's attempts reserved, so that other loops can't spend them first.
43. As a planner with a single-model builder, I want `decision.fallback` to fire when it does today, so that existing plans keep their meaning.
44. As an operator, I want `on_exhausted` applied after the last fallback try, so that the final outcome follows the plan.

### Interruption and recovery

45. As an operator, I want escalation to wait while the dispatcher or managing session is closed and continue when it returns, so that closing Pi doesn't lose the run.
46. As an operator, I want status to say when a node is waiting for its next agent to start, so that it doesn't look stuck.
47. As an operator, I want an interrupted launch of the next agent to surface as `needs_attention`, so that a second writer is never started by guesswork.
48. As an operator, I want recovery to resend an unclaimed handoff to the current agent without spending a try, so that delivery problems aren't blamed on the model.

### Factories

49. As a Factory operator, I want ladders and persona fallback in published definitions, so that unattended runs benefit too.
50. As a Factory operator, I want the resolved ladder frozen into the definition version, so that later alias edits don't change what it runs.
51. As a Factory operator, I want a used-up ladder to raise an exhaustion request, so that Restart doesn't begin again on the weakest model.
52. As a Factory operator, I want Restart still to apply when a ladder ended only because its models were unreachable, so that a passing outage repairs itself.
53. As a Factory operator, I want settlement to account for every agent a ladder started, so that a checkout is never released while one may still write.

### Visibility

54. As an operator, I want the graph to show a node's current model, try and rung, so that I can follow escalation live.
55. As an operator, I want the report to list each attempt's model, outcome and reason for moving on, so that I can see why the strong model was needed.
56. As an operator, I want skipped rungs shown as unavailable, so that an outage doesn't look like poor work.
57. As a Factory operator, I want metrics per model for nodes finished, nodes passed up the ladder and times unavailable, so that I can judge whether a cheap rung is worth it.

## Implementation Decisions

### Persona format

- Add a `models:` frontmatter field: comma-separated rungs, each a model spec with the existing optional `:thinking` suffix, then an optional whitespace-separated `xN`. The frontmatter parser stays flat; no YAML lists.
- Persona `thinking:` applies to rungs without their own suffix, using the precedence that `model:` follows today.
- A ladder has at most 5 rungs and at most 10 tries in total. An empty list, a zero or malformed count, or both `model:` and `models:` fails planning. A one-rung ladder is valid and means "retry on this model".
- The persona is the only place to declare a ladder. The dispatcher tool schemas don't change.
- Inline personas in Factory drafts accept the same field with the same validation.
- Subagents resolve a ladder to its first model.

### Ladder rules in one place

- Put the ladder's rules in one pure module: given a resolved ladder and the node's recorded attempt outcomes, it returns the next step (continue in session, fresh agent on this rung, next rung, persona fallback, finished, needs attention) and why. Workers, the launcher, status, recovery, reports and factory code all ask this module, following the single-derivation rule of ADR 0001.
- Outcomes are classified as: successful, unsuccessful, rejected, unreachable, stopped for attention, or not counted.
- A completion refused for a failed output contract or required check doesn't end the attempt; the agent can still correct it in the same turn, as today. It uses up a try only if the attempt then ends without an accepted result.
- Unreachable means the agent could not start on that model, or its turn ended without a result on a connection, authentication or quota error that outlasted Pi's own retries. Any other provider error, including context overflow, counts as an unsuccessful attempt. When the evidence is unclear, count it as unsuccessful.
- An unreachable rung is skipped for the rest of that agent's ladder, even if it had already made some tries.

### Attempts and loops

- Nodes with a ladder need numbered attempts even in plans without a decision node, which today have only one attempt per node.
- A reviewer's attempt must name the builder attempt it judges. Today the two are assumed to share a number, which stops being true once a builder can fail and try again before any review.
- In a loop whose builder has a ladder, the ladder's total tries replace `max_revisions`. The built-in or `bootstrap.json` revision default doesn't apply there, but the revision ceiling does, counting N tries as N − 1 revisions. The same ceiling applies to ladders outside loops.
- A reviewer or middle node with its own ladder climbs it only for its own failures. Without a ladder, its failure settles the loop as it does today.

### Run-wide budget

- `max_total_attempts` becomes valid in any plan containing a ladder.
- The default covers the worst case. Outside loops, a node needs its ladder's total tries. In a loop, let R be the builder's tries plus the fallback's tries; the builder and fallback together need R, and every other member needs R plus its own ladder's tries minus one. A single `model:` counts as one try for a node's own failures, and as `max_revisions` + 1 tries for a loop's builder. For plans without ladders this gives today's numbers.
- An explicit lower cap is allowed if it covers every node's first attempt. In a loop with a persona fallback it must also cover the builder's full tries plus the reserved fallback attempts, as today.
- Reserved fallback capacity grows from one builder/reviewer pair to one pair per fallback try, and is released once the fallback can no longer be reached.
- A ladder cut short by the cap ends the same way as one that is used up, with the cap named as the reason.

### Starting the next agent

- Generalise today's fallback launch into one agent-succession mechanism used for a same-rung replacement, the next rung and the persona fallback. It keeps the current steps: commit a durable record, prove the previous agent stopped, launch, confirm identity and model, then deliver the offer. The new agent must claim the offer before it works.
- Succession must also start from a node's own failure, with no reviewer to write the offer. The committed succession record is that offer's source, and the claim rules of ADR 0003 stay the same.
- In Direct runs the dispatcher drives succession from its existing status path. Factory-managed runs skip that path today, so the managing session drives succession from its existing management cycle, under its authority checks.
- Every agent has its own instance identity under the same node, so the graph still shows one node.
- The node's write paths and checkout observation stay held across succession.
- All rungs' agent specifications are resolved and bound at launch, as the fallback's is today.

### Persona fallback

- `decision.fallback` keeps its shape. It fires when the builder's ladder is used up by rejections, failures or unreachable models.
- With a single-model builder it fires exactly as today: on a valid rejection at the revision limit.
- It is now allowed in factories. It still needs a structured review and a two-agent loop, with at most one per run. These limits don't apply to ladders.

### Factories

- Published definitions freeze the resolved ladder of every node and fallback persona.
- A used-up ladder raises an exhaustion request with the existing choices. These requests currently come from a reviewer's finalization, so they must also be able to come from a node without a reviewer.
- A run stopped by a used-up ladder is not eligible for Restart, unless every rung was skipped as unreachable or the last remaining rung was.
- No factories exist yet, so definition and storage formats may change without migrating old data.
- Bundled Factory templates keep single models.

### Display

- The run graph shows the current model with its try and rung, for example `nemochonk 2/3 · rung 1/2`, and drops this detail before node names in narrow layouts.
- Reports list attempts in order with model, outcome and reason for moving on, plus skipped rungs.
- Factory metrics add per-model counts of nodes finished, nodes passed up and times unavailable, following the existing rules for unavailable evidence.
- Reviewer prompts and handoffs omit the builder's model.

### Compatibility

- Plans without ladders keep their fingerprints, record versions and behaviour. New record versions are used only by runs that contain a ladder, and older readers must refuse them.

## Testing Decisions

- Good tests here drive a run from the outside and check what an operator could observe: which agents launched, on which models, what each was told, and the final outcome. They don't assert on internal helper calls.
- **Primary seam: the Bootstrap service with real workers and a fake Host.** The existing service fixture plans and launches a run, loads real worker extensions from the written configs, and lets a test complete attempts and advance status. The current escalation fallback, recovery and capacity tests are the prior art. Most stories are tested here, including failure without a reviewer, rejection, mixed failure and rejection, unreachable models, cancellation between agents, and interruption at each succession step.
- **Second seam: factory operations over a real on-disk store**, for what only factories do: frozen ladders, succession driven by the managing session, exhaustion requests, Restart eligibility, settlement and metrics. The existing structured-review and Restart factory tests are the prior art.
- The ladder rules module also gets a small table of direct tests, because its outcome combinations are too many to cover through full runs.
- Persona parsing, subagent behaviour, graph rendering and the viewer extend their existing suites.
- Existing fallback tests for single-model builders must keep passing unchanged, apart from the test that asserts factories reject `decision.fallback`, which is replaced.
- One opt-in live check runs a two-rung ladder with a real model behind a stopped local endpoint, to confirm how Pi reports an unreachable model.
- Documentation tests and the dispatcher schema budget test must still pass.

## Out of Scope

- Setting or overriding a ladder per node.
- Ladders for Delegate, Command or CI/CD nodes, or ladders that mix node kinds.
- Resetting the checkout between attempts.
- Moving back down a ladder, or choosing the starting rung automatically from past results.
- Chained persona fallbacks, more than one per run, or fallback in loops of more than two agents.
- Escalating on a Non-convergence suspicion, which stays report-only.
- Token or money budgets per rung.
- Retries or escalation for subagents.
- Migrating existing factories.

## Further Notes

- **Confirm early:** how Pi reports an unreachable model to an extension once its own retries run out. The skip rule depends on it, so the first ticket that touches it should capture real evidence before relying on an error shape. Today a worker that ends this way records only that it settled without a result.
- **Biggest risk:** the assumption that a builder and its reviewer share attempt numbers appears in admission, recovery, reports and delegate history. Replacing it is worth its own ticket before failures inside loops are supported.
- **Suggested order:** ladders for a node's own failures in Direct runs; rejections in review loops; persona fallback after a ladder; factories; metrics.
- ADR 0020 and the glossary already describe this behaviour. The README, Host contract, Factory guides, graph spec and orchestration guide must be updated as each part ships, and ADR 0020's status line removed at the end.
