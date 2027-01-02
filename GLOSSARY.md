# Pi extensions

Extensions for the Pi coding agent. Bootstrap launches a graph of Pi agents from persona files so a team can split work.

## Language

**Persona**:
A markdown file with frontmatter that defines who an agent is: its description, model, tools, extensions and allowed skills, plus the system prompt in its body.
_Avoid_: Agent file, agent definition, agent (for the file)

**Common extension**:
An extension listed in `bootstrap.json` that every **Persona** gets when it runs as a Bootstrap agent, in addition to the extensions the persona declares itself. Personas cannot opt out.
_Avoid_: Global extension (a project can list common extensions too), inherited extension (inheritance is Pi's own discovery, which isolated launch turns off)

**Agent**:
A running Pi instance launched from a persona. One persona can back several agents.
_Avoid_: Worker (for the instance as a whole)

**Subagent**:
A short-lived child Pi session the parent launches to do one side task and report back. It is not a node of a run. It may optionally be launched with a persona, which supplies its prompt, model, thinking level, tools and skills; without one it uses the parent's model and the lean defaults. By default the parent hears back once per turn, with a bounded final message; a notify-only subagent shows its result to the user without waking the parent model.
_Avoid_: Agent (a subagent is not a node of a run, even when it uses a persona), node

**Skill**:
A directory with a `SKILL.md` that Pi advertises to the model by name and description and loads only when the task calls for it.
_Avoid_: Plugin, command

**Allowed skills**:
The **Skill** entries Pi advertises in a **Persona**'s **Agent** prompts. Omitting `skills:` advertises none unless skill inheritance is explicitly enabled; an explicit empty list also advertises none. This saves prompt context; it does not restrict access to skill files.
_Avoid_: Skill filter, skill whitelist

**Thinking level**:
How much reasoning effort an agent's model is asked to spend: off, minimal, low, medium, high, xhigh or max.
_Avoid_: Reasoning level, effort

**Model alias**:
A short name a user defines that stands for a full provider/model ID, and optionally a thinking level, in a persona's `model:` field.
_Avoid_: Model shortcut, model nickname

### Runs and graphs

**Software factory**:
A long-lived entity that accepts inputs and starts a separate run for each input. It remains the same factory when its definition changes.
_Avoid_: Factory definition version, run, graph execution

**Factory definition version**:
An immutable published definition of what a software factory will launch for an input.
_Avoid_: Factory ID, run plan

**Factory input**:
A work brief submitted to one software factory for a separate run.
_Avoid_: Run, node assignment

**Input admission**:
Durable acceptance of a factory input, independent of whether its run has started.
_Avoid_: Run launch, node admission

**Submission reference**:
An identifier for one intended submission to a factory, reused when checking or retrying that submission.
_Avoid_: Input ID, run ID

**Queue number**:
The permanent number a factory input gets within its factory when it is admitted. It does not change as other inputs leave the queue.
_Avoid_: Queue position, waiting position, acceptance ordinal

**Factory intake**:
A human-confirmed command that turns an external issue, pull request, or failed CI run into a **Factory input** with a content-addressed **Submission reference**.
_Avoid_: Import, sync, webhook ingestion

**Factory export**:
A human-confirmed command that sends a finally settled or cleared **Factory input**'s evidence to the code host, attached to the pull request its run recorded.
_Avoid_: Publish, deploy, push

**Launch attempt**:
One try to start a run for a factory input. It can end before any node is allowed to execute. See **Restart** for automatic relaunches (and manual `/factory retry` when restarts are off, exhausted, skipped, or replacing an unreadable pending restart).
_Avoid_: Node attempt, run retry

**Restart**:
A new **Run** that the factory launches on its own after a **Launch attempt** failed before release, or after a settled run ended failed or blocked. It runs the whole plan again, knowing what the previous run reported, and works on the checkout as that run left it. Calling off a pending **Restart** with `/factory discard` keeps the earlier runs' records intact (leaving a settled input's `settled` disposition intact, or for a pending `launch_not_released` restart releasing its `failed_before_release` holds and retiring `coord.managed_runs` for every verified `proven_not_released` attempt, returning the input to `settled` when an earlier settled run exists or marking it `discarded` otherwise) so nothing relaunches it and the queue moves on. Replacing an unreadable pending `launch_not_released` restart via confirmed manual `/factory retry` marks that row `discarded` and still counts toward `max_restarts`.
_Avoid_: Retry (the manual relaunch of an attempt that never released), resume (no earlier node results are reused), revision (inside one run)

