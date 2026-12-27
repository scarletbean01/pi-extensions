# Climb a persona's model ladder before falling back to another persona

Status: accepted, not yet implemented. Until it is, the code still runs the single planned fallback pass described under Considered options.

Cheap models finish much of the work but often fail or report success on bad work, and until now only a rejected structured review loop could bring in a stronger agent, once, in Direct runs. A **Persona** may now name a **Model ladder** (`models: nemochonk x3, opus:high x2`). Its **Node** spends unsuccessful **Attempts** on each **Rung** in turn, and only when the ladder is used up does a review loop's planned **Persona fallback** (`decision.fallback`) hand the builder Node to a different persona, at most once per loop. All of this stays in the same **Run**, Node and checkout: a live model swap inside one Agent would blur which Agent did the work, and a new Factory input would lose the assignment's continuity, review history and checkout reservation.

The dispatcher (Direct runs) or the managing Pi session (factory runs) starts each new Agent, after proving the previous one stopped. This is a deliberate exception to [ADR 0001](0001-agents-drive-graph-execution.md): a dead Agent cannot start its own successor.

## Considered options

- **One fallback pass at the revision limit, with no ladder.** We did this (ADR 0014, replaced by this one) and outgrew it: it needed a second persona just to change model, ignored a node's own failures, and was refused by factories.
- **Remove `decision.fallback` once ladders exist.** Rejected: a ladder changes only the model, while a fallback persona brings a different prompt and tools.
- **Declare the ladder on each node.** Rejected for now: it adds a second place to set a model and spends the dispatcher's tool-schema budget. The cost is that every node using a persona shares its ladder.
- **Launch an Agent for every rung up front.** Rejected: it needs no later launch, but holds terminals and idle Agents for rungs that are usually never reached.
- **Reset the checkout between rungs.** Rejected for the reason in [ADR 0019](0019-factory-restarts-a-failed-input-as-a-new-run.md): it can destroy work the Run did not create.

## Consequences

- Escalation waits while the dispatcher or managing session is closed, and continues when it returns.
- A failure, a `partial` result, or a rejection of the Node being revised uses up an Attempt on the rung. Successful re-runs, cancellation and human waits do not. An unreachable model skips the rest of its rung and is reported as unavailable, not as unsuccessful.
- A blocked **Write scope** violation, or a previous Agent that cannot be proven stopped, ends the ladder as `needs_attention`: the next Agent would otherwise build on forbidden changes or become a second writer.
- A rejected Agent continues in its parked session. After a failure or on a new rung a fresh Agent starts, given earlier reports and findings but not the transcript.
- The Node counts as in progress until its ladder and any persona fallback finish, so dependents and `fail_fast` wait.
- For a loop whose builder has a ladder, the ladder replaces `max_revisions`; setting both is a planning error. The default `max_total_attempts` covers the worst case, a lower explicit cap may cut ladders short, and the fallback persona's Attempts (its own ladder counts) stay reserved.
- In a factory, a used-up ladder raises an exhaustion request instead of a **Restart**, which would begin again on the weakest model. If it ended because models were unreachable, Restart still applies.
- Reviewers are not told which model did the work, so that it cannot bias the **Verdict**.
