/* Pure safety, label-mapping, absence-resolution, and validation helpers for the Factory Web Viewer.
   Loaded before app.js in the browser and also executable directly in node:vm unit tests. */
(function (root) {
  "use strict";

/* ---------- Label table (the single source of display wording) ---------- */
  /* Sealed, not frozen, so a test can swap every value for a marker and prove no view bypasses the table. */
  /* Page wording: every sentence, heading, caption and field name the views render. Entries that take values are functions. */
  const T = Object.seal({
    __proto__: null,
    unknown_not_provided: "Unknown (not provided)",
    unknown: (p1) => `Unknown: ${p1}`,
    uncertain: "Uncertain",
    verified: "Verified",
    managed: "● Managed",
    unmanaged: "○ Unmanaged",
    unknown_2: (p1) => `? Unknown: ${p1}`,
    unknown_not_provided_2: "? Unknown (not provided)",
    restore_provenance_was_not_provided: "Restore provenance was not provided.",
    blocking_hold_details_were_not_provide: "Blocking hold details were not provided.",
    run_identity_evidence_is_unavailable: "Run identity evidence is unavailable.",
    no_released_run_applies: "No released run applies.",
    no_active_or_retained_run_identity: "No active or retained run identity.",
    bound_version_evidence_is_unavailable: "Bound version evidence is unavailable.",
    no_released_run_is_mounted: "No released run is mounted.",
    no_bound_version_is_recorded: "No bound version is recorded.",
    eligible: "Eligible",
    not_eligible: "Not eligible",
    none: "None",
    no_records: "No records.",
    not_applicable: "Not applicable.",
    evidence_unavailable_2: "Evidence unavailable.",
    run_graph_is_not_applicable: "Run graph is not applicable.",
    run_graph_evidence_is_unavailable: "Run graph evidence is unavailable.",
    receipt_evidence_is_unavailable: "Receipt evidence is unavailable.",
    next_launch_is_blocked: "Next launch is blocked.",
    response_did_not_match_the_selected_fa: "Response did not match the selected factory",
    expected_factory_but_received: (p1, p2) => `Expected factory "${p1}" but received "${p2}".`,
    factory_not_found: "Factory not found",
    refresh_failed: "Refresh failed",
    snapshot_request_failed: "Snapshot request failed",
    unable_to_fetch_snapshot_evidence_from: "Unable to fetch snapshot evidence from the local viewer.",
    attempt_of_node_finished: (p1, p2, p3) => `Attempt ${p1} of node ${p2} finished: ${p3}`,
    attempt_of_node_finished_2: (p1, p2) => `Attempt of node ${p1} finished: ${p2}`,
    steering_notes: (p1) => `Steering notes${p1}`,
    no_steering_notes_recorded_for_this_no: "No steering notes recorded for this node.",
    no_steering_notes_recorded: "No steering notes recorded.",
    steering_notes_omitted: (p1) => `${p1} steering notes omitted.`,
    link_unavailable: (p1) => `${p1} (link unavailable)`,
    http: (p1) => `! HTTP ${p1}`,
    error: "! Error",
    request_failed: "Request failed",
    unknown_factory: "Unknown factory",
    loading_factories: "Loading factories...",
    damaged_uncertain: (p1) => `Damaged / uncertain (${p1})`,
    deleted: (p1) => `Deleted (${p1})`,
    no_deleted_factories: "No deleted factories.",
    damaged_uncertain_factories: "Damaged / uncertain factories",
    deleted_factories: "Deleted factories",
    queue_head_eligibility: "Queue head eligibility",
    without_stop_fence: (p1) => `Without stop fence: ${p1}`,
    delegate: "Delegate ",
    command_output: "Command output",
    spawn_error: "Spawn error",
    termination_error: "Termination error",
    standard_output: "Standard output",
    no_standard_output_excerpt_recorded: "No standard output excerpt recorded.",
    standard_error: "Standard error",
    no_standard_error_excerpt_recorded: "No standard error excerpt recorded.",
    truncated_items_omitted: (p1) => `… [truncated, ${p1} items omitted]`,
    summary: "Summary",
    no_summary_recorded: "No summary recorded.",
    detail: "Detail",
    no_detail_recorded: "No detail recorded.",
    verification: "Verification",
    unknown_3: "unknown",
    no_description_recorded: "No description recorded.",
    truncated_character_omitted: (p1) => `… [truncated, ${p1} character${p1 === 1 ? "" : "s"} omitted]`,
    disposition_reason: "Disposition reason",
    recorded_error: "Recorded error",
    causes: "Causes",
    truncated_attempt_omitted: (p1) => `… [truncated, ${p1} attempt${p1 === 1 ? "" : "s"} omitted]`,
    loading_attempt_output: "Loading attempt output…",
    parked: "◷ Parked",
    selected_node: "Selected node",
    select_a_node_in_the_graph_click_or_pr: "Select a node in the graph (click or press Enter/Space on a focused node) to inspect its current attempt and version-bound configuration.",
    attempt_output: "Attempt output",
    optional_attempt_timestamps: "Optional attempt timestamps",
    run_graph_topology_bound: (p1, p2) => `Run graph topology (${p1}, bound ${p2})`,
    dependency_require_success_solid_line_: "Dependency (require_success): solid line + filled arrow",
    dependency_allow_partial_dashed_line_h: "Dependency (allow_partial): dashed line + hollow arrow",
    feedback_edge_dotted_dashed_loop_arc_d: "Feedback edge: dotted-dashed loop arc + diamond arrow",
    join_node_join_badge_multiple_inbound_: "Join node: [JOIN] badge + multiple inbound edges",
    zoom_in: "Zoom in (+)",
    zoom_out: "Zoom out (-)",
    reset_0: "Reset (0)",
    pan_left: "Pan left",
    pan_right: "Pan right",
    pan_up: "Pan up",
    pan_down: "Pan down",
    policy: (p1) => `policy: ${p1} — `,
    unknown_4: "Unknown",
    approve_reject: (p1, p2, p3) => `${p1}: approve=${p2}, reject=${p3}`,
    max_revisions_on_exhausted: (p1, p2, p3) => `Max revisions: ${p1} (${p2}) · On exhausted: ${p3}`,
    optional_node_policies_limits: "Optional node policies & limits",
    what_needs_my_attention: "What needs my attention?",
    queue_head: "Queue head",
    outstanding_attention: "Outstanding attention",
    damaged_or_unavailable_records: "Damaged or unavailable records",
    definition_versions_selector: "Definition versions & selector",
    selecting_a_retained_version_inspects_: "Selecting a retained version inspects that definition only; current version, queue, and capacity remain live.",
    current: " (current)",
    damaged: " [damaged]",
    inspected_definition_version: "Inspected definition version",
    inspect_version: "Inspect version",
    inspected_definition: (p1) => `Inspected definition (${p1})`,
    definition_limits_runtime_assumptions_: "Definition limits & runtime assumptions (what is not frozen)",
    operation_evidence_summary: "Operation & evidence summary",
    open_unfinished_uncertain: "Open (unfinished & uncertain)",
    all_include_finished: "All (include finished)",
    submission_reference: "Submission reference",
    look_up_receipt: "Look up receipt",
    work_receipt_loading: "Loading the receipt…",
    work_receipt_reference_missing: "Receipt reference was not recorded for this queue entry.",
    work_requested_receipt: "Receipt you asked for",
    work_lookup_heading: "Look up a receipt",
    needs_you_requests: "Requests",
    needs_you_proposals: "Proposals",
    question: "Question: ",
    choices: "Choices: ",
    route: (p1) => ` -> route: ${p1}`,
    proposal: "proposal",
    proposed_rules_not_active_yet: "Proposed rules (not active yet)",
    source: (p1) => `Source: ${p1}`,
    rejection_reason: (p1) => `Rejection reason: ${p1}`,
    conflicts: (p1) => `Conflicts: ${p1}`,
    ref: (p1) => `Ref: ${p1}`,
    target: (p1) => `Target: ${p1}`,
    assigned: (p1) => `Assigned: ${p1}`,
    speed_and_cost_figures_are_withheld_un: "Speed and cost figures are withheld until a quality metric is available.",
    metrics_summary: (p1) => `Metrics summary: ${p1}`,
    generated_at: (p1) => `Generated at: ${p1}`,
    token_and_cache_ledger: "Token and cache ledger",
    evidence_unavailable: (p1) => `evidence unavailable (${p1})`,
    outcome_records_separate_from_settleme: "Outcome records (separate from settlement)",
    settled_outcome_evidence_unavailable: (p1) => `${p1} settled, outcome evidence unavailable`,
    evidence_unavailable_3: (p1, p2) => `evidence unavailable${p1} — ${p2}`,
    t_0_settled_0_with_outcome: "0 settled, 0 with outcome",
    evidence_unavailable_4: (p1) => `evidence unavailable — ${p1}`,
    settled_with_outcome: (p1, p2) => `${p1} settled, ${p2} with outcome`,
    select_a_factory_from_the_factories_si: "Select a factory from the Factories sidebar or Factories view first.",
    loading_live_graph: "Loading Graph…",
    loading: (p1) => `Loading ${p1}…`,
    deleted_2: "Deleted",
    this_factory_is_permanently_deleted: "This factory is permanently deleted",
    no_published_factories: "No published factories",
    no_factories_are_published_in_this_con: "No factories are published in this configured state directory.",
    no_records_2: "No records",
    no_active_factories: "No active factories",
    no_active_factories_remain_see_damaged: "No active factories remain; see Damaged or Deleted sections below.",
    damaged_2: "Damaged",
    deletion_evidence_could_not_be_verifie: "Deletion evidence could not be verified for one or more factories",
    affected_factories_fail_closed_and_are: "Affected factories fail closed and are never shown as active.",
    stale: "Stale",
    showing_last_good_snapshot_refresh_fai: "Showing last good snapshot (refresh failed)",
    launch_blocker: "Launch blocker",
    queue_head_blocked: (p1) => `Queue head blocked (${p1})`,
    run_graph: "Run graph",
    evidence_unavailable_5: "Evidence unavailable",
    factory_inspection_unavailable: "Factory inspection unavailable",
    unverifiable_link_target: "Unverifiable link target",
    target_could_not_be_verified_in: (p1) => `Target could not be verified in ${p1}`,
    target_resolved: "Target resolved",
    showing_in: (p1, p2) => `Showing ${p1} in ${p2}`,
    definition_unavailable: "Definition unavailable",
    definition_is_unavailable: (p1) => `Definition ${p1} is unavailable`,
    the_selected_retained_definition_could: "The selected retained definition could not be verified.",
    queue_filter: (p1) => `Queue (${p1} filter)`,
    queue_entries: "Queue entries",
    read_only_receipt: "Read-only receipt",
    receipt_evidence_is_not_a_run_report: "Receipt evidence is not a run report.",
    receipts_document_input_admission_boun: "Receipts document input admission, bound version, disposition, and launch attempt state only.",
    receipt_unavailable: "Receipt unavailable",
    attempt_evidence_is_uncertain: "Attempt evidence is uncertain",
    direction_exhaustion_requests_read_onl: "Direction & exhaustion requests (read-only observation)",
    answering_or_waking_requests_stays_in_: (p1) => `${p1} Answering or waking requests stays in Pi.`,
    request_records: "Request records",
    request_evidence_uncertainty: "Request evidence uncertainty",
    not_active_constraints: "Not active constraints",
    proposals_are_not_the_active_constrain: "Proposals are not the active constraints file.",
    reviewing_confirming_retiring_or_resol: "Reviewing, confirming, retiring, or resolving proposal conflicts stays in Pi.",
    constraint_proposals: "Constraint proposals",
    proposal_records: "Proposal records",
    factory_metrics: "Factory metrics",
    factory_metrics_evidence_is_unavailabl: "Factory metrics evidence is unavailable.",
    read_only_summary: "Read-only summary",
    shared_telemetry_projection: "Shared telemetry projection",
    matches_factory_metrics_json_no_curren: "Matches /factory metrics --json. No currency cost is stored, and speed/cost numbers are withheld when no quality metric is available.",
    withheld: "Withheld",
    speed_and_token_totals_withheld: "Speed and token totals withheld",
    no_quality_metric_available_alongside_: "No quality metric available alongside speed and cost",
    unable_to_load_factories_list: "Unable to load factories list",
    eligible_to_launch: "Eligible to launch",
    blocking_kind: "Blocking kind",
    head_input: "Head input",
    harness: "Harness",
    unavailable: "unavailable",
    cli_version: "CLI version",
    permission_posture: "Permission posture",
    auth_mode: "Auth mode",
    error_class: "Error class",
    none_2: "none",
    session_id: "Session ID",
    transcript: "Transcript",
    usage: "Usage",
    exit_code: "Exit code",
    null: "null",
    signal: "Signal",
    duration: "Duration",
    ms: (p1) => `${p1} ms`,
    output_bytes: "Output bytes",
    stdout_b_stderr_b: (p1, p2) => `stdout ${p1} B, stderr ${p2} B`,
    attempt_id: "Attempt ID",
    attempt_number: "Attempt number",
    completed_at: "Completed at",
    attempt_count: "Attempt count",
    of: (p1, p2) => `${p1} of ${p2}`,
    instance_id: "Instance ID",
    process_state: "Process state",
    resource_state: "Resource state",
    result_status: "Result status",
    command_outcome: "Command outcome",
    exit_signal_duration_ms: (p1, p2, p3) => `exit=${p1}, signal=${p2}, duration=${p3}ms`,
    waiting_on: "Waiting on",
    review_loop: "Review loop",
    finalized: "finalized",
    not_finalized: "not finalized",
    last_verdict: (p1) => ` · last verdict: ${p1}`,
    attempt: (p1, p2, p3, p4) => `attempt ${p1}/${p2} · ${p3}${p4}`,
    join_policy: "Join policy",
    started_at: "Started at",
    updated_at: "Updated at",
    waiting_for_human_since: "Waiting for human since",
    persona: "Persona",
    model: "Model",
    command: "Command",
    delegate_2: "Delegate",
    dependencies: "Dependencies",
    join: "Join",
    decision: "Decision",
    feedback_target: "Feedback target",
    required_checks: "Required checks",
    tools_policy: "Tools policy",
    skills_policy: "Skills policy",
    extensions_policy: "Extensions policy",
    dependency_policy: "Dependency policy",
    intervention_policy: "Intervention policy",
    task_timeout: "Task timeout",
    dependency_wait_timeout: "Dependency wait timeout",
    inspected_version: "Inspected version",
    factory_run_slot: "Factory run slot",
    checkout_slot: "Checkout slot",
    blocking_hold: "Blocking hold",
    version: "Version",
    topology: "Topology",
    restore_provenance: "Restore provenance",
    max_total_attempts: "Max total attempts",
    max_restarts: "Max restarts",
    restarts_off: "Off",
    ready_timeout: "Ready timeout",
    default_task_timeout: "Default task timeout",
    liveness_timeout: "Liveness timeout",
    cancel_grace: "Cancel grace",
    input_id: "Input ID",
    queue_position: "Queue position",
    accepted_at: "Accepted at",
    disposition: "Disposition",
    disposition_details: "Disposition details",
    attempt_state: "Attempt state",
    state_explanation: "State explanation",
    task_id: "Task ID",
    request_id: "Request ID",
    release_authorized: "Release authorized",
    release_authorized_at: "Release authorized at",
    created_at: "Created at",
    node: "Node",
    node_attempt: "Node attempt",
    response_recorded: "Response recorded",
    response_consumed: "Response consumed",
    reconciliation: "Reconciliation",
    run_task_id: "Run task ID",
    exhaustion: "Exhaustion",
    blocked_by_on_exhausted: (p1, p2) => `blocked by: ${p1}; on_exhausted: ${p2}`,
    terminated: "Terminated",
    at: (p1, p2) => `${p1} at ${p2}`,
    decision_verdict: "Decision verdict",
    downstream_admissions: "Downstream admissions",
    risk_lane: "Risk lane",
    scope: (p1, p2, p3) => `${p1} (${p2}, scope: ${p3})`,
    run_count: (p1) => `${p1} ${p1 === 1 ? "run" : "runs"}`,
    input_count: (p1) => `${p1} ${p1 === 1 ? "input" : "inputs"}`,
    metric_unit: (unit, count) => {
      if (unit === "inputs") return count === 1 ? "input" : "inputs";
      if (unit === "runs") return count === 1 ? "run" : "runs";
      if (unit === "holds") return count === 1 ? "hold" : "holds";
      if (unit === "checks") return count === 1 ? "check" : "checks";
      return "";
    },
    duration_seconds: (p1) => `${p1}s`,
    duration_minutes: (p1) => `${p1}m`,
    duration_hours: (p1) => `${p1}h`,
    details_named: (p1) => `Details: ${p1}`,
    details_named_for: (p1, p2) => `Details: ${p1} (${p2})`,
    queue_total_admitted: "Total admitted",
    edge_policy_require: "require",
    edge_policy_partial: "partial",
    edge_policy_unknown: "unknown",
    ledger_key_usage_unavailable: "usage_unavailable",
    ledger_key_runs_without_evidence: "runs_without_evidence",
    unknown_mark: "?",
    unknown_version: "v?",
    artifact: "artifact",
    node_aria_label: (p1, p2, p3, p4, p5) => `${p1}${p2 ? " (join)" : ""}: ${p3}${p4 ? `. ${p4}` : ""}${p5 ? `. Duration ${p5}` : ""}`,
    node_meta_duration: (p1, p2) => `${p1} · ${p2}`,
    node_ladder_meta: (model, tryNum, rungTries, rung, totalRungs) => `${model} ${tryNum}/${rungTries} · rung ${rung}/${totalRungs}`,
    node_ladder_fallback: (persona) => `fallback ${persona}`,
    skipped_rungs_unavailable: "Skipped rungs (unavailable)",
    skipped_rung_item: (rung, model, cause) => `rung ${rung} (${model}${cause ? `: ${cause}` : ""})`,
    ladder_attempt_summary: (model, thinking, rung, totalRungs, tryNum, rungTries, outcome) => `${model}${thinking ? `:${thinking}` : ""} · rung ${rung}/${totalRungs}, try ${tryNum}/${rungTries} (${outcome})`,
    ladder_outcome_unreachable: (cause) => `unavailable (skipped as unreachable${cause ? `: ${cause}` : ""})`,
    ladder_outcome_in_progress: "in progress",
    ladder_outcome_none: "no recorded outcome",
    ladder_next_reason: (reason) => `Next: ${reason}`,
    model_ladder_metrics: "Model ladder metrics",
    model_ladder_none_used: "No model ladders used",
    model_ladder_none_used_with_unavail: (meta) => `No model ladders used in readable runs (${meta})`,
    model_ladder_col_model: "Model",
    model_ladder_col_finished: "Finished",
    model_ladder_col_passed_up: "Passed up",
    model_ladder_col_unavailable: "Unavailable",
    model_ladder_col_fallbacks: "Persona fallbacks",
    model_ladder_summary_line: (finished, passedUp, unavailable, fallbacks) => `finished=${finished}, passed_up=${passedUp}, unavailable=${unavailable}, persona_fallbacks=${fallbacks}`,
    model_ladder_key_unavailable_nodes: "unavailable_nodes",
    model_ladder_key_runs_without_evidence: "runs_without_evidence",
    ladder_attempt_label: "Model ladder",
    duration_under_a_second: "under 1s",
    duration_so_far: (p1) => `${p1} so far`,
    not_recorded: "Not recorded",
    node_model_or_harness: "Model or harness",
    node_model_not_loaded: "Not loaded yet",
    node_model_unreadable: "Could not be read",
    node_model_not_applicable: "Not used (this node runs a command)",
    node_model_value: (p1, p2) => `${p1} via ${p2}`,
    node_evidence: "Node evidence",
    attempt_evidence: "Attempt evidence",
    node_status_key: "Node status key",
    node_status_key_note: "Every status has a symbol and a word as well as a colour. The outline style (dashed or solid) is a further cue.",
    queue_inputs_intro: (p1) => `Inputs: ${p1}`,
    queue_inputs_in_run_order: "Inputs in run order",
    queue_position_mark: (p1) => `#${p1} `,
    damaged_uncertain_2: "Damaged / uncertain",
    unbounded_external_effects: "Unbounded external effects",
    missing: "Missing",
    command_2: "command",
    delegate_3: "delegate",
    agent: "agent",
    version_damaged: "Version damaged",
    published_active_factories_in_the_conf: "Published active factories in the configured state directory",
    identifiers_of_the_published_active_fa: "Identifiers of the published active factories",
    factories_with_damaged_deletion_eviden: "Factories with damaged deletion evidence",
    permanently_retired_deleted_factories: "Permanently retired (deleted) factories",
    attempt_causes: "Attempt causes",
    node_blocker_failure_causes: "Node blocker/failure causes",
    outstanding_attention_items_requiring_: "Outstanding attention items requiring operator review in Pi",
    damaged_or_unavailable_record_areas: "Damaged or unavailable record areas",
    retained_definition_versions: "Retained definition versions",
    inputs_not_frozen_by_the_definition: "Inputs not frozen by the definition",
    operation_and_evidence_summary_links: "Operation and evidence summary links",
    fifo_queue_entries_filter_total_admitt: (p1, p2) => `FIFO queue entries (${p1} filter, total admitted: ${p2})`,
    learned_constraint_proposals_not_the_a: "Learned constraint proposals (not the active constraints file)",
    store_only_speed_metrics: "Store-only speed metrics",
    token_and_cache_ledger_no_currency_cos: "Token and cache ledger (no currency cost stored)",
    quality_metrics_store_only_and_run_evi: "Quality metrics (store-only and run-evidence)",
    recorded_post_settlement_outcomes: "Recorded post-settlement outcomes",
    open_overview_for: (p1) => `Open Overview for ${p1}`,
    inspect: (p1) => `Inspect ${p1}`,
    open_deleted_factory: (p1) => `Open deleted factory ${p1}`,
    bound_version: "bound version",
    view_configuration_for_in: (p1, p2) => `View configuration for ${p1} in ${p2}`,
    open: (p1) => `Open ${p1}`,
    receipt_for: (p1) => `Receipt for ${p1}`,
    switched_to_run: (p1, p2) => `Switched to run ${p1} (${p2}).`,
    live_graph_is_stale_last_check: (p1, p2) => `Snapshot is stale: ${p1}. Last check: ${p2}.`,
    live_connection_recovered_state: (p1) => `Live connection recovered. State: ${p1}.`,
    factory_live_state_changed_to: (p1) => `Factory live state changed to ${p1}.`,
    node_2: " · Node ",
    yes: "Yes",
    no: "No",
    sha256: (p1) => ` (sha256=${p1})`,
    feedback_target_2: "Feedback target: ",
    loop_body: "Loop body: ",
    run_2: "Run: ",
    attempt_2: " · Attempt: ",
    evidence: "Evidence: ",
    run_3: (p1) => `Run ${p1}`,
    attempt_3: (p1) => `Attempt ${p1}`,
    created: (p1) => `Created ${p1}`,
    consuming_attempt: (p1) => `Consuming attempt ${p1}`,
    claimed: (p1) => `Claimed ${p1}`,
    cancelled: (p1) => `Cancelled ${p1}`,
    cache_hit: (p1) => `cache_hit=${p1}%`,
    model_2: (p1) => `model=${p1}`,
    effort: (p1) => `effort=${p1}`,
    current_2: "current",
    inspected: "inspected",
    unrecorded: (p1) => `unrecorded=${p1}`,
    management: "management",
    live_graph: "Graph",
    factory: "Factory",
    factory_id: "Factory ID",
    status: "Status",
    explanation: "Explanation",
    inspect_2: "Inspect",
    current_version: "Current version",
    deleted_at: "Deleted at",
    open_2: "Open",
    source_node: "Source node",
    state: "State",
    reason: "Reason",
    check: "Check",
    item: "Item",
    view: "View",
    scope_2: "Scope",
    target_2: "Target",
    absence: "Absence",
    flags: "Flags",
    digest: "Digest",
    evidence_2: "Evidence",
    input: "Input",
    evidence_area: "Evidence area",
    detail_view: "Detail view",
    position: "Position",
    bound_version_2: "Bound version",
    uncertainty: "Uncertainty",
    head: "Head",
    receipt: "Receipt",
    proposal_2: "Proposal",
    action_ids: "Action & IDs",
    text: "Text",
    provenance: "Provenance",
    outcome: "Outcome",
    file_sync_state: "File sync state",
    metric: "Metric",
    value: "Value",
    breakdown: "Breakdown",
    unavailable_2: "Unavailable",
    field: "Field",
    denominator_detail: "Denominator / detail",
    outcome_coverage: "Outcome coverage",
    sequence_history: "Sequence / history",
    note: "Note",
    steering_note_evidence_was_not_provide: "Steering note evidence was not provided.",
    glossary: (p1, p2) => `${p1} (Glossary: ${p2})`,
    factory_id_status_damaged_uncertain: (p1, p2) => `Factory: ${p1} · ID: ${p2} · Status: Damaged / uncertain`,
    factory_id_current_version_deleted_at: (p1, p2, p3, p4) => `Factory: ${p1} · ID: ${p2} · Current version: ${p3} · Deleted at ${p4}`,
    failed_to_load_factories_list: "Failed to load factories list.",
    no_published_factories_2: "No published factories.",
    no_active_factories_2: "No active factories.",
    deleted_at_history_and_retained_versio: (p1, p2) => `Deleted at ${p1}${p2}. History and retained versions remain readable; no mutations or new launches are permitted.`,
    attempt_output_response_was_empty_or_i: "Attempt output response was empty or invalid.",
    invalid_factory_or_node_identifier: "Invalid factory or node identifier",
    unable_to_request_attempt_output_witho: "Unable to request attempt output without valid identifiers.",
    output_response_did_not_match_the_sele: "Output response did not match the selected node",
    expected_factory_node_but_received: (p1, p2, p3, p4) => `Expected factory "${p1}" node "${p2}" but received "${p3}" / "${p4}".`,
    deleted_factory_permanently_retired: "Deleted factory (permanently retired)",
    verified_released_run: "Verified released run",
    factory_live_state: (p1) => `Factory live state: ${p1}`,
    dependency_list_was_not_provided: "Dependency list was not provided.",
    join_policy_was_not_provided: "Join policy was not provided.",
    decision_configuration_was_not_provide: "Decision configuration was not provided.",
    dependency_policy_was_not_provided: "Dependency policy was not provided.",
    intervention_policy_was_not_provided: "Intervention policy was not provided.",
    task_timeout_was_not_provided: "Task timeout was not provided.",
    dependency_wait_timeout_was_not_provid: "Dependency wait timeout was not provided.",
    damaged_record_item_details_were_not_p: "Damaged record item details were not provided.",
    attempt_evidence_unavailable: "Attempt evidence unavailable.",
    choices_were_not_provided: "Choices were not provided.",
    evidence_unavailable_6: "evidence unavailable",
    ms_2: (p1) => `${p1}ms`,
    unavailable_0: "unavailable=0",
    request_timed_out: "Request timed out",
    request_to_timed_out_after_s: (p1, p2) => `Request to ${p1} timed out after ${p2}s.`,
    unable_to_fetch_from_the_local_viewer: (p1) => `Unable to fetch ${p1} from the local viewer.`,
    http_2: (p1) => `HTTP ${p1}`,
    invalid_json_response: "Invalid JSON response",
    the_viewer_received_a_non_json_respons: "The viewer received a non-JSON response from the snapshot API.",
    request_to_failed_with_http: (p1, p2) => `Request to ${p1} failed with HTTP ${p2}.`,
    invalid_factories_list: "Invalid factories list",
    expected_factories_list_object_or_json: "Expected factories list object or JSON array from /api/factories.",
    missing_2: "missing",
    factory_viewer: "Factory Viewer",
    factory_id_current_version_management: (p1, p2, p3, p4) => `Factory: ${p1} · ID: ${p2} · Current version: ${p3} · Management: ${p4}`,
    factory_id_2: (p1) => `Factory ID: ${p1}`,
    select_a_factory_from_the_sidebar_or_l: "Select a factory from the sidebar or list to inspect its progress, graph, and records.",
    damaged_read_only: " · Damaged · Read-only",
    deleted_read_only: " · Deleted · Read-only",
    read_only: " · Read-only",
    read_only_local_dashboard: "Read-only local dashboard",
    damaged_uncertain_3: (p1) => `! Damaged · ? Uncertain · ${p1}`,
    unknown_time: "Unknown time",
    deleted_3: (p1, p2, p3) => `${p1} · ⊗ Deleted (${p2}) · ${p3}`,
    by: (p1, p2) => ` by ${p1} (${p2})`,
    by_2: (p1) => ` by ${p1}`,
    no_records_3: "no records",
    factory_identifiers: "Factory identifiers",
    deletion_evidence_is_damaged: "Deletion evidence is damaged.",
    bound: "bound",
    in: (p1, p2, p3) => `${p1} (${p2} in ${p3})`,
    input_2: (p1) => `input=${p1}`,
    cached_input: (p1) => `cached_input=${p1}`,
    cache_write: (p1) => `cache_write=${p1}`,
    output: (p1) => `output=${p1}`,
    api_key_via: (p1) => `api_key via ${p1}`,
    unbounded_external_effects_2: (p1) => `${p1} — unbounded external effects`,
    warnings: "Warnings",
    next_steps: "Next steps",
    structured_outputs: "Structured outputs",
    artifacts: (p1) => `Artifacts (${p1})`,
    attempt_of: (p1, p2) => `Attempt ${p1} of ${p2}`,
    attempt_number_unverified_of: (p1) => `Attempt (number unverified) of ${p1}`,
    attempt_output_evidence_is_unavailable: "Attempt output evidence is unavailable.",
    failed_to_load_attempt_output: "Failed to load attempt output",
    unable_to_fetch_attempt_output_from_th: "Unable to fetch attempt output from the local viewer.",
    reject: "reject",
    feedback_max: (p1, p2, p3) => `feedback (${p1} -> ${p2}, max ${p3})`,
    run_graph_diagram_use_0_and_arrow_keys: "Run graph diagram. Use +, -, 0, and arrow keys to zoom and pan. Tab to nodes and press Enter or Space to select.",
    graph_zoom_and_pan_controls: "Graph zoom and pan controls",
    join_2: (p1) => `${p1} [JOIN]`,
    attempt_4: (p1, p2, p3) => `${p1} · attempt ${p2}/${p3}`,
    differs_from_current: (p1, p2) => `${p1} (differs from current ${p2})`,
    matches_current: (p1) => `${p1} (matches current)`,
    attempt_5: (p1, p2) => `${p1} (attempt ${p2})`,
    ended_run_not_active: "Ended run (not active)",
    factory_live_state_ended: "Factory live state: ended",
    last_successful_check_failure: (p1, p2, p3) => `Last successful check: ${p1} · Failure: ${p2}${p3}`,
    run_evidence: "Run evidence",
    thinking: (p1, p2) => `${p1} (thinking: ${p2})`,
    harness_2: (p1) => `harness=${p1}`,
    posture: (p1) => `posture=${p1}`,
    auth: (p1) => `auth=${p1}`,
    revision: (p1) => `revision=${p1}`,
    inactivity_s: (p1) => `inactivity_s=${p1}`,
    choices_2: (p1, p2) => `${p1} Choices: ${p2}`,
    inherited: "inherited",
    node_3: "node",
    ms_3: (p1, p2) => `${p1} ms (${p2})`,
    launch_attempts: "Launch attempts",
    input_admission: "Input admission",
    bound_versions: "Bound versions",
    capacity: "Capacity",
    requests: "Requests",
    proposals: "Proposals",
    attention: "Attention",
    inspection_evidence: "Inspection evidence",
    queue_filter_2: "Queue filter",
    no_queue_entries: "No queue entries.",
    queue_evidence: "Queue evidence",
    receipt_evidence: "Receipt evidence",
    no_requests_recorded: "No requests recorded.",
    recorded: "recorded",
    at_2: (p1) => ` at ${p1}`,
    yes_2: (p1, p2, p3) => `Yes (${p1}${p2}${p3})`,
    request_evidence_and_provenance: "Request evidence and provenance",
    no_proposals_recorded: "No proposals recorded.",
    proposal_evidence: "Proposal evidence",
    unavailable_3: (p1, p2) => `unavailable=${p1} [${p2}]`,
    unavailable_4: (p1) => `unavailable=${p1}`,
    mean: (p1) => `mean ${p1}`,
    min_max_total_n: (p1, p2, p3, p4, p5) => `min ${p1}, max ${p2}, total ${p3}, n=${p4}${p5 ? ` ${p5}` : ""}`,
    rate: "Rate",
    rollbacks_per_bound_version: "Rollbacks per bound version",
    total_n: (p1, p2, p3) => `total ${p1}, n=${p2}${p3 ? ` ${p3}` : ""}`,
    factory_metrics_summary: "Factory metrics summary",
    usage_unavailable_0: "usage_unavailable=0",
    input_tokens: "Input tokens",
    cache_read_tokens: "Cache-read tokens",
    cache_write_tokens: "Cache-write tokens",
    output_tokens: "Output tokens",
    recorded_attempts: "Recorded node completions",
    usage_unavailable: "Usage unavailable",
    runs_without_evidence: "Runs without evidence",
    command_nodes_skipped: "Command nodes skipped",
    models: "Models",
    steering_direction: (p1, p2) => `steering=${p1}, direction=${p2}`,
    seq_total: (p1, p2) => `seq ${p1} (${p2} total)`,
    seq: (p1) => `seq ${p1}`,
    metrics_evidence: "Evidence",
    stats_tile_inputs_settled: "Inputs settled",
    stats_cleared_of: (cleared, settled) => `${cleared} of ${settled} ${settled === 1 ? "input" : "inputs"} cleared by an operator`,
    stats_of_runs: (num, den) => `${num} of ${den} ${den === 1 ? "run" : "runs"}`,
    stats_with_outcome_of: (withOutcome, settled) => `${withOutcome} of ${settled} settled ${settled === 1 ? "input" : "inputs"}`,
    stats_withheld_value: "Withheld",
    stats_chart_cycle_title: "Cycle time per input",
    stats_chart_outcomes_title: "Outcomes",
    stats_chart_tokens_title: "Token split",
    stats_cycle_summary: (count, latest, shortest, longest, from, to) => `${count} ${count === 1 ? "input" : "inputs"} settled from ${from} to ${to}. Latest ${latest}, shortest ${shortest}, longest ${longest}.`,
    stats_cycle_truncated: (shown, total) => `Showing the latest ${shown} of ${total} inputs.`,
    stats_compact_k: (n) => `${n}K`,
    stats_compact_m: (n) => `${n}M`,
    stats_compact_b: (n) => `${n}B`,
    stats_outcomes_summary: (settled) => `Outcomes of ${settled} settled ${settled === 1 ? "input" : "inputs"}.`,
    stats_tokens_summary: (attempts) => `Tokens from ${attempts} recorded node ${attempts === 1 ? "completion" : "completions"}.`,
    stats_outcome_merged: "Merged",
    stats_outcome_reverted: "Reverted",
    stats_outcome_abandoned: "Abandoned",
    stats_outcome_escaped_defect: "Escaped defect",
    stats_outcome_unrecorded: "Unrecorded",
    stats_token_input: "Input",
    stats_token_cache: "Cache",
    stats_token_output: "Output",
    stats_bar_value: (name, value) => `${name}: ${value}`,
    stats_chart_text_alternative: (title, summary) => `${title}. ${summary}`,
    stats_chart_unconfirmed: "Can't confirm this chart: its evidence is unavailable.",
    stats_data_cycle: "Data: cycle time per input",
    stats_data_outcomes: "Data: outcomes",
    stats_data_tokens: "Data: token split",
    stats_col_settled_at: "Settled at",
    stats_col_cycle_time: "Cycle time",
    stats_col_count: "Count",
    stats_col_tokens: "Tokens",
    request_aborted: "Request aborted",
    network_error: "Network error",
    overview_status_step: (p1, p2, p3, p4) => `${p1}, step ${p2} of ${p3}: ${p4}`,
    overview_status_parallel: (p1, p2, p3, p4) => `${p1}, ${p2} of ${p3} steps at once: ${p4}`,
    overview_status_between: (p1, p2, p3) => `${p1}, ${p2} of ${p3} steps finished`,
    overview_ended: (p1) => `Ended: ${p1}`,
    overview_ended_unconfirmed: "Ended: can't confirm the result",
    overview_idle: "Idle: nothing is waiting",
    overview_waiting: "Waiting to launch: the next input is ready",
    overview_blocked: (p1) => `Blocked: ${p1}`,
    overview_blocked_plain: "Blocked: the next launch is held",
    overview_pending_restart: (seq, max) => (seq && max ? `Restart ${seq} of ${max} pending` : "Restart pending"),
    overview_uncertain: "Can't confirm what this factory is doing",
    overview_retired: "Permanently retired",
    overview_retired_note: "This factory was permanently retired. It shows no progress and launches nothing; its retained records stay readable.",
    overview_steps: "Steps of this run",
    overview_progress_name: "Steps finished",
    overview_steps_finished: (p1, p2) => `${p1} of ${p2} steps finished`,
    overview_elapsed: (p1) => `Elapsed ${p1}`,
    overview_elapsed_unknown: "Elapsed time was not recorded",
    overview_revision: (p1) => `revision ${p1}`,
    overview_subtree: (p1, p2) => `${p1} of ${p2} steps in this subtree finished`,
    overview_steps_not_kept: "The steps of this finished run are not available.",
    saved_restart_report: (p1, p2) => `Saved report for restart ${p1} of ${p2}`,
    overview_up_next: "Up next",
    overview_just_finished: "Just finished",
    overview_nothing_queued: "Nothing queued.",
    overview_nothing_finished: "Nothing has finished yet.",
    overview_queue_depth: (p1) => `${p1} in the queue`,
    overview_ago: (p1) => `${p1} ago`,
    overview_last_result: (p1) => `Last result ${p1}`,
    overview_queue_unavailable: "The queue could not be read just now.",
    overview_join: (p1, p2) => `${p1} · ${p2}`,
    factory_cards_heading: "Active factories",
    factory_card_queue_empty: "Nothing waiting in the queue",
    factory_card_attention: (p1) => (p1 === 1 ? "1 item needs attention" : `${p1} items need attention`),
    factory_card_attention_none: "Nothing needs you",
    factory_card_no_summary: "No summary was provided for this factory.",
    factory_card_damaged_summary: "No summary is shown for a damaged entry.",
    factory_summary: "Summary",
    sidebar_status_alt: (p1) => `Status: ${p1}`,
    sidebar_attention: (p1) => `${p1} to look at`,
    attention_heading: "Attention",
    attention_count: (p1) => `${p1} open`,
    attention_empty: "Nothing needs you right now.",
    attention_unreadable: "Attention could not be read just now.",
    attention_deleted: "This factory was permanently retired, so it has no live Attention items.",
    attention_tier_person: "Needs you",
    attention_tier_failure: "Failed",
    attention_tier_notice: "Notice",
    attention_blocked: (p1) => `The next input is held: ${p1}`,
    attention_blocked_plain: "The next input is held",
    attention_request: "A request is waiting for your answer",
    attention_request_recorded: "Your answer is saved and waiting to be picked up",
    attention_request_recorded_reason: "The answer was recorded and the waiting node has not used it yet. This usually clears within moments. If it stays here, the wake command resends the wake-up only.",
    attention_request_uncertain: "A request cannot be confirmed",
    attention_request_uncertain_reason: "The request's records could not be fully checked. List the requests in the managing Pi session to see where it stands.",
    attention_stopped_reason: "The factory is stopped. Resume it only if you want launches to continue.",
    attention_unmanaged_reason: "No Pi session manages this factory. Use /factory resume or /factory takeover from an interactive Pi session.",
    attention_reason_join: (p1, p2) => `${p1} ${p2}`,
    attention_count_capped: (p1) => `${p1}+ open`,
    attention_request_reason: "A node or review loop is waiting for a person to give direction or review its limit.",
    attention_proposal: "A proposed rule is waiting for review",
    attention_proposal_reason: "A learned-constraint proposal does nothing until a person confirms or rejects it.",
    attention_failed_run: "A run failed and needs a look",
    attention_failed_run_reason: "A launch or run failed, or its wrap-up could not finish cleanly.",
    attention_pending_restart: (seq, max, rem) => (seq && max ? `Restart ${seq} of ${max} is pending (${rem} remaining)` : "A restart is pending"),
    attention_pending_restart_reason: "This input will launch again automatically. Call it off in the managing Pi session if you no longer want it.",
    attention_pending_restart_stopped_reason: "The factory is stopped; this input will launch after /factory resume in the managing Pi session. Call it off if you no longer want it.",
    attention_restart_skipped: "Automatic restart was skipped",
    attention_restart_skipped_reason: (reason, action) => {
      const hint = action === "retry" ? "Use /factory retry in the managing Pi session." : "Review /factory receipt in the managing Pi session.";
      if (!reason) return hint;
      const cmd = action === "retry" ? "/factory retry" : "/factory receipt";
      if (reason.includes(cmd)) return /[.!?]$/.test(reason) ? reason : `${reason}.`;
      const sep = /[.!?]$/.test(reason) ? " " : ". ";
      return `${reason}${sep}${hint}`;
    },
    attention_previous_report_unavailable: "Previous run report unavailable",
    attention_previous_report_unavailable_reason: (reason) => reason || "Manual /factory retry will launch with an unavailable-report notice.",
    attention_restart_exhausted: (used, max) => (used != null && max != null ? `Restart limit used up (${used}/${max})` : "Restart limit used up"),
    attention_restart_exhausted_reason: "This input used all of its automatic restarts; no further restart will launch. Review the receipt in the managing Pi session.",
    attention_result_failed: (p1) => `A recent run failed: ${p1}`,
    attention_result_partial: (p1) => `A recent run partly failed: ${p1}`,
    attention_result_reason: "This run settled without a clean result.",
    attention_notice: "Can't confirm some of the evidence",
    attention_notice_reason: "Some records could not be read or checked, so the viewer cannot say for certain what happened.",
    attention_who_person: "You, in the managing Pi session",
    attention_who_unmanaged: "You, in an interactive Pi session",
    attention_who_failure: "You: look at it in the managing Pi session",
    attention_who_notice: "You: check the evidence in the managing Pi session",
    attention_who: (p1) => `Who must act: ${p1}`,
    attention_no_single_command: "No single command fixes this. Open the managing Pi session and inspect the blocker.",
    attention_open_in: (p1) => `See it in ${p1}`,
    attention_command_label: "Pi command",
    attention_copy: "Copy command",
    attention_copy_named: (p1) => `Copy command: ${p1}`,
    attention_copied: "Copied",
    attention_copy_failed: "Could not copy. Select the command text and copy it yourself.",
    attention_fact_input: "Input",
    attention_fact_attempt: "Attempt",
    attention_fact_request: "Request",
    attention_fact_proposal: "Proposal",
    attention_cmd_resume: (p1) => `/factory resume ${p1}`,
    attention_cmd_inspect: (p1) => `/factory inspect ${p1}`,
    attention_cmd_respond: (p1, p2) => `/factory respond ${p1} ${p2}`,
    attention_cmd_wake: (p1, p2) => `/factory wake ${p1} ${p2}`,
    attention_cmd_requests: (p1) => `/factory requests ${p1}`,
    attention_cmd_review: (p1, p2) => `/factory review-proposal ${p1} ${p2}`,
    attention_cmd_proposals: (p1) => `/factory proposals ${p1}`,
    attention_cmd_receipt: (p1, p2) => `/factory receipt ${p1} ${p2}`,
    attention_cmd_queue: (p1) => `/factory queue ${p1} --all`,
    attention_cmd_discard: (p1, p2) => `/factory discard ${p1} ${p2}`,
    attention_cmd_retry: (p1, p2, p3) => `/factory retry ${p1} ${p2} ${p3}`,
    pending_restart_badge: (seq, max, rem) => (seq && max ? `Pending restart ${seq}/${max} (${rem} remaining)` : "Pending restart"),
    restart_called_off_badge: "Restart called off",
    receipt_runs: "Runs",
    receipt_failure: "Failure evidence",
    provider_error: "Provider error",
    last_response: "Last response",
    receipt_restarts: "Restarts",
    receipt_run_number: "Run #",
    receipt_restart_reason: "Restart reason",
    receipt_trigger: "Trigger",
    receipt_remaining: "Remaining",
    clock_join: (p1, p2) => `${p1} ${p2}`,
  });

  const LABELS = Object.seal({
    __proto__: null,
    text: T,
    view: Object.seal({
      "factories": "Factories",
      "overview": "Overview",
      "graph": "Graph",
      "work": "Work",
      "needs-you": "Needs you",
      "stats": "Stats",
      "definition": "Definition",
    }),
    status: Object.seal({
      "running": "Running",
      "ended": "Ended",
      "idle": "Idle",
      "waiting": "Waiting",
      "blocked": "Blocked",
      "uncertain": "Uncertain",
      "pending": "Pending",
      "succeeded": "Succeeded",
      "partial": "Partial",
      "failed": "Failed",
      "skipped": "Skipped",
      "cancelled": "Cancelled",
      "consumed": "Consumed",
      "unconsumed": "Unconsumed",
      "needs_attention": "Uncertain",
      "available": "Available",
      "unavailable": "Unavailable",
      "managed": "Managed",
      "unmanaged": "Unmanaged",
      "active": "Active",
      "stopped": "Stopped",
      "free": "Free",
      "held": "Held",
      "settled": "Settled",
      "unsettled": "Unsettled",
      "released": "Released",
      "cleared": "Cleared",
      "discarded": "Discarded",
      "queued": "Queued",
      "retryable": "Retryable",
      "launching": "Launching",
      "responded": "Responded",
      "closed": "Closed",
      "unknown": "Unknown",
      "confirmed": "Confirmed",
      "rejected": "Rejected",
      "dropped_duplicate": "Dropped duplicate",
      "synced": "Synced",
      "pending_write": "Pending write",
      "conflict": "Conflict",
      "abandoned": "Abandoned",
      "resolved": "Resolved",
      "continuing": "Continuing",
      "incomplete": "Incomplete",
      "passed": "Passed",
      "pass": "Pass",
      "fail": "Fail",
      "error": "Error",
      "deleted": "Deleted",
      "damaged": "Damaged",
    }),
    step: Object.seal({
      "succeeded": "Done",
      "partial": "Partly done",
      "failed": "Failed",
      "blocked": "Blocked",
      "cancelled": "Cancelled",
      "skipped": "Skipped",
      "running": "Running",
      "waiting": "Waiting",
      "waitingForYou": "Waiting for you",
      "pending": "Not started",
      "needs_attention": "Uncertain",
      "unknown": "Unknown",
    }),
    absence: Object.seal({
      "no records": "No records",
      "not applicable": "Not applicable",
      "evidence unavailable": "Evidence unavailable",
    }),
    banner: Object.seal({
      "info": "Info",
      "stale": "Stale",
    }),
    attention: { label: "Attention", hint: "Things that need the operator's eyes or a decision. Nothing here acts on anything: run the Pi command in the managing Pi session.", glossaryTerm: "Attention item" },
    details: { label: "Details", hint: "Identifiers and evidence for checking this record. Opens by itself when evidence is damaged, uncertain or unavailable, or when the running version differs from the latest.", glossaryTerm: "Evidence unavailable" },
    unconfirmed: { label: "Can't confirm: data missing", hint: "The evidence needed to confirm this was not found or could not be verified.", glossaryTerm: "Evidence unavailable" },
    boundVersion: { label: "Version", legacy: "Bound version", hint: "The factory definition version this work is bound to.", glossaryTerm: "Factory definition version" },
    currentVersion: { label: "Latest version", legacy: "Current version", hint: "The factory definition version new inputs are bound to.", glossaryTerm: "Factory definition version" },
    runIdentity: { label: "Run", legacy: "Run identity", hint: "The run this view describes.", glossaryTerm: "Run" },
    checkedAt: { label: "Last checked", legacy: "Checked at", hint: "When the viewer last read the evidence.", glossaryTerm: "Evidence unavailable" },
    liveState: { label: "State", legacy: "Live state", hint: "What the factory is doing right now.", glossaryTerm: "Run" },
    runResult: { label: "Result", legacy: "Run outcome", hint: "How the run ended, or that it has not finished.", glossaryTerm: "Settlement" },
    wrapUp: { label: "Wrap-up", legacy: "Execution settlement", hint: "Whether the run's work has been fully accounted for.", glossaryTerm: "Settlement" },
    capacity: { label: "Capacity", legacy: "Capacity release", hint: "Whether the run still holds the factory's run slot.", glossaryTerm: "Capacity hold" },
    factoryName: { label: "Factory", hint: "The software factory's name.", glossaryTerm: "Software factory" },
    management: { label: "Status", legacy: "Management", hint: "Whether Pi currently manages this factory.", glossaryTerm: "Software factory" },
    evidence: { label: "Evidence", legacy: "Overall evidence", hint: "Whether the records behind this view could be verified.", glossaryTerm: "Evidence unavailable" },
    stopState: { label: "Factory state", legacy: "Stop state", hint: "Whether the factory is stopped.", glossaryTerm: "Stopped factory" },
    queueRoom: { label: "Queue room", legacy: "Queue capacity", hint: "How many queued inputs the factory holds out of its limit.", glossaryTerm: "Input admission" },
    queueEntry: { label: "Input", hint: "A queued factory input, in the order it will run.", glossaryTerm: "Factory input" },
    queueStatus: { label: "Status", hint: "Where this input stands: waiting, launched or finished.", glossaryTerm: "Launch attempt" },
    receipt: { label: "Receipt", hint: "Proof that this input was admitted to the queue.", glossaryTerm: "Submission reference" },
    receiptAttempt: { label: "Launch", legacy: "Recorded launch attempt", hint: "The recorded attempt to start a run for this input.", glossaryTerm: "Launch attempt" },
    request: { label: "Question", hint: "What the run is waiting to have answered.", glossaryTerm: "Direction request" },
    requestStatus: { label: "Answer", hint: "Whether an answer is recorded and used.", glossaryTerm: "Response recorded / consumed" },
    proposal: { label: "Proposed rule", hint: "A rule the factory suggested learning. It is not active until confirmed.", glossaryTerm: "Constraint proposal" },
    proposalStatus: { label: "Review", hint: "Whether the proposal was confirmed, rejected or is still waiting.", glossaryTerm: "Constraint proposal" },
    metricCycle: { label: "Typical cycle time", hint: "Average time from admission to settlement.", glossaryTerm: "Settlement" },
    metricFirstPass: { label: "First-pass approval", hint: "Share of runs approved without a revision.", glossaryTerm: "Outcome coverage" },
    metricOutcomes: { label: "Outcomes recorded", hint: "Settled inputs that have a recorded outcome.", glossaryTerm: "Outcome record" },
    values: Object.seal({
      __proto__: null,
      runningVersion: (v) => `Running ${v}`,
      runningVersionDiffers: (v, cur) => `Running ${v} (latest is ${cur || "unknown"})`,
      needsVersion: (v) => `Runs on ${v}`,
      needsVersionDiffers: (v, cur) => `Runs on ${v} (latest is ${cur || "unknown"})`,
      resultClean: "Finished cleanly",
      resultPartial: "Finished with partial results",
      resultFailed: "Finished with failures",
      resultCancelled: "Cancelled",
      resultBlocked: "Stopped: blocked",
      resultPending: "Finished, still wrapping up",
      resultInProgress: "Still in progress",
      noDataYet: "No data yet",
      answerWaiting: "Waiting for an answer",
      answerRecorded: "Answered, not used yet",
      answerUsed: "Answered and used",
      queueWaiting: "Waiting in line",
      queueNext: "Next to launch",
      queueRunning: "Running now",
      queueLaunching: "Launching",
      queueRetry: "Waiting for a retry",
      queueHeld: "Held",
      resultDiscarded: "Discarded",
      resultCleared: "Cleared by an operator",
      resultSkipped: "Skipped",
      resultIncomplete: "Did not finish",
      resultError: "Ended with an error",
      resultNeedsLook: "Needs a look",
    }),
  });


  /* Meta entries keep symbol and tone here; the word is read from the label table at call time. */
  function labelledMeta(section, entries) {
    const map = Object.create(null);
    for (const [key, v] of Object.entries(entries)) {
      map[key] = Object.freeze({
        symbol: v.symbol,
        tone: v.tone,
        get label() { return LABELS[section][key]; },
      });
    }
    return Object.freeze(map);
  }

  function labelledViews(keys) {
    const map = Object.create(null);
    for (const key of keys) Object.defineProperty(map, key, { enumerable: true, get() { return LABELS.view[key]; } });
    return Object.freeze(map);
  }

  function freezeSet(values) {
    const set = new Set(values);
    const blocked = () => { throw new TypeError("Cannot mutate frozen Set"); };
    Object.defineProperties(set, {
      add: { value: blocked, enumerable: false },
      delete: { value: blocked, enumerable: false },
      clear: { value: blocked, enumerable: false },
    });
    return Object.freeze(set);
  }

  function freezeNullProtoMap(entries) {
    const map = Object.create(null);
    for (const [k, v] of Object.entries(entries)) {
      map[k] = v && typeof v === "object" ? Object.freeze({ ...v }) : v;
    }
    return Object.freeze(map);
  }

  const VALID_ID = Object.freeze(/^[A-Za-z0-9_-]{1,128}$/);
  const VALID_VERSION = Object.freeze(/^v[1-9][0-9]*$/);
  /* Views a page URL may name: the canonical ones, then the retired names that redirect to their new home. */
  const CANONICAL_VIEWS = freezeSet(["factories", "overview", "graph", "work", "needs-you", "stats", "definition"]);
  const VIEW_REDIRECTS = Object.freeze({
    __proto__: null,
    live: "graph",
    inspect: "definition",
    queue: "work",
    receipts: "work",
    requests: "needs-you",
    proposals: "needs-you",
    metrics: "stats",
  });
  const VALID_VIEWS = freezeSet([...CANONICAL_VIEWS, ...Object.keys(VIEW_REDIRECTS)]);

  const PAGE_OWNED_IDS = freezeSet([
    "menu-toggle",
    "drawer-close",
    "drawer-backdrop",
    "sidebar",
    "factories-list",
    "main-content",
    "view-heading",
    "factory-subtitle",
    "header-scope",
    "content",
    "inspect-version-select",
    "receipt-ref-input",
    "arrow-solid",
    "arrow-partial",
    "arrow-feedback",
  ]);

  const VIEW_LABELS = labelledViews(Object.keys(LABELS.view));

  const STATUS_META = labelledMeta("status", {
    running: { symbol: "●", tone: "tone-info" },
    ended: { symbol: "■", tone: "tone-muted" },
    idle: { symbol: "○", tone: "tone-muted" },
    waiting: { symbol: "◷", tone: "tone-warn" },
    blocked: { symbol: "⊘", tone: "tone-error" },
    uncertain: { symbol: "?", tone: "tone-warn" },
    pending: { symbol: "◦", tone: "tone-muted" },
    succeeded: { symbol: "✓", tone: "tone-ok" },
    partial: { symbol: "◐", tone: "tone-warn" },
    failed: { symbol: "✕", tone: "tone-error" },
    skipped: { symbol: "↷", tone: "tone-muted" },
    cancelled: { symbol: "⊗", tone: "tone-muted" },
    consumed: { symbol: "✓", tone: "tone-ok" },
    unconsumed: { symbol: "!", tone: "tone-warn" },
    needs_attention: { symbol: "?", tone: "tone-warn" },
    available: { symbol: "✓", tone: "tone-ok" },
    unavailable: { symbol: "!", tone: "tone-error" },
    managed: { symbol: "●", tone: "tone-ok" },
    unmanaged: { symbol: "○", tone: "tone-muted" },
    active: { symbol: "●", tone: "tone-ok" },
    stopped: { symbol: "⊘", tone: "tone-warn" },
    free: { symbol: "○", tone: "tone-ok" },
    held: { symbol: "■", tone: "tone-warn" },
    settled: { symbol: "✓", tone: "tone-ok" },
    unsettled: { symbol: "◷", tone: "tone-warn" },
    released: { symbol: "✓", tone: "tone-ok" },
    cleared: { symbol: "◈", tone: "tone-warn" },
    discarded: { symbol: "⊗", tone: "tone-muted" },
    queued: { symbol: "◷", tone: "tone-info" },
    retryable: { symbol: "↻", tone: "tone-warn" },
    launching: { symbol: "●", tone: "tone-info" },
    responded: { symbol: "✓", tone: "tone-ok" },
    closed: { symbol: "■", tone: "tone-muted" },
    unknown: { symbol: "?", tone: "tone-warn" },
    confirmed: { symbol: "✓", tone: "tone-ok" },
    rejected: { symbol: "✕", tone: "tone-muted" },
    dropped_duplicate: { symbol: "⊘", tone: "tone-muted" },
    synced: { symbol: "✓", tone: "tone-ok" },
    pending_write: { symbol: "◷", tone: "tone-warn" },
    conflict: { symbol: "!", tone: "tone-error" },
    abandoned: { symbol: "⊗", tone: "tone-muted" },
    resolved: { symbol: "✓", tone: "tone-ok" },
    continuing: { symbol: "●", tone: "tone-info" },
    incomplete: { symbol: "◔", tone: "tone-info" },
    passed: { symbol: "✓", tone: "tone-ok" },
    pass: { symbol: "✓", tone: "tone-ok" },
    fail: { symbol: "✕", tone: "tone-error" },
    error: { symbol: "!", tone: "tone-error" },
    deleted: { symbol: "⊗", tone: "tone-muted" },
    damaged: { symbol: "!", tone: "tone-error" },
  });

  const STEP_META = labelledMeta("step", {
    succeeded: { symbol: "✓", tone: "tone-ok" },
    partial: { symbol: "◐", tone: "tone-warn" },
    failed: { symbol: "✕", tone: "tone-error" },
    blocked: { symbol: "⊘", tone: "tone-error" },
    cancelled: { symbol: "⊗", tone: "tone-muted" },
    skipped: { symbol: "↷", tone: "tone-muted" },
    running: { symbol: "●", tone: "tone-info" },
    waiting: { symbol: "◷", tone: "tone-warn" },
    waitingForYou: { symbol: "◷", tone: "tone-warn" },
    pending: { symbol: "◦", tone: "tone-muted" },
    needs_attention: { symbol: "?", tone: "tone-warn" },
    unknown: { symbol: "?", tone: "tone-warn" },
  });

  const ABSENCE_META = labelledMeta("absence", {
    "no records": { symbol: "○", tone: "tone-muted" },
    "not applicable": { symbol: "—", tone: "tone-muted" },
    "evidence unavailable": { symbol: "!", tone: "tone-error" },
  });

  const BANNER_EXTRA_META = labelledMeta("banner", {
    info: { symbol: "ℹ", tone: "tone-info" },
    stale: { symbol: "⟳", tone: "tone-stale" },
  });

  const STALE_META = labelledMeta("banner", { stale: { symbol: "⟳", tone: "tone-stale" } }).stale;
  const LIVE_POLL_INTERVAL_MS = 2000;
  /* The factories list reads every factory, so it refreshes more slowly than one Overview. */
  const LIST_POLL_INTERVAL_MS = 10000;
  const FINISHED_OUTPUT_STATUSES = freezeSet([
    "succeeded",
    "partial",
    "failed",
    "blocked",
    "skipped",
    "cancelled",
    "needs_attention",
  ]);

  function resolveOrigin(baseOrigin) {
    if (typeof baseOrigin === "string" && baseOrigin && baseOrigin !== "null") {
      return baseOrigin;
    }
    if (root && root.location && typeof root.location.origin === "string" && root.location.origin && root.location.origin !== "null") {
      return root.location.origin;
    }
    return "";
  }

  function validateRelativeHrefOnce(raw, origin) {
    if (typeof raw !== "string") return null;
    if (/[\u0000-\u001f\u007f\\]/.test(raw)) return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//")) return null;
    if (!trimmed.startsWith("/") && !trimmed.startsWith("?")) return null;
    try {
      const parsed = new URL(trimmed, origin);
      if (parsed.origin !== origin) return null;
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      if (parsed.pathname.startsWith("//")) return null;
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  function safeHref(raw, baseOrigin) {
    const origin = resolveOrigin(baseOrigin);
    if (!origin) return null;
    const normalized = validateRelativeHrefOnce(raw, origin);
    if (!normalized) return null;
    const revalidated = validateRelativeHrefOnce(normalized, origin);
    if (!revalidated || revalidated !== normalized) return null;
    return revalidated;
  }

  function canonicalView(view) {
    if (typeof view !== "string") return "";
    if (Object.hasOwn(VIEW_REDIRECTS, view)) return VIEW_REDIRECTS[view];
    return CANONICAL_VIEWS.has(view) ? view : "";
  }

  function pageUrl(params) {
    const sp = new URLSearchParams();
    if (params.factory && VALID_ID.test(params.factory)) sp.set("factory", params.factory);
    const view = canonicalView(params.view) || (params.factory ? "overview" : "factories");
    sp.set("view", view);
    if (view === "definition") {
      if (params.version && VALID_VERSION.test(params.version)) sp.set("version", params.version);
      if (params.node && VALID_ID.test(params.node)) sp.set("node", params.node);
    } else if (view === "work") {
      const reference = typeof params.reference === "string" ? params.reference.trim() : "";
      if (params.filter || !reference) sp.set("filter", params.filter === "all" ? "all" : "open");
      if (reference) sp.set("reference", reference);
    }
    return `/?${sp.toString()}`;
  }

  /* A retired `?view=` value names its new home; every other known parameter is carried over unchanged.
     Returns the replacement query string, or null when the query needs no redirect. */
  function redirectLegacySearch(search) {
    const sp = new URLSearchParams(search);
    const legacy = sp.get("view") || "";
    if (!Object.hasOwn(VIEW_REDIRECTS, legacy)) return null;
    const out = new URLSearchParams();
    const factory = sp.get("factory") || "";
    if (VALID_ID.test(factory)) out.set("factory", factory);
    out.set("view", VIEW_REDIRECTS[legacy]);
    const version = sp.get("version") || "";
    if (VALID_VERSION.test(version)) out.set("version", version);
    const node = sp.get("node") || "";
    if (VALID_ID.test(node)) out.set("node", node);
    const filter = sp.get("filter") || "";
    if (filter === "all" || filter === "open") out.set("filter", filter);
    const reference = (sp.get("reference") || "").trim();
    if (reference) out.set("reference", reference);
    return `?${out.toString()}`;
  }

  function pageUrlFromApiOrHref(rawUrl, baseOrigin) {
    const checked = safeHref(rawUrl, baseOrigin);
    if (!checked) return null;
    const origin = resolveOrigin(baseOrigin);
    if (!origin) return null;
    try {
      const parsed = new URL(checked, origin);
      if (parsed.pathname === "/" || parsed.pathname === "/index.html") {
        return `${parsed.pathname}${redirectLegacySearch(parsed.search) ?? parsed.search}${parsed.hash}`;
      }
      const apiMatch = /^\/api\/factories\/([^/]+)\/(live|inspect|queue|receipts|requests|proposals|metrics)$/.exec(parsed.pathname);
      if (!apiMatch) return null;
      const factory = decodeURIComponent(apiMatch[1]);
      if (!VALID_ID.test(factory)) return null;
      const view = apiMatch[2];
      return pageUrl({
        factory,
        view,
        version: parsed.searchParams.get("version") || "",
        node: parsed.searchParams.get("node") || "",
        filter: parsed.searchParams.get("filter") || "",
        reference: parsed.searchParams.get("reference") || "",
      });
    } catch {
      return null;
    }
  }

  function isAbsenceObject(value) {
    return Boolean(value && typeof value === "object" && typeof value.absence === "string");
  }

  function getViewLabel(view, fallback) {
    const canonical = canonicalView(view);
    if (canonical) return VIEW_LABELS[canonical];
    if (typeof view === "string" && view.trim()) {
      return fallback || T.unknown(view);
    }
    return fallback || T.unknown_not_provided;
  }

  function resolveStatusMeta(value, labelOverride) {
    if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
      return { symbol: "?", label: T.unknown_not_provided, tone: "tone-warn", isKnown: false };
    }
    const raw = String(value);
    const key = raw.toLowerCase();
    if (Object.hasOwn(STATUS_META, key)) {
      const meta = STATUS_META[key];
      return {
        symbol: meta.symbol,
        label: labelOverride || meta.label,
        tone: meta.tone,
        isKnown: true,
      };
    }
    return {
      symbol: "?",
      label: T.unknown(raw),
      tone: "tone-warn",
      isKnown: false,
    };
  }

  function resolveAbsenceMeta(value) {
    if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
      const fallback = ABSENCE_META["evidence unavailable"];
      return { symbol: fallback.symbol, label: fallback.label, tone: fallback.tone, isKnown: true };
    }
    const raw = String(value);
    if (Object.hasOwn(ABSENCE_META, raw)) {
      const meta = ABSENCE_META[raw];
      return { symbol: meta.symbol, label: meta.label, tone: meta.tone, isKnown: true };
    }
    return { symbol: "?", label: T.unknown(raw), tone: "tone-warn", isKnown: false };
  }

  function resolveBannerMeta(pillKey, pillLabel) {
    if (pillKey === null || pillKey === undefined || (typeof pillKey === "string" && pillKey.trim() === "")) {
      return { symbol: "?", label: pillLabel || T.unknown_not_provided, tone: "tone-warn", isKnown: false };
    }
    const raw = String(pillKey);
    const key = raw.toLowerCase();
    if (Object.hasOwn(STATUS_META, key)) {
      const meta = STATUS_META[key];
      return { symbol: meta.symbol, label: pillLabel || meta.label, tone: meta.tone, isKnown: true };
    }
    if (Object.hasOwn(ABSENCE_META, raw)) {
      const meta = ABSENCE_META[raw];
      return { symbol: meta.symbol, label: pillLabel || meta.label, tone: meta.tone, isKnown: true };
    }
    if (Object.hasOwn(BANNER_EXTRA_META, key)) {
      const meta = BANNER_EXTRA_META[key];
      return { symbol: meta.symbol, label: pillLabel || meta.label, tone: meta.tone, isKnown: true };
    }
    return { symbol: "?", label: pillLabel || T.unknown(raw), tone: "tone-warn", isKnown: false };
  }

  function resolveLiveAbsence(data) {
    const stateVal = typeof data?.state === "string" && data.state.trim() ? data.state : "uncertain";
    const runAbsence = typeof data?.run?.absence === "string" && data.run.absence.trim() ? data.run.absence : null;
    if (runAbsence) return runAbsence;
    const graphAbsence = typeof data?.graph?.absence === "string" && data.graph.absence.trim() ? data.graph.absence : null;
    if (graphAbsence) return graphAbsence;
    const topAbsence = typeof data?.absence === "string" && data.absence.trim() ? data.absence : null;
    if (topAbsence) return topAbsence;
    if (stateVal === "uncertain" || data?.graph?.evidence === "unavailable" || data?.evidence === "unavailable") {
      return "evidence unavailable";
    }
    return "evidence unavailable";
  }

  function resolveLiveRunIdentityAbsence(data) {
    if (isAbsenceObject(data?.run)) {
      return {
        absence: data.run.absence,
        explanation: typeof data.run.explanation === "string" ? data.run.explanation : undefined,
      };
    }
    const absence = resolveLiveAbsence(data);
    const defaultExplanation = absence === "evidence unavailable"
      ? T.run_identity_evidence_is_unavailable
      : absence === "not applicable"
        ? T.no_released_run_applies
        : T.no_active_or_retained_run_identity;
    return {
      absence,
      explanation: (typeof data?.run?.explanation === "string" && data.run.explanation)
        || (typeof data?.graph?.explanation === "string" && data.graph.explanation)
        || defaultExplanation,
    };
  }

  function resolveLiveBoundVersionAbsence(data) {
    if (isAbsenceObject(data?.run?.bound_version)) {
      return {
        absence: data.run.bound_version.absence,
        explanation: typeof data.run.bound_version.explanation === "string" ? data.run.bound_version.explanation : undefined,
      };
    }
    if (isAbsenceObject(data?.graph?.bound_version)) {
      return {
        absence: data.graph.bound_version.absence,
        explanation: typeof data.graph.bound_version.explanation === "string" ? data.graph.bound_version.explanation : undefined,
      };
    }
    const absence = resolveLiveAbsence(data);
    const defaultExplanation = absence === "evidence unavailable"
      ? T.bound_version_evidence_is_unavailable
      : absence === "not applicable"
        ? T.no_released_run_is_mounted
        : T.no_bound_version_is_recorded;
    return {
      absence,
      explanation: (typeof data?.run?.explanation === "string" && data.run.explanation)
        || (typeof data?.graph?.explanation === "string" && data.graph.explanation)
        || defaultExplanation,
    };
  }

  function encodeDomIdPart(raw) {
    let encoded = "";
    for (const ch of raw) {
      if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "-") {
        encoded += ch;
      } else {
        encoded += `_${ch.codePointAt(0).toString(16)}_`;
      }
    }
    return encoded;
  }

  function safeNodeDomId(anchor, nodeId) {
    if (typeof anchor === "string" && anchor.length > 0) {
      return `n-a-${encodeDomIdPart(anchor)}`;
    }
    if (typeof nodeId === "string" && nodeId.length > 0) {
      return `n-i-${encodeDomIdPart(nodeId)}`;
    }
    return "n-u-_";
  }

  function matchesSelectedFactory(data, selectedFactoryId) {
    return Boolean(
      selectedFactoryId
      && data
      && typeof data === "object"
      && typeof data.factory_id === "string"
      && data.factory_id === selectedFactoryId
    );
  }

  function outputApiUrl(factoryId, nodeId) {
    if (typeof factoryId !== "string" || !VALID_ID.test(factoryId)) return null;
    if (typeof nodeId !== "string" || !VALID_ID.test(nodeId)) return null;
    return `/api/factories/${encodeURIComponent(factoryId)}/output?node=${encodeURIComponent(nodeId)}`;
  }

  function matchesSelectedOutputTarget(data, selectedFactoryId, selectedNodeId) {
    return Boolean(
      matchesSelectedFactory(data, selectedFactoryId)
      && typeof selectedNodeId === "string"
      && selectedNodeId.length > 0
      && typeof data.node_id === "string"
      && data.node_id === selectedNodeId
    );
  }

  function resolveStopStateValue(stop) {
    if (isAbsenceObject(stop)) {
      return { kind: "absence", value: stop };
    }
    if (stop && typeof stop === "object") {
      if (typeof stop.state === "string" && stop.state.trim()) {
        return { kind: "status", value: stop.state };
      }
      if (typeof stop.stopped === "boolean") {
        return { kind: "status", value: stop.stopped ? "stopped" : "active" };
      }
    }
    return { kind: "status", value: undefined };
  }

  function resolveInspectOverallEvidence(data) {
    if (data && typeof data === "object" && typeof data.evidence === "string" && data.evidence.trim()) {
      return data.evidence;
    }
    return undefined;
  }

  function resolveBooleanVerification(uncertain) {
    if (typeof uncertain === "boolean") {
      return uncertain
        ? { status: "uncertain", label: T.uncertain }
        : { status: "available", label: T.verified };
    }
    return { status: undefined, label: undefined };
  }

  function resolveSnapshotEvidence(data) {
    if (data && typeof data === "object" && typeof data.evidence === "string" && data.evidence.trim()) {
      return data.evidence === "unavailable" ? "unavailable" : data.evidence;
    }
    return undefined;
  }

  function resolveSidebarManagementLabel(management) {
    if (management === "managed") return T.managed;
    if (management === "unmanaged") return T.unmanaged;
    if (typeof management === "string" && management.trim()) return T.unknown_2(management);
    return T.unknown_not_provided_2;
  }

  function resolveRestoredFromDisplay(restoredFrom) {
    if (isAbsenceObject(restoredFrom)) {
      return { kind: "absence", value: restoredFrom };
    }
    if (restoredFrom && typeof restoredFrom === "object") {
      const text = (typeof restoredFrom.explanation === "string" && restoredFrom.explanation)
        || (typeof restoredFrom.version === "string" && restoredFrom.version);
      if (text) return { kind: "text", text };
    }
    return {
      kind: "absence",
      value: { absence: "evidence unavailable", explanation: T.restore_provenance_was_not_provided },
    };
  }

  function resolveBlockingHoldDisplay(blockingHold) {
    if (isAbsenceObject(blockingHold)) {
      return { kind: "absence", value: blockingHold };
    }
    if (blockingHold && typeof blockingHold === "object" && typeof blockingHold.explanation === "string" && blockingHold.explanation) {
      return { kind: "text", text: blockingHold.explanation };
    }
    return {
      kind: "absence",
      value: { absence: "evidence unavailable", explanation: T.blocking_hold_details_were_not_provide },
    };
  }

  function resolveHeadEligibility(head) {
    const eligibleKnown = typeof head?.eligible === "boolean";
    const eligibleStatus = eligibleKnown ? (head.eligible ? "available" : "blocked") : undefined;
    const eligibleLabel = eligibleKnown ? (head.eligible ? T.eligible : T.not_eligible) : undefined;
    let blockingKind = "status";
    let blockingStatus;
    let blockingLabel;
    let blockingText = null;
    if (typeof head?.blocking_kind === "string" && head.blocking_kind.trim()) {
      blockingStatus = head.blocking_kind === "empty" ? "idle" : "blocked";
      blockingLabel = head.blocking_kind;
    } else if (head?.eligible === true) {
      blockingKind = "text";
      blockingText = T.none;
    } else {
      blockingStatus = undefined;
      blockingLabel = undefined;
    }
    return { eligibleStatus, eligibleLabel, blockingKind, blockingStatus, blockingLabel, blockingText };
  }

  function resolveEmptyCollectionBanner(data, evidence, noRecordsText) {
    const absence = typeof data?.absence === "string" && data.absence.trim() ? data.absence.trim() : null;
    const exp = typeof data?.explanation === "string" && data.explanation.trim() ? data.explanation : null;
    if (absence) {
      const defaultText = absence === "no records"
        ? (noRecordsText || T.no_records)
        : (absence === "not applicable" ? T.not_applicable : T.evidence_unavailable_2);
      return Object.freeze({ pillKey: absence, reason: exp || defaultText });
    }
    if (evidence === "unavailable" || data?.evidence === "unavailable") {
      return Object.freeze({ pillKey: "evidence unavailable", reason: exp || T.evidence_unavailable_2 });
    }
    return Object.freeze({ pillKey: undefined, reason: exp || T.unknown_not_provided });
  }

  function resolveLiveGraphBanner(data, stateVal) {
    const graph = data?.graph && typeof data.graph === "object" ? data.graph : null;
    const effectiveState = typeof stateVal === "string" && stateVal.trim() ? stateVal : "uncertain";
    if (graph) {
      const abs = typeof graph.absence === "string" && graph.absence.trim() ? graph.absence.trim() : null;
      const exp = typeof graph.explanation === "string" && graph.explanation.trim() ? graph.explanation : null;
      if (abs) {
        const defaultExp = abs === "no records"
          ? T.no_records
          : (abs === "not applicable" ? T.run_graph_is_not_applicable : T.run_graph_evidence_is_unavailable);
        return Object.freeze({ pillKey: abs, reason: exp || defaultExp });
      }
      if (graph.evidence === "unavailable" || effectiveState === "uncertain" || data?.evidence === "unavailable") {
        return Object.freeze({ pillKey: "evidence unavailable", reason: exp || T.run_graph_evidence_is_unavailable });
      }
      return Object.freeze({ pillKey: undefined, reason: exp || T.unknown_not_provided });
    }
    const topReason = typeof data?.reason === "string" && data.reason.trim() ? data.reason : null;
    if (effectiveState === "uncertain" || data?.evidence === "unavailable") {
      return Object.freeze({ pillKey: "evidence unavailable", reason: topReason || T.run_graph_evidence_is_unavailable });
    }
    if (typeof data?.absence === "string" && data.absence.trim()) {
      return Object.freeze({ pillKey: data.absence.trim(), reason: topReason || T.unknown_not_provided });
    }
    return Object.freeze({ pillKey: undefined, reason: T.unknown_not_provided });
  }

  function resolveUnexpectedReceiptBanner(data) {
    const exp = typeof data?.explanation === "string" && data.explanation.trim() ? data.explanation : null;
    if (data && isAbsenceObject(data)) {
      return Object.freeze({ pillKey: data.absence, reason: exp || T.receipt_evidence_is_unavailable });
    }
    if (data && data.evidence === "unavailable") {
      return Object.freeze({ pillKey: "evidence unavailable", reason: exp || T.receipt_evidence_is_unavailable });
    }
    return Object.freeze({ pillKey: undefined, reason: exp || T.unknown_not_provided });
  }

  function hasVerifiedRunIdentity(data) {
    const run = data && typeof data === "object" ? data.run : null;
    return Boolean(run && !isAbsenceObject(run) && typeof run === "object" && typeof run.run_id === "string" && run.run_id.trim());
  }

  function getLiveRunKey(data) {
    if (!hasVerifiedRunIdentity(data)) return null;
    const run = data.run;
    const attempt = typeof run.attempt_id === "string" ? run.attempt_id : "";
    const bv = typeof run.bound_version === "string" ? run.bound_version : "";
    return `${run.run_id}\u0000${attempt}\u0000${bv}`;
  }

  function hasRenderableGraph(data) {
    return Boolean(
      data
      && typeof data === "object"
      && data.graph
      && typeof data.graph === "object"
      && data.graph.evidence === "available"
      && Array.isArray(data.graph.nodes)
      && data.graph.nodes.length > 0,
    );
  }

  function mergeRetainedEndedSnapshot(prevSnapshot, nextSnapshot) {
    const nextState = typeof nextSnapshot.state === "string" ? nextSnapshot.state.trim() : "";
    const hasBlocker = nextSnapshot.launch_blocker && typeof nextSnapshot.launch_blocker === "object";
    const merged = {
      ...prevSnapshot,
      checked_at: nextSnapshot.checked_at ?? prevSnapshot.checked_at,
      current_version: nextSnapshot.current_version ?? prevSnapshot.current_version,
      head_status: nextSnapshot.head_status !== undefined ? nextSnapshot.head_status : prevSnapshot.head_status,
    };
    if (nextState === "blocked") {
      merged.launch_blocker = hasBlocker
        ? nextSnapshot.launch_blocker
        : {
          kind: nextSnapshot.head_status?.blocker?.kind || "blocked",
          explanation: typeof nextSnapshot.reason === "string" && nextSnapshot.reason
            ? nextSnapshot.reason
            : T.next_launch_is_blocked,
        };
    } else if (hasBlocker) {
      merged.launch_blocker = nextSnapshot.launch_blocker;
    } else if (nextSnapshot.head_status !== undefined) {
      delete merged.launch_blocker;
    }
    return merged;
  }

  function classifyLiveTransition(prevSnapshot, nextSnapshot) {
    if (!nextSnapshot || typeof nextSnapshot !== "object") {
      return Object.freeze({ mode: "replace", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
    }
    if (!prevSnapshot || typeof prevSnapshot !== "object" || prevSnapshot.factory_id !== nextSnapshot.factory_id) {
      return Object.freeze({ mode: "replace", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
    }
    const nextState = typeof nextSnapshot.state === "string" ? nextSnapshot.state.trim() : "";
    const prevState = typeof prevSnapshot.state === "string" ? prevSnapshot.state.trim() : "";
    const prevRunKey = getLiveRunKey(prevSnapshot);
    const nextRunKey = getLiveRunKey(nextSnapshot);

    if (nextState === "uncertain" || nextSnapshot.graph?.evidence === "unavailable") {
      if (prevState === "uncertain" && prevRunKey === null && nextRunKey === null && !hasRenderableGraph(prevSnapshot) && !hasRenderableGraph(nextSnapshot)) {
        return Object.freeze({ mode: "patch-summary", effectiveSnapshot: nextSnapshot, resetGraphState: false, clearSelection: false });
      }
      return Object.freeze({ mode: "replace", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
    }

    if (nextState === "deleted") {
      if (prevState === "deleted" && prevRunKey === null && nextRunKey === null && !hasRenderableGraph(prevSnapshot) && !hasRenderableGraph(nextSnapshot)) {
        return Object.freeze({ mode: "patch-summary", effectiveSnapshot: nextSnapshot, resetGraphState: false, clearSelection: false });
      }
      return Object.freeze({ mode: "replace", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
    }

    if (prevState === "ended" && prevRunKey !== null && nextRunKey === null) {
      const merged = mergeRetainedEndedSnapshot(prevSnapshot, nextSnapshot);
      return Object.freeze({
        mode: hasRenderableGraph(prevSnapshot) ? "patch-graph" : "patch-summary",
        effectiveSnapshot: merged,
        resetGraphState: false,
        clearSelection: false,
      });
    }

    if (prevRunKey !== null && nextRunKey !== null) {
      if (prevRunKey === nextRunKey) {
        const bothGraph = hasRenderableGraph(prevSnapshot) && hasRenderableGraph(nextSnapshot);
        return Object.freeze({
          mode: bothGraph ? "patch-graph" : "patch-summary",
          effectiveSnapshot: nextSnapshot,
          resetGraphState: false,
          clearSelection: false,
        });
      }
      return Object.freeze({ mode: "next-run", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
    }

    if (prevRunKey === null && nextRunKey !== null) {
      return Object.freeze({ mode: "next-run", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
    }

    if (prevRunKey === null && nextRunKey === null) {
      return Object.freeze({ mode: "patch-summary", effectiveSnapshot: nextSnapshot, resetGraphState: false, clearSelection: false });
    }

    return Object.freeze({ mode: "replace", effectiveSnapshot: nextSnapshot, resetGraphState: true, clearSelection: true });
  }

  function createLiveSessionState(factoryId) {
    return Object.freeze({
      factoryId: typeof factoryId === "string" ? factoryId : "",
      lastGood: null,
      stale: null,
      error: null,
    });
  }

  function reduceLiveFetchOutcome(session, outcome) {
    if (!session || !session.factoryId) {
      return Object.freeze({ session: createLiveSessionState(""), transition: null });
    }
    if (outcome && outcome.kind === "success") {
      if (!matchesSelectedFactory(outcome.data, session.factoryId)) {
        const got = outcome.data && typeof outcome.data === "object" && typeof outcome.data.factory_id === "string"
          ? outcome.data.factory_id
          : T.missing_2;
        const reason = T.response_did_not_match_the_selected_fa;
        const detail = T.expected_factory_but_received(session.factoryId, got);
        if (session.lastGood) {
          return Object.freeze({
            session: Object.freeze({
              factoryId: session.factoryId,
              lastGood: session.lastGood,
              stale: Object.freeze({
                reason,
                detail,
                status: null,
                timedOut: false,
                failedAt: outcome.receivedAt ?? null,
                lastCheckedAt: session.lastGood.checked_at ?? null,
              }),
              error: null,
            }),
            transition: null,
          });
        }
        return Object.freeze({
          session: Object.freeze({
            factoryId: session.factoryId,
            lastGood: null,
            stale: null,
            error: Object.freeze({ status: null, title: reason, detail }),
          }),
          transition: null,
        });
      }
      const transition = classifyLiveTransition(session.lastGood, outcome.data);
      return Object.freeze({
        session: Object.freeze({
          factoryId: session.factoryId,
          lastGood: transition.effectiveSnapshot,
          stale: null,
          error: null,
        }),
        transition,
      });
    }

    const status = outcome?.status ?? null;
    if (status === 404) {
      return Object.freeze({
        session: Object.freeze({
          factoryId: session.factoryId,
          lastGood: null,
          stale: null,
          error: Object.freeze({
            status: 404,
            title: outcome?.message || T.factory_not_found,
            detail: outcome?.detail || "",
          }),
        }),
        transition: Object.freeze({ mode: "error", resetGraphState: true, clearSelection: true }),
      });
    }

    const reason = outcome?.message || T.refresh_failed;
    const detail = outcome?.detail || "";
    if (session.lastGood) {
      return Object.freeze({
        session: Object.freeze({
          factoryId: session.factoryId,
          lastGood: session.lastGood,
          stale: Object.freeze({
            reason,
            detail,
            status,
            timedOut: Boolean(outcome?.timedOut),
            failedAt: outcome?.receivedAt ?? null,
            lastCheckedAt: session.lastGood.checked_at ?? null,
          }),
          error: null,
        }),
        transition: null,
      });
    }
    return Object.freeze({
      session: Object.freeze({
        factoryId: session.factoryId,
        lastGood: null,
        stale: null,
        error: Object.freeze({
          status,
          title: reason || T.snapshot_request_failed,
          detail: detail || T.unable_to_fetch_snapshot_evidence_from,
        }),
      }),
      transition: null,
    });
  }

  function computeNextPollAction(pollState, event) {
    const activeView = event && event.activeView !== undefined ? event.activeView : pollState?.activeView;
    const selectedFactoryId = event && event.selectedFactoryId !== undefined ? event.selectedFactoryId : pollState?.selectedFactoryId;
    const hidden = event && event.hidden !== undefined ? Boolean(event.hidden) : Boolean(pollState?.hidden);
    const inFlight = Boolean(pollState?.inFlight);
    const hasPendingTimer = Boolean(pollState?.hasPendingTimer);
    /* The factories list poll (sidebar dots and cards) runs on every view while the page is visible. */
    const isList = pollState?.scope === "list";
    const interval = isList ? LIST_POLL_INTERVAL_MS : LIVE_POLL_INTERVAL_MS;
    const eligible = isList ? !hidden : (activeView === "graph" || activeView === "overview") && typeof selectedFactoryId === "string" && selectedFactoryId.length > 0 && !hidden;
    const type = event && typeof event.type === "string" ? event.type : "";

    if (type === "visibility-change") {
      if (hidden || !eligible) {
        return Object.freeze({ action: "cancel-timer" });
      }
      if (inFlight) {
        return Object.freeze({ action: "noop" });
      }
      return Object.freeze({ action: "fetch-now", cancelTimer: true });
    }

    if (type === "timer-fired") {
      if (!eligible) {
        return Object.freeze({ action: "cancel-timer" });
      }
      if (inFlight) {
        return Object.freeze({ action: "schedule-timer", delayMs: interval, skippedInFlight: true });
      }
      return Object.freeze({ action: "fetch-now", cancelTimer: false });
    }

    if (type === "fetch-finished" || type === "sync") {
      if (!eligible || event?.errorStatus === 404 || pollState?.errorStatus === 404) {
        return Object.freeze({ action: "cancel-timer" });
      }
      if (!hasPendingTimer) {
        return Object.freeze({ action: "schedule-timer", delayMs: interval, skippedInFlight: false });
      }
      return Object.freeze({ action: "noop" });
    }

    return Object.freeze({ action: "noop" });
  }

  function planKeyedDiff(prevKeys, nextItems, keyFn) {
    const prevList = Array.isArray(prevKeys) ? prevKeys : [];
    const nextList = Array.isArray(nextItems) ? nextItems : [];
    const nextEntries = nextList.map((item, idx) => ({ key: String(keyFn(item, idx)), item, nextIndex: idx }));
    const nextKeySet = new Set(nextEntries.map((e) => e.key));
    const prevIndexByKey = new Map();
    prevList.forEach((k, idx) => { prevIndexByKey.set(k, idx); });

    const removedKeys = prevList.filter((k) => !nextKeySet.has(k));
    const kept = [];
    const added = [];
    let lastPrevIdx = -1;
    let keptOrderChanged = false;
    let seenAdded = false;
    let insertedBetweenKept = false;

    for (const entry of nextEntries) {
      if (prevIndexByKey.has(entry.key)) {
        const prevIndex = prevIndexByKey.get(entry.key);
        if (prevIndex < lastPrevIdx) keptOrderChanged = true;
        if (seenAdded) insertedBetweenKept = true;
        lastPrevIdx = prevIndex;
        kept.push({ key: entry.key, item: entry.item, prevIndex, nextIndex: entry.nextIndex });
      } else {
        seenAdded = true;
        added.push({ key: entry.key, item: entry.item, nextIndex: entry.nextIndex });
      }
    }

    return {
      removedKeys,
      kept,
      added,
      orderChanged: keptOrderChanged || insertedBetweenKept,
    };
  }

  function extractNodeOutputState(node) {
    if (!node || typeof node !== "object") return null;
    const att = node.current_attempt && typeof node.current_attempt === "object" ? node.current_attempt : null;
    const rawStatus = typeof att?.status === "string" && att.status.trim()
      ? att.status.trim().toLowerCase()
      : (typeof node.status === "string" && node.status.trim() ? node.status.trim().toLowerCase() : "");
    const rawAttemptNum = typeof att?.attempt_number === "number" && Number.isFinite(att.attempt_number)
      ? att.attempt_number
      : (typeof att?.loop?.attempt === "number" && Number.isFinite(att.loop.attempt) ? att.loop.attempt : null);
    let attemptIdKey = null;
    if (typeof att?.attempt_id === "string" && att.attempt_id) {
      attemptIdKey = `id:${att.attempt_id}`;
    } else if (isAbsenceObject(att?.attempt_id)) {
      attemptIdKey = `absence:${att.attempt_id.absence}`;
    } else if (typeof node.attempt_id === "string" && node.attempt_id) {
      attemptIdKey = `id:${node.attempt_id}`;
    }
    const completedAt = typeof att?.completed_at === "string" && att.completed_at ? att.completed_at : "";
    const resultStatus = typeof att?.result_status === "string" && att.result_status ? att.result_status : "";
    const parked = Boolean(node.parked || att?.loop?.parked);
    return {
      id: typeof node.id === "string" ? node.id : "",
      status: rawStatus,
      parked,
      attemptNumber: rawAttemptNum,
      attemptIdKey,
      completedAt,
      resultStatus,
      isFinished: FINISHED_OUTPUT_STATUSES.has(rawStatus) || parked || Boolean(completedAt) || Boolean(resultStatus),
    };
  }

  function shouldRefetchNodeOutput(prevNode, nextNode, options) {
    const next = extractNodeOutputState(nextNode);
    if (!next) return false;
    const prevFactoryId = options && typeof options.prevFactoryId === "string" ? options.prevFactoryId : "";
    const nextFactoryId = options && typeof options.nextFactoryId === "string" ? options.nextFactoryId : "";
    if (prevFactoryId !== nextFactoryId) return true;
    const prev = extractNodeOutputState(prevNode);
    if (!prev) return true;
    if (prev.id !== next.id) return true;
    if (next.attemptNumber !== prev.attemptNumber) return true;
    if (next.attemptIdKey !== prev.attemptIdKey) return true;
    if (next.completedAt && next.completedAt !== prev.completedAt) return true;
    if (next.resultStatus && next.resultStatus !== prev.resultStatus) return true;
    if (next.parked && !prev.parked) return true;
    if (next.isFinished && next.status !== prev.status) return true;
    return false;
  }

  function resolveFinishedOutputAnnouncement(nodeId, data, nodeSnapshot) {
    if (typeof nodeId !== "string" || !nodeId) return "";
    const nodeOut = extractNodeOutputState(nodeSnapshot);
    const attempts = Array.isArray(data?.attempts)
      ? data.attempts.filter((a) => a && typeof a === "object")
      : (data?.latest_attempt && typeof data.latest_attempt === "object" ? [data.latest_attempt] : []);
    const newest = attempts[0] || null;
    const newestStatus = typeof newest?.status === "string" && newest.status.trim()
      ? newest.status.trim().toLowerCase()
      : "";
    const attemptCompletedAt = typeof newest?.completed_at === "string" && newest.completed_at ? newest.completed_at : "";
    const isFinished = newest
      ? (FINISHED_OUTPUT_STATUSES.has(newestStatus) || Boolean(attemptCompletedAt) || (Boolean(nodeOut?.isFinished) && newestStatus !== "running"))
      : Boolean(nodeOut?.isFinished);
    if (!isFinished) return "";
    const attemptNumber = typeof newest?.attempt_number === "number" && Number.isFinite(newest.attempt_number)
      ? newest.attempt_number
      : (nodeOut?.attemptNumber ?? null);
    const rawStatus = newestStatus || nodeOut?.status || "";
    const overrideLabel = (typeof newest?.status_text === "string" && newest.status_text.trim())
      ? newest.status_text.trim()
      : (!newestStatus && typeof nodeSnapshot?.status_text === "string" && nodeSnapshot.status_text.trim()
        ? nodeSnapshot.status_text.trim()
        : undefined);
    const statusLabel = resolveStatusMeta(rawStatus, overrideLabel).label;
    return attemptNumber !== null
      ? T.attempt_of_node_finished(attemptNumber, nodeId, statusLabel)
      : T.attempt_of_node_finished_2(nodeId, statusLabel);
  }

  /* ---------- Overview: progress, elapsed time and queue timeline (pure, driven by the live snapshot and queue entries) ---------- */

  const FINISHED_NODE_STATES = freezeSet(["succeeded", "partial", "failed", "blocked", "cancelled", "skipped"]);

  function parseTimeMs(value) {
    if (typeof value !== "string" || !value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }

  function nodeAttempt(node) {
    return node && typeof node.current_attempt === "object" && node.current_attempt ? node.current_attempt : {};
  }

  /* A node re-run by a review loop (or retried) reports attempt 2 or more; the first attempt shows no revision. */
  function nodeRevision(node) {
    const att = nodeAttempt(node);
    const loopAttempt = att.loop && Number.isInteger(att.loop.attempt) ? att.loop.attempt : 0;
    const attemptNumber = Number.isInteger(att.attempt_number) ? att.attempt_number : 0;
    const revision = loopAttempt > 1 ? loopAttempt : attemptNumber;
    return revision > 1 ? revision : 0;
  }

  function stepStateKey(node) {
    const status = typeof node?.status === "string" ? node.status : "";
    if (status === "waiting" && nodeAttempt(node).waiting_for_human_since) return "waitingForYou";
    return Object.hasOwn(STEP_META, status) ? status : "unknown";
  }

  /* Progress of a run: finished steps over the steps of its bound-version graph. Skipped steps count as finished, a failed
     step is terminal so it counts too, and child nodes roll up into their parent's subtree. `priorFinished` is the set of step
     ids the caller has already seen finished for this run, so a review-loop re-run never lowers the count. */
  function summarizeRunProgress(data, priorFinished, priorStartMs, priorElapsedMs) {
    if (!hasRenderableGraph(data)) return null;
    const nodes = data.graph.nodes.filter((n) => n && typeof n === "object" && typeof n.id === "string");
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const parentOf = (n) => (typeof n.parent_node_id === "string" && n.parent_node_id !== n.id && byId.has(n.parent_node_id) ? n.parent_node_id : null);
    const children = new Map();
    for (const n of nodes) {
      const parent = parentOf(n);
      if (parent) children.set(parent, [...(children.get(parent) || []), n]);
    }
    const subtreeOf = (rootNode) => {
      const result = [];
      const seen = new Set();
      const stack = [rootNode];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current || seen.has(current.id)) continue;
        seen.add(current.id);
        result.push(current);
        const kids = children.get(current.id);
        if (kids) {
          for (let i = kids.length - 1; i >= 0; i -= 1) {
            if (!seen.has(kids[i].id)) stack.push(kids[i]);
          }
        }
      }
      return result;
    };
    const checkedMs = parseTimeMs(data.checked_at);
    const prior = priorFinished instanceof Set ? priorFinished : new Set();
    const finishedIds = new Set(prior);
    const steps = [];
    for (const n of nodes) {
      if (parentOf(n)) continue;
      const subtree = subtreeOf(n);
      const subFinished = subtree.filter((m) => FINISHED_NODE_STATES.has(m.status)).length;
      const own = stepStateKey(n);
      const allDone = subFinished === subtree.length;
      /* A parent whose own attempt ended while children are still unfinished is still running. */
      const stateKey = FINISHED_NODE_STATES.has(n.status) && !allDone ? "running" : own;
      const revision = nodeRevision(n);
      if (allDone || revision > 1) finishedIds.add(n.id);
      const att = nodeAttempt(n);
      const startMs = parseTimeMs(att.started_at);
      const completedMs = parseTimeMs(att.completed_at);
      const endMs = completedMs !== null ? completedMs : (n.status === "running" ? checkedMs : null);
      steps.push({
        id: n.id,
        stateKey,
        revision,
        finishedNow: allDone,
        durationMs: startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null,
        subtree: subtree.length > 1 ? { finished: subFinished, total: subtree.length } : null,
      });
    }
    const total = steps.length;
    if (total === 0) return null;
    const complete = steps.every((st) => st.finishedNow);
    /* A step counted as finished only because an earlier attempt finished never fills the bar while work is still running. */
    const finished = complete ? total : Math.min(steps.filter((st) => finishedIds.has(st.id)).length, Math.max(0, total - 1));
    const allMs = nodes.flatMap((n) => [parseTimeMs(nodeAttempt(n).started_at)]).filter((v) => v !== null);
    /* The run's own start when the snapshot carries it; otherwise the earliest node start seen so far, which a re-run never moves forward. */
    const runStartMs = parseTimeMs(data.run && data.run.started_at);
    const seenStarts = [...allMs, ...(typeof priorStartMs === "number" ? [priorStartMs] : [])];
    const startMs = runStartMs !== null ? runStartMs : (seenStarts.length ? Math.min(...seenStarts) : null);
    let endMs = checkedMs;
    const isEnded = complete || data.state === "ended";
    if (isEnded) {
      const ends = nodes.flatMap((n) => [parseTimeMs(nodeAttempt(n).completed_at)]).filter((v) => v !== null);
      endMs = ends.length ? Math.max(...ends) : null;
    }
    const rawElapsedMs = startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : null;
    const priorElapsed = typeof priorElapsedMs === "number" && Number.isFinite(priorElapsedMs) && priorElapsedMs >= 0 ? priorElapsedMs : null;
    const elapsedMs = isEnded
      ? rawElapsedMs
      : (rawElapsedMs !== null ? (priorElapsed !== null ? Math.max(rawElapsedMs, priorElapsed) : rawElapsedMs) : priorElapsed);
    const active = steps.map((st, index) => ({ ...st, number: index + 1 })).filter((st) => ["running", "waiting", "waitingForYou", "needs_attention"].includes(st.stateKey));
    return {
      total,
      finished,
      steps,
      active,
      finishedIds,
      startMs,
      complete,
      elapsedMs,
    };
  }

  function formatRunDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
    const totalSeconds = Math.round(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) return minutes ? T.clock_join(T.duration_hours(hours), T.duration_minutes(minutes)) : T.duration_hours(hours);
    if (minutes > 0) return seconds ? T.clock_join(T.duration_minutes(minutes), T.duration_seconds(seconds)) : T.duration_minutes(minutes);
    return T.duration_seconds(seconds);
  }

  /* "6h ago": the age of an instant relative to the snapshot's own check time (never the client's clock). */
  function formatAge(thenIso, nowIso) {
    const then = parseTimeMs(thenIso);
    const now = parseTimeMs(nowIso);
    if (then === null || now === null) return null;
    return T.overview_ago(formatRunDuration(Math.max(0, now - then)));
  }

  /* How long a node's current attempt took, from its recorded start and end. A running node has no end, so it is measured up to the snapshot's
     own check time (never the page's clock). `prior` remembers the largest elapsed time already shown per attempt, so elapsed time never runs
     backwards when a later snapshot carries an earlier check time. Anything not recorded, unparseable or contradictory is null: never a zero. */
  function summarizeNodeDuration(node, checkedAtIso, prior) {
    const att = nodeAttempt(node);
    const startMs = parseTimeMs(att.started_at);
    if (startMs === null) return null;
    const endMs = parseTimeMs(att.completed_at);
    if (endMs !== null) return endMs >= startMs ? { ms: endMs - startMs, running: false, key: null } : null;
    if (!node || node.status !== "running") return null;
    const nowMs = parseTimeMs(checkedAtIso);
    const attemptId = typeof att.attempt_id === "string" ? att.attempt_id : "";
    const key = `${node.id}\u0000${attemptId}\u0000${att.started_at}`;
    /* A snapshot time that is missing or not after the start (clock skew) keeps a value already shown rather than making it vanish. */
    if (nowMs === null || nowMs < startMs) {
      const shown = prior instanceof Map ? prior.get(key) : undefined;
      return typeof shown === "number" ? { ms: shown, running: true, key } : null;
    }
    let ms = nowMs - startMs;
    if (prior instanceof Map) {
      const last = prior.get(key);
      if (typeof last === "number" && last > ms) ms = last;
      prior.set(key, ms);
    }
    return { ms, running: true, key };
  }

  /* Whole seconds; a recorded run shorter than a second says so instead of showing a zero. */
  function formatNodeDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
    return ms < 1000 ? T.duration_under_a_second : formatRunDuration(ms);
  }

  const ONE_LINE_SUMMARY_LIMIT = 140;

  /* The first non-empty line of an Attempt output summary, whitespace collapsed and capped. */
  function oneLineSummary(value) {
    if (typeof value !== "string") return null;
    const line = value.split(/\r?\n/).map((part) => part.replace(/\s+/g, " ").trim()).find(Boolean);
    if (!line) return null;
    const chars = Array.from(line);
    return chars.length > ONE_LINE_SUMMARY_LIMIT ? `${chars.slice(0, ONE_LINE_SUMMARY_LIMIT).join("")}…` : line;
  }

  const FINISHED_DISPOSITIONS = freezeSet(["settled", "cleared", "discarded"]);

  /* Whether an admitted queue entry is finished. Uses the server-projected finality flag when present. */
  function isFinishedEntry(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (typeof entry.is_final === "boolean") return entry.is_final;
    return FINISHED_DISPOSITIONS.has(entry.disposition);
  }

  /* Splits the admitted inputs into what is still to run (queue order) and what finished (newest first). */
  function splitQueueEntries(entries) {
    const rows = Array.isArray(entries) ? entries.filter((e) => e && typeof e === "object") : [];
    const open = rows.filter((e) => !isFinishedEntry(e)).sort((a, b) => (a.queue_position ?? 0) - (b.queue_position ?? 0));
    const done = rows
      .filter(isFinishedEntry)
      .map((entry) => ({ entry, stamp: parseTimeMs(entry.finished_at) ?? parseTimeMs(entry.accepted_at) ?? 0, pos: entry.queue_position ?? 0 }))
      .sort((a, b) => b.stamp - a.stamp || b.pos - a.pos)
      .map((item) => item.entry);
    return { open, done };
  }

  /* ---------- Attention items (Overview) ---------- */

  /* A head held for a reason a person must clear. A head held by its own running run (factory_held) is ordinary busy time. */
  const ATTENTION_BLOCKING_KINDS = freezeSet(["unmanaged", "stopped", "checkout_held", "preflight", "compatibility", "ceiling"]);
  const ATTENTION_RESULT_WINDOW = 5;
  const ATTENTION_ITEM_CAP = 50;
  const ATTENTION_SCAN_CAP = 5000;
  const COMMAND_TOKEN = Object.freeze(/^[A-Za-z0-9._:-]{1,128}$/);

  function attentionText(value) {
    return typeof value === "string" && value ? value : null;
  }

  /* The state the page presents. A Deleted factory whose last run is retained is served as `ended` with `deleted: true`, so that run stays
     inspectable; the page still treats the factory as deleted. Uncertain evidence stays Uncertain. */
  function liveDisplayState(live) {
    const state = typeof live?.state === "string" && live.state.trim() ? live.state : "uncertain";
    return live?.deleted === true && state !== "uncertain" ? "deleted" : state;
  }

  /* The ordered Attention items for one factory, from the live snapshot and the queue read (which carries Inspect's attention items).
     Order: needs a person, then failures, then notices; each group keeps a fixed source order so a poll never reshuffles it. */
  function summarizeAttentionItems(live, queue) {
    if (live && liveDisplayState(live) === "deleted") return { deleted: true, readable: true, items: [] };
    const q = queue && typeof queue === "object" && Array.isArray(queue.entries) ? queue : null;
    const blocked = [];
    const requests = [];
    const proposals = [];
    const failedRuns = [];
    const results = [];
    const failureFor = (attemptId) => attemptId && live?.run?.attempt_id === attemptId
      ? attentionText(live.graph?.failure_cause) : undefined;
    const pendingRestarts = [];
    const restartSkipped = [];
    const restartExhausted = [];
    const reportNotices = [];
    const unconfirmedRequests = [];
    let unconfirmed = Boolean(live && live.state === "uncertain");
    if (q) {
      if (q.evidence === "unavailable" || q.evidence === "uncertain") unconfirmed = true;
      const head = q.head_status && typeof q.head_status === "object" ? q.head_status : null;
      const headEntry = q.entries.find((e) => e && typeof e === "object" && e.is_head);
      const headInput = attentionText(head && head.input_id);
      if (head && headInput) {
        const kind = attentionText(head.blocking_kind) || "";
        if (kind === "uncertain") unconfirmed = true;
        else if ((head.eligible === false && ATTENTION_BLOCKING_KINDS.has(kind)) || (headEntry && headEntry.disposition === "blocked" && kind !== "empty")) {
          blocked.push({
            key: `blocked:${headInput}`, tier: "person", source: "blocked", view: "work", blockingKind: kind,
            reference: attentionText(head.reference), linkReference: attentionText(head.reference), inputId: headInput, reason: attentionText(head.explanation),
          });
        }
      }
      const split = splitQueueEntries(q.entries);
      const recent = new Set(split.done.slice(0, ATTENTION_RESULT_WINDOW).map((e) => e.input_id));
      const entryByInput = new Map(q.entries.filter((e) => e && typeof e === "object").map((e) => [e.input_id, e]));
      /* Inspect reports a failed run for every settled failure, forever. A finished input stays listed only while it is among the most recent results;
         a cleared or discarded input has been dealt with. An item with no matching input is kept (conservative). */
      const stillRelevant = (inputId) => {
        const entry = inputId ? entryByInput.get(inputId) : null;
        if (!entry) return true;
        if (entry.disposition === "cleared" || entry.disposition === "discarded") return false;
        if (entry.disposition === "settled" && !isFinishedEntry(entry)) return false;
        if (isFinishedEntry(entry)) return recent.has(inputId);
        return true;
      };
      const factoryId = attentionText(q.factory_id) || attentionText(live && live.factory_id);
      const safeToken = (value) => (typeof value === "string" && COMMAND_TOKEN.test(value) ? value : null);
      const safeRetryCommand = (item, ids) => {
        if (item.retry_eligible !== true) return undefined;
        const fid = typeof factoryId === "string" && VALID_ID.test(factoryId) ? factoryId : null;
        const inputId = safeToken(ids.inputId);
        const attemptId = safeToken(ids.attemptId);
        if (!fid || !inputId || !attemptId) return undefined;
        return `pi-factory retry ${fid} ${inputId} ${attemptId}`;
      };
      if (isAbsenceObject(q.attention) && q.attention.absence === "evidence unavailable") unconfirmed = true;
      const rawItems = q.attention && Array.isArray(q.attention.items) ? q.attention.items : [];
      /* Classify and window every item first; only the displayed list is capped, so a fresh item is never cut off behind old ones. */
      const items = rawItems.slice(0, ATTENTION_SCAN_CAP);
      items.forEach((item, index) => {
        if (!item || typeof item !== "object") return;
        const ids = { inputId: attentionText(item.input_id), attemptId: attentionText(item.attempt_id), requestId: attentionText(item.request_id), proposalId: attentionText(item.proposal_id) };
        const requestState = item.request_state === "awaiting_consumption" || item.request_state === "uncertain" ? item.request_state : "awaiting_answer";
        if (item.kind === "intervention") {
          if (requestState !== "awaiting_answer") unconfirmedRequests.push({ key: `request:${ids.requestId || index}`, tier: "notice", source: "request", view: "needs-you", requestState, ...ids });
          else requests.push({ key: `request:${ids.requestId || index}`, tier: "person", source: "request", view: "needs-you", requestState, ...ids });
        }
        else if (item.kind === "constraint_proposal") proposals.push({ key: `proposal:${ids.proposalId || index}`, tier: "person", source: "proposal", view: "needs-you", ...ids });
        else if (item.kind === "pending_restart") {
          const retryCommand = safeRetryCommand(item, ids);
          pendingRestarts.push({
            key: `restart:${attentionText(item.restart_id) || ids.inputId || index}`,
            tier: "notice",
            source: "pending_restart",
            view: "work",
            linkReference: attentionText(entryByInput.get(ids.inputId)?.reference),
            reason: attentionText(item.reason),
            restartSeq: typeof item.restart_seq === "number" ? item.restart_seq : null,
            maxRestarts: typeof item.max_restarts === "number" ? item.max_restarts : null,
            remainingRestarts: typeof item.remaining_restarts === "number" ? item.remaining_restarts : null,
            trigger: attentionText(item.trigger),
            stopped: Boolean(item.stopped),
            ...(retryCommand ? { retryCommand } : {}),
            ...ids,
          });
        }
        else if (item.kind === "restart_skipped") {
          if (stillRelevant(ids.inputId)) {
            const entry = entryByInput.get(ids.inputId);
            const retryCommand = safeRetryCommand(item, ids);
            restartSkipped.push({
              key: `restart_skipped:${ids.attemptId || ids.inputId || index}`,
              tier: "notice",
              source: "restart_skipped",
              view: "work",
              reference: attentionText(entry?.reference),
              linkReference: attentionText(entry?.reference),
              reason: attentionText(item.reason),
              skipAction: item.skip_action === "retry" ? "retry" : "receipt",
              ...(retryCommand ? { retryCommand } : {}),
              ...ids,
            });
          }
        }
        else if (item.kind === "restart_exhausted") {
          if (stillRelevant(ids.inputId)) {
            const entry = entryByInput.get(ids.inputId);
            const retryCommand = safeRetryCommand(item, ids);
            restartExhausted.push({
              key: `restart_exhausted:${ids.attemptId || ids.inputId || index}`,
              tier: "notice",
              source: "restart_exhausted",
              view: "work",
              reference: attentionText(entry?.reference),
              linkReference: attentionText(entry?.reference),
              reason: attentionText(item.reason),
              usedRestarts: typeof item.used_restarts === "number" ? item.used_restarts : null,
              maxRestarts: typeof item.max_restarts === "number" ? item.max_restarts : null,
              trigger: attentionText(item.trigger),
              ...(retryCommand ? { retryCommand } : {}),
              ...ids,
            });
          }
        }
        else if (item.kind === "report_notice" && item.notice_kind === "previous_report_unavailable") {
          if (stillRelevant(ids.inputId)) {
            const entry = entryByInput.get(ids.inputId);
            reportNotices.push({
              key: `previous_report_unavailable:${ids.attemptId || ids.inputId || index}`,
              tier: "notice",
              source: "previous_report_unavailable",
              view: "work",
              reference: attentionText(entry?.reference),
              linkReference: attentionText(entry?.reference),
              reason: attentionText(item.reason),
              ...ids,
            });
          }
        }
        else if (item.kind === "failed_run") {
          if (stillRelevant(ids.inputId)) {
            const retryCommand = safeRetryCommand(item, ids);
            failedRuns.push({
              key: `failed:${ids.attemptId || ids.inputId || index}`,
              tier: "failure",
              source: "failed_run",
              view: "work",
              linkReference: attentionText(entryByInput.get(ids.inputId)?.reference),
              reason: failureFor(ids.attemptId) || (entryByInput.get(ids.inputId)?.attempt_id === ids.attemptId ? attentionText(entryByInput.get(ids.inputId)?.failure_cause) : undefined) || attentionText(item.reason),
              ...(retryCommand ? { retryCommand } : {}),
              ...ids,
            });
          }
        }
        else unconfirmed = true;
      });
      const reported = new Set(failedRuns.map((item) => item.inputId).filter(Boolean));
      for (const entry of split.done.slice(0, ATTENTION_RESULT_WINDOW)) {
        if (entry.disposition === "cleared" || entry.disposition === "discarded" || (entry.run_outcome !== "failed" && entry.run_outcome !== "partial")) continue;
        const inputId = attentionText(entry.input_id);
        if (inputId && reported.has(inputId)) continue;
        results.push({ key: `result:${inputId || entry.reference}`, tier: "failure", source: "result", view: "work", outcome: entry.run_outcome, reference: attentionText(entry.reference), linkReference: attentionText(entry.reference), inputId, reason: failureFor(entry.attempt_id) || attentionText(entry.failure_cause) });
      }
    }
    const notices = unconfirmed ? [{ key: "notice:uncertain", tier: "notice", source: "uncertain", view: "work" }] : [];
    const ordered = [...blocked, ...requests, ...proposals, ...failedRuns, ...results, ...pendingRestarts, ...restartSkipped, ...restartExhausted, ...reportNotices, ...unconfirmedRequests, ...notices];
    return { deleted: false, readable: q !== null, total: ordered.length, items: ordered.slice(0, ATTENTION_ITEM_CAP) };
  }

  /* Inputs still waiting to run: the open ones, not the one already running. The Overview's queue chip and the factory cards count the same way. */
  function countWaitingInputs(entries) {
    if (!Array.isArray(entries)) return 0;
    let count = 0;
    for (const entry of entries) {
      if (entry && typeof entry === "object" && !isFinishedEntry(entry) && entry.disposition !== "running") {
        count += 1;
      }
    }
    return count;
  }

  const CARD_REASON_LIMIT = 256;

  function sliceCodePoints(value, limit) {
    if (value.length <= limit) return value;
    const chars = Array.from(value);
    return chars.length > limit ? chars.slice(0, limit).join("") : value;
  }

  /* What a factory card (and the server's `summary` on the factories list) says about one factory, from the same live snapshot and queue read
     the Overview uses: the same state, the same queue depth and the same Attention count. Returns null when either read cannot be counted. */
  function summarizeFactoryCard(live, queue) {
    if (!live || typeof live !== "object") return null;
    const state = liveDisplayState(live);
    const readable = state !== "deleted" && queue && typeof queue === "object" && Array.isArray(queue.entries) && queue.evidence !== "unavailable";
    if (!readable) return null;
    const attention = summarizeAttentionItems(live, queue);
    if (!attention.readable || typeof attention.total !== "number") return null;
    const card = { state, queue_depth: countWaitingInputs(queue.entries), attention_count: attention.total };
    if (state === "blocked" && typeof live.reason === "string" && live.reason) card.reason = sliceCodePoints(live.reason, CARD_REASON_LIMIT);
    if (state === "ended") {
      if (typeof live.outcome === "string" && live.outcome.length <= 32) card.outcome = live.outcome;
      if (typeof live.settlement === "string" && live.settlement.length <= 32) card.settlement = live.settlement;
    }
    if (state === "running") {
      const progress = summarizeRunProgress(live, new Set(), null);
      if (progress) card.progress = { total: progress.total, finished: progress.finished, active: progress.active.map((st) => ({ number: st.number, id: st.id, state_key: st.stateKey })) };
    }
    return card;
  }

  /* The Pi command that acts on an item, built only from commands the factory docs and Pi registrations define, and only from safe tokens. */
  function attentionCommand(item, factoryId) {
    if (typeof factoryId !== "string" || !VALID_ID.test(factoryId)) return { command: null, noSingleCommand: false };
    const token = (value) => (typeof value === "string" && COMMAND_TOKEN.test(value) ? value : null);
    switch (item.source) {
      case "blocked":
        if (item.blockingKind === "unmanaged" || item.blockingKind === "stopped") return { command: T.attention_cmd_resume(factoryId), noSingleCommand: false };
        return { command: T.attention_cmd_inspect(factoryId), noSingleCommand: true };
      case "request": {
        const id = token(item.requestId);
        if (item.requestState === "uncertain" || !id) return { command: T.attention_cmd_requests(factoryId), noSingleCommand: false };
        return { command: item.requestState === "awaiting_consumption" ? T.attention_cmd_wake(factoryId, id) : T.attention_cmd_respond(factoryId, id), noSingleCommand: false };
      }
      case "proposal": {
        const id = token(item.proposalId);
        return { command: id ? T.attention_cmd_review(factoryId, id) : T.attention_cmd_proposals(factoryId), noSingleCommand: false };
      }
      case "pending_restart": {
        const id = token(item.inputId);
        return { command: id ? T.attention_cmd_discard(factoryId, id) : T.attention_cmd_inspect(factoryId), noSingleCommand: false };
      }
      case "restart_skipped": {
        if (item.skipAction === "retry") {
          const inputId = token(item.inputId);
          const attemptId = token(item.attemptId);
          if (inputId && attemptId) return { command: T.attention_cmd_retry(factoryId, inputId, attemptId), noSingleCommand: false };
        }
        const ref = token(item.reference);
        return { command: ref ? T.attention_cmd_receipt(factoryId, ref) : T.attention_cmd_inspect(factoryId), noSingleCommand: false };
      }
      case "restart_exhausted": {
        const ref = token(item.reference);
        return { command: ref ? T.attention_cmd_receipt(factoryId, ref) : T.attention_cmd_inspect(factoryId), noSingleCommand: false };
      }
      case "previous_report_unavailable": {
        const inputId = token(item.inputId);
        const attemptId = token(item.attemptId);
        if (inputId && attemptId) return { command: T.attention_cmd_retry(factoryId, inputId, attemptId), noSingleCommand: false };
        return { command: T.attention_cmd_inspect(factoryId), noSingleCommand: false };
      }
      case "result": {
        const ref = token(item.reference);
        return { command: ref ? T.attention_cmd_receipt(factoryId, ref) : T.attention_cmd_queue(factoryId), noSingleCommand: false };
      }
      default:
        return { command: T.attention_cmd_inspect(factoryId), noSingleCommand: false };
    }
  }

  root.FactoryViewerSafe = Object.freeze({
    VALID_ID,
    VALID_VERSION,
    VALID_VIEWS,
    CANONICAL_VIEWS,
    canonicalView,
    redirectLegacySearch,
    PAGE_OWNED_IDS,
    LABELS,
    T,
    VIEW_LABELS,
    STATUS_META,
    STEP_META,
    ABSENCE_META,
    STALE_META,
    LIVE_POLL_INTERVAL_MS,
    LIST_POLL_INTERVAL_MS,
    safeHref,
    pageUrl,
    pageUrlFromApiOrHref,
    isAbsenceObject,
    getViewLabel,
    resolveStatusMeta,
    resolveAbsenceMeta,
    resolveBannerMeta,
    resolveLiveAbsence,
    resolveLiveRunIdentityAbsence,
    resolveLiveBoundVersionAbsence,
    safeNodeDomId,
    matchesSelectedFactory,
    outputApiUrl,
    matchesSelectedOutputTarget,
    resolveStopStateValue,
    resolveInspectOverallEvidence,
    resolveBooleanVerification,
    resolveSnapshotEvidence,
    resolveSidebarManagementLabel,
    resolveRestoredFromDisplay,
    resolveBlockingHoldDisplay,
    resolveHeadEligibility,
    resolveEmptyCollectionBanner,
    resolveLiveGraphBanner,
    resolveUnexpectedReceiptBanner,
    hasVerifiedRunIdentity,
    getLiveRunKey,
    hasRenderableGraph,
    classifyLiveTransition,
    createLiveSessionState,
    reduceLiveFetchOutcome,
    computeNextPollAction,
    planKeyedDiff,
    shouldRefetchNodeOutput,
    resolveFinishedOutputAnnouncement,
    summarizeRunProgress,
    formatRunDuration,
    formatAge,
    summarizeNodeDuration,
    formatNodeDuration,
    oneLineSummary,
    splitQueueEntries,
    liveDisplayState,
    summarizeAttentionItems,
    countWaitingInputs,
    summarizeFactoryCard,
    attentionCommand,
    ATTENTION_ITEM_CAP,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