**Capacity hold**:
A reservation of both a factory's run slot and its checkout for a launch attempt or its run.
_Avoid_: Manager ownership, node ownership, tab ownership

**Operator clearance**:
A person's recorded decision to release an uncertain capacity hold after establishing that conflicting work cannot resume, without resolving what already happened.
_Avoid_: Successful settlement, cancellation, rollback

**Intervention request**:
An enabled agent's request for human direction during its node attempt. The requesting attempt waits for a response or for the request to be terminated.
_Avoid_: Approval gate, pause (for the request)

**Routing choice**:
A plan-defined option a person can select in an intervention request to bind the requesting decision node’s verdict for that attempt.
_Avoid_: Free-text guidance, verdict

**Run**:
One launch of a plan of nodes, from release to cleanup, identified by its task ID.
_Avoid_: Job, session (for the whole launch)

**Run outcome**:
What a **Run** ended as, judged from its **Nodes**: succeeded, partial, skipped, cancelled, blocked or failed, and succeeded only when every node succeeded. A run that has not ended is incomplete or needs a person. It is separate from **Settlement**, which says only that nothing from the run can still act.
_Avoid_: Result, status, settled or done (to mean succeeded)

**Direct run**:
A run launched by the `bootstrap` tool itself, with no factory managing it. It has the same node behaviour as a factory run; a factory adds only supervision and durable records around it.
_Avoid_: Standalone run, unmanaged run

**Staged plan**:
A validated dry-run plan held briefly under a `plan_id` so the follow-up launch can start it without resending the full request, while still re-checking live prerequisites before release.
_Avoid_: Cached run, draft manifest

**Run graph**:
A view of one run’s nodes and edges, including their observed execution state. For a factory run, its topology comes from the factory definition version bound to that run’s input, not the current version.
_Avoid_: Factory definition graph (for a specific run)

**Node**:
One assignment in a **Run**, declared in the initial plan or instantiated by a **Parent node**, with its own ID, executed by a **Node runner** (such as a Pi **Agent**, a **Command node**, a **Delegate node**, or a **CI/CD node**).
_Avoid_: Task (for the assignment), step, member

**Node runner**:
The execution backend bound to a **Node**'s kind, declaring its capabilities and running each **Attempt** within Bootstrap's shared lifecycle invariants.
_Avoid_: Executor, plugin, driver

**Command node**:
A deterministic **Node** (`kind: "command"`) executed directly as a spawn `argv` command without a Pi session or language model, recording real exit, signal, and process-group `command_evidence`.
_Avoid_: Shell step, script hook

**Delegate node**:
A **Node** (`kind: "delegate"`) backed by an external local CLI coding harness run through a **Node runner** rather than a Pi **Agent**.
_Avoid_: Wrapper node, delegate-wrapper, external agent

**Harness adapter**:
The per-CLI module a **Delegate node**'s **Node runner** loads to build an external harness's invocation, parse its output stream, and classify its result. It declares static capabilities and never spawns or kills processes itself.
_Avoid_: Delegate-wrapper, driver, plugin

**Auth mode**:
Which account a **Delegate node**'s harness bills and signs in with: the operator's subscription login, or an API key or cloud provider. New Claude delegates use the subscription unless told otherwise; versions published earlier keep the API key they ran on.
_Avoid_: Billing mode, credential type, login method

**CI/CD node**:
A **Node** (`kind: "cicd"`) that runs an external CI/CD operation through a provider-agnostic **Node runner**.
_Avoid_: GitHub node, action step, pipeline hook

**Provider adapter**:
The per-provider module a **CI/CD node**'s **Node runner** loads to build requests, parse responses, and classify results for one CI/CD provider. It declares static capabilities and never owns polling, signals, or **Settlement**.
_Avoid_: CI plugin, GitHub client, driver

