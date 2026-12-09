# 02: Carry structured review into Factory runs

**What to build:** Factory operators can opt in a review Decision node when publishing a definition. A queued input uses the policy of its bound version even if a newer version changes it. Human Routing choices, Risk lanes, and recovery enforce the same findings rules as direct runs. See the [source spec](../spec.md).

**Blocked by:** 01 — Keep advisory findings from triggering revisions in direct runs.

**Status:** ready-for-agent

- [ ] Factory publication accepts a valid Agent Decision opt-in, including nonconflicting custom Verdict fields and values, and rejects malformed policies, unsupported node kinds, and collisions with the reserved findings key. Existing definitions and Command decisions do not gain a findings requirement.
- [ ] Inputs queued before a new publication retain their originally bound policy through launch, revisions, and recovery, whether the newer version opts in or out. Missing or conflicting evidence for the bound policy never falls back to the current definition or live settings.
- [ ] Validate the effective Verdict after resolving the human Routing choice. Human approval does not override a recorded blocker. Human rejection can route if the reviewer independently supplies a valid blocker or turns actionable, in-scope guidance into one; a bare choice without a blocker from either source cannot route. A reviewer who cannot reconcile the binding with the findings can report failure without a Verdict.
- [ ] Advisory-only approval honors existing verification and Risk lane requirements, including human approval where required. Invalid findings publish no Verdict or Handoff offer and spend no revision. A valid rejection at exhausted capacity starts no partial revision.
- [ ] Managed recovery refuses invalid saved findings before issuing a new route or accepting an outstanding unclaimed offer, even when its digest matches. It does not replay or undo a claimed Handoff. Deterministic Factory tests cover binding, human routing, verification, and recovery. Operator docs describe the Factory opt-in and human interaction; Factory blueprint defaults stay unchanged.
