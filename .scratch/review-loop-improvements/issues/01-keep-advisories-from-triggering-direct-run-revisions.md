# 01: Keep advisory findings from triggering revisions in direct runs

**What to build:** A directly launched review loop can opt in to structured review on its Agent Decision node. A rename suggestion marked advisory can accompany approval without spending a revision. A recorded blocker can request a revision, leaving any advisory notes optional. The same rules hold after reload or recovery. See the [source spec](../spec.md).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] Direct-run dry-run and launch accept eligible Agent Decision nodes with nonconflicting custom Verdict fields and values. Reject unsupported or malformed opt-ins and collisions with the reserved findings key. Legacy and non-opted-in loops, including Command decisions, behave as before. Until Factory support lands, Factory publication does not silently accept and discard the opt-in.
- [ ] Validate the spec's findings fields, required list, and size limits against the effective Verdict. Advisory-only or empty findings can approve if the existing gates pass. A valid blocker with rejection can revise; a mismatch or invalid list produces an actionable error with no saved Verdict, Handoff offer, or reservation. A corrected submission can route once in the same Attempt; explicit failure routes neither way. Do not add a retry cap.
- [ ] A valid rejection reserves one revision and one Attempt per Loop body node; exhausted capacity starts no partial revision. Revision guidance makes required blockers and optional advice distinct. A bounded preview points to the full saved result when clipped. Saved findings are accessible in the report and result reader; a later Attempt omits resolved blockers without erasing them from history.
- [ ] A direct Run retains its launch policy across revisions, reload, and recovery. With matching offer and result digests, missing or contradictory findings still prevent a new claim on an already-issued offer. Valid recovery proceeds without replay, and work already claimed is not rerun or undone.
- [ ] Deterministic direct-run tests cover the cases above, including both Verdict mismatches, malformed findings, advisory-only approval, and unchanged verification and Risk lane requirements. Operator docs show the direct-run opt-in and valid examples.