**Pinned SHA**:
The exact commit a **CI/CD node** evaluates or publishes, recorded in its **Execution handle** and never resolved as "latest".
_Avoid_: Head, current commit, latest SHA

**Root node**:
A top-level **Node** declared in a **Run**'s initial plan at depth `0`, with no **Parent node**.
_Avoid_: Master node, orchestrator

**Parent node**:
An active **Node** authorized by a **Delegation envelope** to decompose its assignment by instantiating **Child nodes** inside the same **Run** and synthesizing their reported results.
_Avoid_: Manager node, supervisor, composite container

**Child node**:
A **Node** instantiated at runtime by a **Parent node** within its **Delegation envelope**, executing as a first-class **Node** of the same **Run** and reporting back to its parent. Distinct from a **Subagent**, which is a short-lived non-node Pi session.
_Avoid_: Subagent (for a node of a run), worker child, sub-run

**Delegation envelope**:
The immutable plan-time bounds on a **Parent node**—its frozen child profile catalog, depth, fan-out, node, concurrency, and attempt ceilings, and delegatable **Write scope**—frozen in the run manifest and **Factory definition version**.
_Avoid_: Spawn policy, dynamic config

**Child expansion**:
One durable, idempotent instantiation of a bounded batch of **Child nodes** (and optional intra-batch **Edges**) committed by a **Parent node** during an **Attempt**.
_Avoid_: Dynamic mutation, sub-launch

**Subtree**:
A **Parent node** together with all **Child nodes** instantiated beneath it recursively within the same **Run**.
_Avoid_: Subgraph run, nested run

**Child wait**:
The state of an active **Parent node** whose **Attempt** is blocked awaiting the terminal outcomes of a committed **Child expansion**. Distinct from **Parked** (between attempts) and **Human wait** (awaiting a **Direction request**); its duration counts toward the parent's subtree deadline except while an active descendant is in **Human wait**.
_Avoid_: Parked (for an active parent awaiting children), child pause, suspended parent

**Attempt**:
One execution of a **Node**. An ordinary revision uses the same **Agent**; another attempt after a failure, **Model escalation** and **Persona fallback** each use a fresh one for the same Node. A Factory **Launch attempt** is distinct and can end before any Node is admitted.
_Avoid_: Retry, try, run (for a single execution)

**Attempt output**:
What an attempt recorded as its report when it finished: its status, summary and detail, plus any verification, warnings and next steps it listed. People see it in scrubbed, bounded form. It is not a transcript or a log, and it does not exist until the attempt has finished.
_Avoid_: Log, transcript, agent message, agent output

**Attempt status**:
The outcome an **Agent** reports in its **Attempt output**: `success` when all required assignment criteria are met, `partial` when usable work was delivered with non-mandatory criteria unmet, and `failure` when no usable result was produced or a mandatory criterion failed.
_Avoid_: Execution state (which also covers non-executed states such as blocked, skipped or cancelled), verdict

**Failure trace**:
The bounded, scrubbed final message and provider error captured from an **Agent** when its **Attempt** terminates without producing an **Attempt output**.
_Avoid_: Attempt output, transcript, log

**Edge**:
A dependency from a source node to a destination node: the destination needs the source's result.
_Avoid_: Link, arrow

**Join**:
A node with more than one inbound edge, which starts only once all of them are satisfied.
_Avoid_: Merge (for the node kind), barrier

**Decision node**:
A **Node** whose **Node runner** supports verdicts—such as an **Agent**, **Command node**, **Delegate node**, or **CI/CD node**—routing the **Run** forward on approval or back to an earlier **Node** on rejection.
_Avoid_: Gate, router

**Verdict**:
The approval or rejection outcome recorded on a successful decision node attempt; for a command decision node, exit code `0` records approval and an expected non-zero exit records rejection, while spawn, signal, or timeout errors fail the attempt without a verdict. It is distinct from the human’s routing choice and from whether the route could be carried out.
_Avoid_: Response, result status

**Blocker finding**:
A review finding that identifies an unresolved reason the work cannot proceed under the existing assignment.
_Avoid_: Nit, advisory finding, verdict

**Advisory finding**:
A review finding worth recording that does not prevent the work from proceeding under the existing assignment.
_Avoid_: Blocker finding, revision request, approval verdict

**Check evidence**:
Whether a **Node**'s required check holds for the checkout as it is now: passing, failed, stale, unverified or missing. It is distinct from the saved record of a check run.
_Avoid_: Evidence (alone), verification result

**Non-convergence suspicion**:
A report-only notice that a structured review loop may not be making progress, shown with the evidence behind it: two consecutive rejections whose Blockers recur in the same file, a repository state across the checks compared that is identical to the previous attempt's or returns to an earlier attempt's, and no check improving. Verification evidence must come from the builder's attempts; checks recorded only by the reviewer do not count. It is not a **Verdict**, route, stop, charge or **Run** outcome, and insufficient evidence never produces one.
_Avoid_: Stalled (the liveness diagnosis of an **Agent** with no recent activity), stall verdict, non-convergence failure

**Non-convergence diagnostic**:
The report-only rule that produces a **Non-convergence suspicion** from saved review findings and persisted verification records. It reads evidence already on disk and changes no **Verdict**, admission, **Handoff**, write ownership, timing or attempt spend.
_Avoid_: Stall detector, loop watchdog

**Feedback edge**:
The edge a rejecting decision node follows back to the earlier node it asks to revise.
_Avoid_: Back edge, retry edge

**Loop badge**:
The compact `↺ n/m` marker the run graph shows on a loop-body node, giving its attempt number and attempt limit. Only the decision node also shows its latest verdict.
_Avoid_: Loop annotation, retry counter

**Loop body**:
The nodes from a feedback edge's target forward to its decision node, inclusive; they are re-run together on each revision.
_Avoid_: Cycle, loop (for the set of nodes)

**Model ladder**:
The ordered list of models a **Persona** names for its **Agent** nodes, cheapest first by convention, each with the number of unsuccessful **Attempts** it allows. A persona naming a single model has no ladder. Until its ladder and any **Persona fallback** are finished, a node counts as still in progress.
_Avoid_: Fallback list, model chain, retry policy

**Rung**:
One entry of a **Model ladder**: a model, optionally its **Thinking level**, and how many unsuccessful **Attempts** it allows. An attempt is unsuccessful when it fails, ends `partial`, or is rejected while its node is the one being revised; successful re-runs, cancellation and waiting for a person never count. A rung whose model cannot be reached is skipped, which is not an unsuccessful attempt.
_Avoid_: Tier, level, step

**Model escalation**:
Moving a **Node** to the next **Rung** of its **Model ladder** once the current one is used up. The **Persona** and assignment stay the same; the checkout keeps the earlier attempts' changes.
_Avoid_: Model swap, persona fallback, ordinary revision

**Persona fallback**:
A planned continuation of a **Run** in which a different **Persona** takes over a review loop's builder **Node**, with its saved review history, once the original persona has used up its **Model ladder**, or its revision limit if it has none. It happens at most once per loop.
_Avoid_: Model escalation, ordinary revision, Factory input retry

**Parked**:
The state of a loop-body agent that has submitted an attempt and waits, alive and idle, for a revision or finalization.
_Avoid_: Sleeping, suspended, leased

**Finalization**:
The point after which a parked node can no longer be revised and its latest attempt's outcome becomes final.
_Avoid_: Release, close

**Cancellation intent**:
The durable record that an operator asked a run to stop. It is not settlement: a cancelled run may still have in-flight work.
_Avoid_: Cancelled (for a run whose workers have not acknowledged)

**Stopped factory**:
A durable management state that rejects new admissions and launch starts after acknowledgement while preserving queued inputs, running work, capacity holds and existing run controls. Management may remain active; only explicit resume clears the stop.
_Avoid_: Cancelled (for factory stop), paused run

**Deleted factory**:
A software factory a person has permanently retired. It leaves the default listing and refuses every action that would change it or its work, while its definition versions, receipts and run evidence stay inspectable. Its name stays reserved. It is only possible when the factory has no active work, no uncertainty, no pending requests, no pending constraint proposals, no pending **Restart** and no queued inputs left to launch, and it is not reversible.
_Avoid_: Purged factory, stopped factory, archived factory

**Discarded input**:
An accepted input whose receipt is retained permanently but which is removed from launch eligibility after direct human confirmation and commit-time revalidation. This includes an unstarted queued input and a direct discard of a failed launch whose latest attempt is proven never to have released with no pending **Restart** (which releases both holds, retires `coord.managed_runs` for every verified `proven_not_released` attempt, and sets the input to `discarded` even when an earlier run settled, ending outcome recording for that settled run). Calling off a pending **Restart** with `/factory discard` uses the same confirmation and revalidation while keeping earlier runs' records intact; in that case the input itself becomes `discarded` only when a pending `launch_not_released` restart had no earlier settled run (otherwise it stays or returns to `settled`).
_Avoid_: Deleted input, cancelled run

**Execution handle**:
The durable record a **Node runner** publishes before starting work so cancellation and **Settlement** can verify whether local processes or external jobs can still act, independent of the **Host**.
_Avoid_: Pidfile, pgid record, job handle

**Settlement**:
Reliable evidence that no original **Attempt**, revision, in-flight local process, or external job of a **Run** can still act, tracked across local execution and external/remote axes. **Settlement** (or proof that a launch never released) is what frees a factory's **Capacity holds**. When **Restart** is enabled, settling a failed or blocked run (or proving a launch never released) ends that **Run** or **Launch attempt**, not necessarily the **Factory input**.
_Avoid_: Done, finished, closed

**Operator clearance**:
A human's recorded decision to release the capacity holds of a run whose release is uncertain, after establishing that its original work cannot resume. It retires the input from launch eligibility and is shown apart from settlement: it does not settle the run, change its outcome, undo effects or launch anything, and repeating the work needs a new submission. It is never possible while evidence shows conflicting work may still resume.
_Avoid_: Force release, unlock, reset

**Outcome record**:
A person's recorded statement, after an input has reached final settlement (with no pending or running **Restart**) or been cleared, of what its change became: merged, reverted, abandoned, or an escaped defect. It applies to the input's final result, is the quality half of factory telemetry, and never changes settlement or the run's outcome. Settlement proves the run is no longer active; it does not say the change was good.
_Avoid_: Result, verdict, status

**Metric tier**:
The evidence source a factory metric uses: `store_only` is computed from durable factory-store records; `run_evidence` requires retained run manifests, indexes, result files, Steering notes, or Direction requests. It is not a quality grade.
_Avoid_: Confidence rating, metric status

**Outcome coverage**:
The count paired with each quality rate: “N settled, M with outcome,” where N counts unique finally settled or cleared input IDs (excluding inputs with a pending or running **Restart**, and counting restarted inputs once) and M counts those unique inputs with a current Outcome record. Missing records are uncovered outcomes, not successes. If outcome evidence cannot be read, coverage is `{ available: false, settled_count: N, with_outcome_count: null, label: "N settled, outcome evidence unavailable" }`.
_Avoid_: Outcome rate, settlement rate

**Usage unavailable**:
A count of agent completions whose token usage cannot be reported: `pre_ledger_version` for pre-ledger completions, or `usage_not_recorded` for a v10 completion without a `usage` block. It is not zero-token usage. `usage_unavailable` is counted per node completion; command nodes are separately skipped as `none_by_design`.
_Avoid_: Zero usage, estimated usage

**Runs without evidence**:
A per-run count of released factory attempts whose run index cannot be read for the usage ledger, broken down by `MetricUnavailableReason`. It is separate from per-completion `usage_unavailable` and excludes attempts that were never released or were superseded before release.
_Avoid_: Missing completions, zero-token runs

**MetricUnavailableReason**:
The closed 17-value reason vocabulary used to account for unavailable factory metric samples: `missing_timestamp`, `invalid_timestamp`, `negative_duration`, `not_released`, `not_settled`, `discarded`, `superseded`, `evidence_unavailable`, `uncertain`, `session_dir_removed`, `missing_manifest`, `corrupt_manifest`, `missing_upstream_index`, `corrupt_upstream_index`, `missing_result_file`, `corrupt_result_file`, and `corrupt_steering_evidence`. Each unavailable sample is counted by reason rather than treated as zero or omitted; the operator guide defines each reason.
_Avoid_: Missing data, zero

**Evidence unavailable**:
The visible state for a metric with no usable contributor or unavailable supporting evidence: `available: false`, `status: "evidence_unavailable"`, and `value: null`. It means no numeric conclusion is supported, not that the value is zero.
_Avoid_: Zero, clean result

**Host**:
The terminal multiplexer that launches a run's nodes and holds their terminals. Whether a node is alive is decided from durable records, never from what the Host reports.
_Avoid_: Runtime, multiplexer, terminal backend

**Host backend**:
One implementation of the Host, `herdr` or `hc`. It is chosen when a run is launched and recorded in the run's manifest, and the run keeps it for life.
_Avoid_: Driver, adapter, runtime

**Resource closure**:
Whether a run's node terminals are closed. Independent of settlement and of the run's outcome.

**Attention item**:
One thing that needs the operator's eyes or a decision: a blocked queue head, a pending **Direction request**, a **Constraint proposal** awaiting review, a pending **Restart**, a used-up **Restart** limit, a failed or partial **Attempt**, or evidence that cannot be confirmed. Each is shown with who must act.
_Avoid_: Alert, notification, issue

**Outstanding attention**:
The **Attention items** still open after a run settles, as left behind by a failed or unresolved run.

**Handoff**:
The transfer of one attempt's saved result to the next node's attempt. Delivering it is not accepting it: the destination accepts it by claiming it before doing any work, and whoever claims first owns it.
_Avoid_: Message, notification, delivery (for the whole transfer)

**Redelivery**:
Resending one handoff that nothing has claimed to its live destination, never replaying accepted work.
_Avoid_: Retry (for handoffs; retry is for launches)

**Wake-up**:
A message that tells a handoff's destination to look at its durable handoff offer. It carries no authority: the destination acts only if the offer on record matches, and accepting the handoff is a separate step.
_Avoid_: Notification, ping, trigger

**Direction request**:
An intervention-enabled, admitted attempt's durable ask for a human decision. It holds a question, reason, evidence, presented plan choices and an optional recommendation. At most one per attempt is pending; silence is indefinite waiting, never consent or decline.
_Avoid_: Prompt, approval request

**Human wait**:
The time an admitted attempt is blocked on its pending direction request. It is excluded from that attempt's task deadline and counts as useful upstream progress only along dependent paths; it does not hide requester loss or relax deadlines on unrelated branches.
_Avoid_: Timeout exemption (unbounded blanket exemption)

**Plan choice**:
An option a node's definition lets its agent offer a person. A person selects one of the presented choices or explicitly declines; free text alone is not a response.
_Avoid_: Route (ordinary choices do not map to a verdict)

**Routing choice**:
A plan choice on an intervention-enabled decision node that maps to an existing verdict. Once selected, it binds only that attempt. A valid successful result records the verdict; a destination's own admission claim proves it accepted that result.
_Avoid_: Approval as a synonym for a successful result or admitted successor

**Response recorded / consumed**:
Two separate observations. Recorded: the manager's single saved answer. Consumed: the waiting attempt durably claimed it before continuing. A recorded response can stay unconsumed forever if cancellation or failure wins; it never revives a dead attempt.
_Avoid_: Delivered, acknowledged

**Steering note**:
A human-authored runtime instruction attached to one **Agent** **Node** (or a **Delegate node** between attempts when its **Harness adapter** declares `steering_notes`) in an active **Run** that guides execution within that node's existing assignment, write scope, and **Risk lane** rules without modifying any **Factory definition version**. It is recorded pending, may be cancelled before claim, is consumed once by an active or next **Attempt**, and never revives a finished attempt.
_Avoid_: Comment, directive, prompt patch

**Broadcast**:
One human instruction sent as a separate **Steering note** to each **Node** of one **Run** that can receive it at the moment of sending: either all of them or those of one **Persona**. Nodes that appear later do not get it.
_Avoid_: Group note (there is no shared note), standing instruction, constraint

**Risk lane**:
A deterministic classification (`contained`, `wide`, or `closed`) of a decision attempt's approval requirement derived strictly from project `.pi/bootstrap.json` `"lanes"` globs and repository snapshots of the loop body's changed paths (`<reviewer>.1.lane-before.json` against `<reviewer>.<n>.lane-after.json`). Most restrictive lane wins (`contained` < `wide` < `closed`), unmatched paths and unknown change scopes fail closed to at least `wide`, models never assign a lane, and `closed` requires a recorded human approval choice for that attempt (or settles `blocked` when the decision node cannot request human approval).
_Avoid_: Trust level, self-declared risk

**Learned constraint**:
A validated project rule in `<project>/.pi/constraints.json` (`id`, `text`, `provenance`, `status: "active" | "retired"`, optional `retirement` provenance). Launch reads the file once, injects active entries into the existing `Constraints:` section of the bounded shared brief for the whole run without modifying or rebinding any published factory definition version, and records the canonical file digest and used IDs in the version 9 (`CONSTRAINTS_VERSION`) run manifest.
_Avoid_: Dynamic prompt patch, per-node rule

**Constraint proposal**:
A persisted candidate rule (`add` or `retire`) recorded in `factory_constraint_proposals` (schema version 12) after a finished factory run that required at least one revision or human intervention (a **Direction request** or consumed **Steering note**), carrying provenance (`run_id`, `attempt_id`, `evidence_ref`), optional `conflicting_ids`, deterministic normalization digest, and outcome (`pending`, `confirmed`, `rejected`, or `dropped_duplicate`). Only human confirmation (`/factory review-proposal`, `/factory retire-constraint`, or `/factory resolve-conflict`) can write, retire, or abandon entries in `.pi/constraints.json`.
_Avoid_: Auto-applied rule, silent rule change

**Factory knowledge**:
Human-curated, git-tracked repository facts (subsystem maps, invariants, migration playbooks) a run pins once at launch and any node retrieves on demand by topic. It is shared by every node, never written by the factory, and distinct from **Learned constraints** (always-on rules) and **Persona** skills (how a persona works).
_Avoid_: Memory dump, repo map in the prompt

**Held-out check**:
A human-declared, named verification command a reviewer may run during constraint proposal review to see mechanical evidence beside the candidate rule. Its result is advisory and never decides or blocks confirmation.
_Avoid_: Test gate, auto-validation

**Write scope**:
The repository paths a **Node** is authorized to modify during an **Attempt**, checked mechanically against observed working-tree changes and distinct from **Write-path ownership**.
_Avoid_: File lock, sandbox, ownership (for mechanical path enforcement)

**Write-path ownership**:
The advisory reservation that keeps **Nodes** with overlapping declared write paths from working at the same time. It orders participating writers; it neither enforces **Write scope** nor proves who made a change.
_Avoid_: Write scope, sandbox, checkout lock

**Checkout observation**:
The working-tree observation used to assess **Write scope** for an **Attempt** or a **Risk lane** for a **Loop body**. Shared observation can overlap, leaving the changes unattributed; exclusive observation keeps other participating work out of the observation window.
_Avoid_: Write-path ownership, filesystem sandbox

**Factory blueprint**:
A reusable starter plan and **Persona** set used to pre-populate a draft before publishing an immutable **Factory definition version** for a **Software factory**. It is either bundled with the extension or supplied by the user in a project or global `factory/templates` folder, and is chosen by name; a more local source shadows a less local one of the same name.
_Avoid_: Droid, preset, workflow template, user template (a user-supplied blueprint is still a blueprint)

**Factory file**:
A human-authored file that declares what one **Software factory** should be. Applying it publishes a new **Factory definition version** only when the factory differs from the file. It is the desired definition, not a record of what was published, and it holds no **Factory inputs**.
_Avoid_: Manifest (a **Run**'s record), **Factory blueprint** (only a starting point for a draft)

**Definition validity**:
Whether a **Factory file** describes a graph that Bootstrap can publish. It does not depend on whether this machine could run that graph now.
_Avoid_: Check (that means running a project's tests, as in **Check evidence**), readiness

**Machine readiness**:
Whether a given machine and environment can run a valid factory definition now: its commands and their versions, trust in the checkout, and a **Host**. The same definition can be ready under one environment and not under another, such as a shell and the **Factory daemon**.
_Avoid_: Validity, preflight (for the result)

**Factory daemon**:
A long-running process that manages **Software factories** with no interactive Pi session open, and carries out the factory commands a person or script sends it.
_Avoid_: Server, service, background manager
