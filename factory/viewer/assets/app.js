/* Read-only Factory Web Viewer client (ticket 08).
   Renders exclusively via safe DOM nodes, textContent, and allowlisted attributes. */
"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const Safe = window.FactoryViewerSafe;
const {
  VALID_ID,
  VALID_VERSION,
  VALID_VIEWS,
  LIVE_POLL_INTERVAL_MS,
  safeHref,
  pageUrl,
  pageUrlFromApiOrHref,
  isAbsenceObject,
  getViewLabel,
  resolveStatusMeta,
  resolveAbsenceMeta,
  resolveBannerMeta,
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
  createLiveSessionState,
  reduceLiveFetchOutcome,
  computeNextPollAction,
  planKeyedDiff,
  shouldRefetchNodeOutput,
  resolveFinishedOutputAnnouncement,
} = Safe;

const FETCH_TIMEOUT_MS = 15000;

const TONE_PALETTE_CLASSES = Object.freeze({
  __proto__: null,
  ok: "green lighten-5 green-text text-darken-4",
  warn: "amber lighten-5 brown-text text-darken-3",
  error: "red lighten-5 red-text text-darken-4",
  info: "blue lighten-5 blue-text text-darken-4",
  muted: "grey lighten-3 grey-text text-darken-3",
  stale: "blue-grey lighten-4 blue-grey-text text-darken-4",
});

function toneClasses(tone) {
  const raw = typeof tone === "string" ? tone.trim().toLowerCase() : "";
  const key = raw.startsWith("tone-") ? raw.slice(5) : raw;
  return Object.hasOwn(TONE_PALETTE_CLASSES, key)
    ? TONE_PALETTE_CLASSES[key]
    : TONE_PALETTE_CLASSES.warn;
}

const SAFE_HTML_ATTRS = new Set([
  "class",
  "id",
  "href",
  "type",
  "name",
  "value",
  "required",
  "disabled",
  "open",
  "for",
  "scope",
  "role",
  "tabindex",
  "aria-label",
  "aria-labelledby",
  "aria-level",
  "aria-current",
  "aria-pressed",
  "aria-expanded",
  "aria-controls",
  "aria-live",
  "aria-busy",
  "data-view",
  "data-factory-id",
  "data-node-id",
  "data-focus-key",
]);

const SAFE_SVG_ATTRS = new Set([
  "class",
  "id",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "markerWidth",
  "markerHeight",
  "refX",
  "refY",
  "orient",
  "markerUnits",
  "marker-end",
  "fill",
  "stroke",
  "stroke-width",
  "role",
  "tabindex",
  "aria-label",
  "aria-pressed",
  "aria-hidden",
  "focusable",
  "data-node-id",
  "data-edge-key",
  "data-focus-key",
]);

const state = {
  factories: [],
  deletedFactories: [],
  damagedFactories: [],
  deletedSectionOpen: false,
  factoriesStatus: "loading",
  factoriesAbsence: null,
  factoriesError: null,
  selectedFactoryId: "",
  activeView: "factories",
  inspectVersion: "",
  inspectNode: "",
  queueFilter: "open",
  receiptReference: "",
  selectedGraphNodeId: "",
  requestSeq: 0,
  controller: null,
  outputRequestSeq: 0,
  outputController: null,
  liveSession: createLiveSessionState(""),
  liveDom: null,
  liveInFlight: false,
  livePollTimer: null,
};

const dom = {
  skipLink: document.querySelector(".skip-link"),
  header: document.querySelector("header"),
  mainContent: document.getElementById("main-content"),
  menuToggle: document.getElementById("menu-toggle"),
  drawerClose: document.getElementById("drawer-close"),
  drawerBackdrop: document.getElementById("drawer-backdrop"),
  sidebar: document.getElementById("sidebar"),
  factoriesList: document.getElementById("factories-list"),
  viewHeading: document.getElementById("view-heading"),
  factorySubtitle: document.getElementById("factory-subtitle"),
  headerScope: document.getElementById("header-scope"),
  content: document.getElementById("content"),
  tabIndicator: document.querySelector(".indicator"),
  viewTabs: Array.from(document.querySelectorAll("[data-view]")),
};

function setAttrs(node, attrs, allowlist) {
  if (!attrs) return;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (!allowlist.has(key)) continue;
    if (key === "href") {
      const checked = safeHref(String(value));
      if (!checked) continue;
      node.setAttribute("href", checked);
      continue;
    }
    node.setAttribute(key, value === true ? "" : String(value));
  }
}

function el(tag, text, attrs) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  setAttrs(node, attrs, SAFE_HTML_ATTRS);
  return node;
}

function svgEl(tag, attrs, text) {
  const node = document.createElementNS(SVG_NS, tag);
  setAttrs(node, attrs, SAFE_SVG_ATTRS);
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function statusPill(value, labelOverride) {
  const meta = resolveStatusMeta(value, labelOverride);
  return el("span", `${meta.symbol} ${meta.label}`, { class: `chip ${toneClasses(meta.tone)}` });
}

function symbolChipWithText(meta, text) {
  const wrap = el("div");
  wrap.append(
    el("span", meta.symbol, { class: `chip ${toneClasses(meta.tone)}` }),
    document.createTextNode(` ${text}`),
  );
  return wrap;
}

function absenceNode(value) {
  const meta = resolveAbsenceMeta(value?.absence);
  const wrap = el("span");
  wrap.append(el("span", `${meta.symbol} ${meta.label}`, { class: `chip ${toneClasses(meta.tone)}` }));
  if (typeof value?.explanation === "string" && value.explanation) {
    wrap.append(document.createTextNode(" "), el("span", value.explanation, { class: "grey-text text-darken-3" }));
  }
  return wrap;
}

function renderSteeringNotesSection(steering, nodeId) {
  const section = el("section", undefined, { class: "section steering-notes" });
  const runIdentity = [];
  if (typeof steering?.task_id === "string" && steering.task_id) runIdentity.push(T.run_3(steering.task_id));
  if (typeof steering?.attempt_id === "string" && steering.attempt_id) runIdentity.push(T.attempt_3(steering.attempt_id));
  section.append(el("h4", T.steering_notes(runIdentity.length ? ` — ${runIdentity.join(" · ")}` : "")));
  if (!steering || typeof steering !== "object") {
    section.append(absenceNode({ absence: "evidence unavailable", explanation: T.steering_note_evidence_was_not_provide }));
    return section;
  }
  if (steering.evidence === "unavailable" || steering.evidence === "not applicable" || isAbsenceObject(steering)) {
    section.append(absenceNode(steering));
    return section;
  }
  const notes = Array.isArray(steering.notes) ? steering.notes.filter(note => note && typeof note === "object") : [];
  if (!notes.length) {
    section.append(el("p", nodeId ? T.no_steering_notes_recorded_for_this_no : T.no_steering_notes_recorded, { class: "grey-text text-darken-3" }));
  } else {
    const list = el("ul", undefined, { class: "collection steering-note-list" });
    for (const note of notes) {
      const state = ["pending", "consumed", "cancelled", "unconsumed"].includes(note.state) ? note.state : "unavailable";
      const item = el("li", undefined, { class: "collection-item steering-note" });
      const heading = el("div", undefined, { class: "steering-note-heading" });
      heading.append(statusPill(state), document.createTextNode(" "), el("code", String(note.note_id || "unknown")));
      if (note.node_id) heading.append(document.createTextNode(T.node_2), el("code", String(note.node_id)));
      item.append(heading);
      const facts = [];
      if (note.created_at) facts.push(T.created(note.created_at));
      if (note.attempt_id) facts.push(T.consuming_attempt(note.attempt_id));
      if (note.claimed_at) facts.push(T.claimed(note.claimed_at));
      if (note.cancelled_at) facts.push(T.cancelled(note.cancelled_at));
      if (facts.length) item.append(el("p", facts.join(" · "), { class: "grey-text text-darken-3 steering-note-meta" }));
      item.append(el("div", typeof note.text === "string" ? note.text : "", { class: "output-text steering-note-text" }));
      list.append(item);
    }
    section.append(list);
  }
  if (typeof steering.omitted_count === "number" && steering.omitted_count > 0) {
    section.append(el("p", steering.explanation || T.steering_notes_omitted(steering.omitted_count), { class: "grey-text text-darken-3" }));
  }
  return section;
}

function renderValue(value, fallbackLabel) {
  if (isAbsenceObject(value)) return absenceNode(value);
  if (value === null || value === undefined) {
    return el("span", fallbackLabel || T.unknown_not_provided, { class: "grey-text text-darken-3" });
  }
  if (typeof value === "boolean") return document.createTextNode(value ? T.yes : T.no);
  if (typeof value === "string" || typeof value === "number") return document.createTextNode(String(value));
  return document.createTextNode(String(value));
}

function factItem(label, valueNodeOrText, hintKey) {
  const box = el("div", undefined, { class: "col s12 m6 l4" });
  box.append(el("dt", label, { class: "grey-text text-darken-3" }));
  const dd = el("dd");
  if (valueNodeOrText instanceof Node) dd.append(valueNodeOrText);
  else dd.append(renderValue(valueNodeOrText));
  box.append(dd);
  if (hintKey) box.append(hintLine(hintKey));
  return box;
}

function buildTable(captionText, headers, rows) {
  const wrap = el("div", undefined, { class: "table-wrap" });
  const tbl = el("table", undefined, { class: "striped highlight" });
  if (captionText) tbl.append(el("caption", captionText));
  const thead = el("thead");
  const headRow = el("tr");
  for (const h of headers) headRow.append(el("th", h, { scope: "col" }));
  thead.append(headRow);
  const tbody = el("tbody");
  for (const cells of rows) {
    const tr = el("tr");
    cells.forEach((cell, idx) => {
      const tag = idx === 0 && cell && cell.asRowHeader ? "th" : "td";
      const attrs = tag === "th" ? { scope: "row" } : undefined;
      const td = el(tag, undefined, attrs);
      const val = cell && cell.asRowHeader ? cell.content : cell;
      if (val instanceof Node) td.append(val);
      else td.append(renderValue(val));
      tr.append(td);
    });
    tbody.append(tr);
  }
  tbl.append(thead, tbody);
  wrap.append(tbl);
  return wrap;
}

function buildLink(label, rawHref, cls) {
  const href = pageUrlFromApiOrHref(rawHref);
  if (!href) {
    const unavailableCls = cls && cls.includes("mono") ? "grey-text text-darken-3 mono" : "grey-text text-darken-3";
    return el("span", T.link_unavailable(label), { class: unavailableCls });
  }
  const a = el("a", label, { href, class: cls || "blue-text text-darken-3" });
  a.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    navigateToUrl(href, true);
  });
  return a;
}

function banner(pillKey, pillLabel, titleText, reasonText, extraNode) {
  const meta = resolveBannerMeta(pillKey, pillLabel);
  const box = el("div", undefined, { class: `card-panel ${toneClasses(meta.tone)}` });
  const head = el("div");
  head.append(el("span", `${meta.symbol} ${meta.label}`, { class: `chip ${toneClasses(meta.tone)}` }));
  if (titleText) head.append(el("strong", titleText));
  box.append(head);
  if (reasonText) box.append(el("p", reasonText));
  if (extraNode) box.append(extraNode);
  return box;
}

function errorBanner(status, message, detail) {
  const box = el("div", undefined, { class: `card-panel ${toneClasses("error")}`, role: "alert" });
  const head = el("div");
  head.append(el("span", status ? T.http(status) : T.error, { class: `chip ${toneClasses("error")}` }));
  head.append(el("strong", message || T.request_failed));
  box.append(head);
  if (detail) box.append(el("p", detail));
  return box;
}

/* ---------- Label table (the single source of display wording) ---------- */

/* Literal page wording: every sentence, heading, caption and field name a view shows. Entries that take values are functions. */
const T = Object.freeze({
  __proto__: null,
  steering_notes: (p1) => `Steering notes${p1}`,
  no_steering_notes_recorded_for_this_no: "No steering notes recorded for this node.",
  no_steering_notes_recorded: "No steering notes recorded.",
  steering_notes_omitted: (p1) => `${p1} steering notes omitted.`,
  unknown_not_provided: "Unknown (not provided)",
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
  unknown: "unknown",
  no_description_recorded: "No description recorded.",
  truncated_character_omitted: (p1, p2) => `… [truncated, ${p1} character${p2} omitted]`,
  disposition_reason: "Disposition reason",
  recorded_error: "Recorded error",
  causes: "Causes",
  truncated_attempt_omitted: (p1, p2) => `… [truncated, ${p1} attempt${p2} omitted]`,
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
  unknown_2: "Unknown",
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
  enter_a_submission_reference_above_or_: "Enter a submission reference above or follow a receipt link from the Queue view.",
  question: "Question: ",
  choices: "Choices: ",
  route: (p1) => ` -> route: ${p1}`,
  s_not_active_yet: (p1) => `${p1}s (not active yet)`,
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
  evidence_unavailable_2: (p1, p2) => `evidence unavailable${p1} — ${p2}`,
  t_0_settled_0_with_outcome: "0 settled, 0 with outcome",
  evidence_unavailable_3: (p1) => `evidence unavailable — ${p1}`,
  settled_with_outcome: (p1, p2) => `${p1} settled, ${p2} with outcome`,
  select_a_factory_from_the_factories_si: "Select a factory from the Factories sidebar or Factories view first.",
  loading_live_graph: "Loading Live Graph…",
  loading: (p1) => `Loading ${p1}…`,
  deleted_2: "Deleted",
  this_factory_is_permanently_deleted: "This factory is permanently deleted",
  no_published_factories: "No published factories",
  no_factories_are_published_in_this_con: "No factories are published in this configured state directory.",
  no_records: "No records",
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
  evidence_unavailable_4: "Evidence unavailable",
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
  uncertain: "Uncertain",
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
  none: "none",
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
  run: "run",
  runs: "runs",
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
  open_live_graph_for: (p1) => `Open Live Graph for ${p1}`,
  inspect: (p1) => `Inspect ${p1}`,
  open_deleted_factory: (p1) => `Open deleted factory ${p1}`,
  bound_version: "bound version",
  view_configuration_for_in: (p1, p2) => `View configuration for ${p1} in ${p2}`,
  open: (p1) => `Open ${p1}`,
  receipt_for: (p1) => `Receipt for ${p1}`,
  switched_to_run: (p1, p2) => `Switched to run ${p1} (${p2}).`,
  live_graph_is_stale_last_check: (p1, p2) => `Live graph is stale: ${p1}. Last check: ${p2}.`,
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
  live_graph: "Live Graph",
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
  evidence_unavailable_5: "evidence unavailable",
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
  response_did_not_match_the_selected_fa: "Response did not match the selected factory",
  missing_2: "missing",
  expected_factory_but_received: (p1, p2) => `Expected factory "${p1}" but received "${p2}".`,
  factory_viewer: "Factory Viewer",
  factory_id_current_version_management: (p1, p2, p3, p4) => `Factory: ${p1} · ID: ${p2} · Current version: ${p3} · Management: ${p4}`,
  factory_id_2: (p1) => `Factory ID: ${p1}`,
  select_a_factory_from_the_sidebar_or_l: "Select a factory from the sidebar or list to inspect its live graph and records.",
  damaged_read_only: " · Damaged · Read-only",
  deleted_read_only: " · Deleted · Read-only",
  read_only: " · Read-only",
  read_only_local_dashboard: "Read-only local dashboard",
  damaged_uncertain_3: (p1) => `! Damaged · ? Uncertain · ${p1}`,
  unknown_time: "Unknown time",
  deleted_3: (p1, p2, p3) => `${p1} · ⊗ Deleted (${p2}) · ${p3}`,
  by: (p1, p2) => ` by ${p1} (${p2})`,
  by_2: (p1) => ` by ${p1}`,
  no_records_2: "no records",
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
  card_panel: (p1) => `card-panel ${p1}`,
  chip: (p1) => `chip ${p1}`,
  refresh_failed: "Refresh failed",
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
  s_in_run_order: (p1) => `${p1}s in run order`,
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
  min_max_total_n: (p1, p2, p3, p4) => `min ${p1}, max ${p2}, total ${p3}, n=${p4}`,
  rate: "Rate",
  rollbacks_per_bound_version: "Rollbacks per bound version",
  total_n: (p1, p2) => `total ${p1}, n=${p2}`,
  factory_metrics_summary: "Factory metrics summary",
  usage_unavailable_0: "usage_unavailable=0",
  input_tokens: "Input tokens",
  cache_read_tokens: "Cache-read tokens",
  cache_write_tokens: "Cache-write tokens",
  output_tokens: "Output tokens",
  recorded_attempts: "Recorded attempts",
  usage_unavailable: "Usage unavailable",
  runs_without_evidence: "Runs without evidence",
  command_nodes_skipped: "Command nodes skipped",
  models: "Models",
  steering_direction: (p1, p2) => `steering=${p1}, direction=${p2}`,
  seq_total: (p1, p2) => `seq ${p1} (${p2} total)`,
  seq: (p1) => `seq ${p1}`,
  metrics_evidence: "Metrics evidence",
  request_aborted: "Request aborted",
  aborterror: "AbortError",
  network_error: "Network error",
  snapshot_request_failed: "Snapshot request failed",
  unable_to_fetch_snapshot_evidence_from: "Unable to fetch snapshot evidence from the local viewer.",
});



/* Each internal term maps to { label, hint, glossaryTerm }. `label` is the plain wording a view leads with;
   `legacy` is the evidence wording kept verbatim inside Details so the auditor's strings stay available. */
const LABELS = Object.freeze({
  __proto__: null,
  text: T,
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
  metricOutcomes: { label: "Outcomes recorded", hint: "Settled runs that have a recorded outcome.", glossaryTerm: "Outcome record" },
  values: Object.freeze({
    __proto__: null,
    runningVersion: (v) => `Running ${v}`,
    runningVersionDiffers: (v, cur) => `Running ${v} (latest is ${cur || "unknown"})`,
    needsVersion: (v) => `Runs on ${v}`,
    resultClean: "Finished cleanly",
    resultPartial: "Finished with partial results",
    resultFailed: "Finished with failures",
    resultCancelled: "Cancelled",
    resultBlocked: "Stopped: blocked",
    resultPending: "Still wrapping up",
    notStarted: "Not finished yet",
    answerWaiting: "Waiting for an answer",
    answerRecorded: "Answered, not used yet",
    answerUsed: "Answered and used",
  }),
});

function labelOf(key) {
  return LABELS[key].label;
}

function legacyLabelOf(key) {
  return LABELS[key].legacy || LABELS[key].label;
}

function hintText(key) {
  const entry = LABELS[key];
  return T.glossary(entry.hint, entry.glossaryTerm);
}

function hintLine(key) {
  return el("dd", hintText(key), { class: "grey-text text-darken-3" });
}

function unconfirmedNode() {
  return symbolChipWithText(resolveStatusMeta("uncertain"), labelOf("unconfirmed"));
}

function plainRunResult(data) {
  const outcome = typeof data?.outcome === "string" ? data.outcome : "";
  const settlement = typeof data?.settlement === "string" ? data.settlement : "";
  const words = LABELS.values;
  if (!outcome && !settlement) return null;
  if (settlement === "unsettled") return words.resultPending;
  if (settlement !== "settled" && settlement !== "cleared") return null;
  if (outcome === "succeeded") return words.resultClean;
  if (outcome === "partial") return words.resultPartial;
  if (outcome === "failed") return words.resultFailed;
  if (outcome === "cancelled") return words.resultCancelled;
  if (outcome === "blocked") return words.resultBlocked;
  return null;
}

function plainResultNode(data) {
  const text = plainRunResult(data);
  return text ? document.createTextNode(text) : unconfirmedNode();
}

/* A native, keyboard-operable "Details" disclosure holding a view's identifier and evidence fields. */
function detailsDisclosure(headingText, bodyNodes, shouldOpen) {
  const disclosure = el("details", undefined, { class: "collapsible" });
  disclosure.append(el("summary", labelOf("details"), { class: "collapsible-header" }));
  const body = el("div", undefined, { class: "collapsible-body" });
  body.append(el("h4", headingText), el("p", hintText("details"), { class: "grey-text text-darken-3" }), ...bodyNodes);
  disclosure.append(body);
  setDetailsOpen(disclosure, Boolean(shouldOpen));
  return disclosure;
}

/* True when evidence is damaged, uncertain or unavailable (so Details should open by itself). */
function isEvidenceTrouble(value) {
  return value === "unavailable" || value === "uncertain" || value === "damaged" || value === "evidence unavailable";
}

function isNarrowViewport() {
  return window.matchMedia && window.matchMedia("(max-width: 992px)").matches;
}

function setBackgroundInert(isInert) {
  for (const landmark of [dom.skipLink, dom.header, dom.mainContent]) {
    if (!landmark) continue;
    if ("inert" in landmark) landmark.inert = Boolean(isInert);
    if (isInert) landmark.setAttribute("inert", "");
    else landmark.removeAttribute("inert");
  }
}

function getSidebarFocusables() {
  if (!dom.sidebar) return [];
  return Array.from(
    dom.sidebar.querySelectorAll('button:not([disabled]), a[href], summary, input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'),
  ).filter((node) => {
    const style = window.getComputedStyle(node);
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

function setSidebarInert(isInert) {
  if (!dom.sidebar) return;
  if ("inert" in dom.sidebar) dom.sidebar.inert = Boolean(isInert);
  if (isInert) dom.sidebar.setAttribute("inert", "");
  else dom.sidebar.removeAttribute("inert");
}

function setDrawerOpen(open, focusTarget) {
  if (!dom.sidebar) return;
  const narrow = isNarrowViewport();
  const shouldOpen = Boolean(open && narrow);
  dom.sidebar.classList.toggle("open", shouldOpen);
  setSidebarInert(narrow && !shouldOpen);
  if (dom.menuToggle) dom.menuToggle.setAttribute("aria-expanded", String(shouldOpen));
  if (shouldOpen) {
    dom.sidebar.setAttribute("role", "dialog");
    dom.sidebar.setAttribute("aria-modal", "true");
    dom.drawerBackdrop?.removeAttribute("hidden");
    setBackgroundInert(true);
    const target = dom.drawerClose || dom.factoriesList?.querySelector("a");
    target?.focus();
    return;
  }
  dom.sidebar.removeAttribute("role");
  dom.sidebar.removeAttribute("aria-modal");
  dom.drawerBackdrop?.setAttribute("hidden", "");
  setBackgroundInert(false);
  if (focusTarget === true || focusTarget === "toggle") {
    dom.menuToggle?.focus();
  } else if (focusTarget === "main") {
    dom.mainContent?.focus();
  }
}

function syncDrawerForViewport() {
  if (!isNarrowViewport()) {
    const wasOpen = dom.sidebar?.classList.contains("open") || dom.menuToggle?.getAttribute("aria-expanded") === "true";
    const activeEl = document.activeElement;
    const focusOnHiddenControl = activeEl === dom.menuToggle || activeEl === dom.drawerClose;
    const focusDroppedToBody = !activeEl || activeEl === document.body || activeEl === document.documentElement;
    setSidebarInert(false);
    if (wasOpen) {
      setDrawerOpen(false, (focusOnHiddenControl || focusDroppedToBody) ? "main" : "none");
    } else if (focusOnHiddenControl) {
      dom.mainContent?.focus();
    }
    return;
  }
  const isOpen = Boolean(dom.sidebar?.classList.contains("open"));
  setSidebarInert(!isOpen);
  if (!isOpen && dom.sidebar?.contains(document.activeElement)) {
    dom.menuToggle?.focus();
  }
}

function selectedFactoryRecord() {
  return (
    state.factories.find((f) => f && f.factory_id === state.selectedFactoryId)
    || state.deletedFactories.find((f) => f && f.factory_id === state.selectedFactoryId)
    || state.damagedFactories.find((f) => f && f.factory_id === state.selectedFactoryId)
    || null
  );
}

function tabHrefForView(view) {
  if (!VALID_VIEWS.has(view)) return null;
  if (view !== "factories" && !state.selectedFactoryId) return null;
  return pageUrl({
    factory: state.selectedFactoryId,
    view,
    filter: view === "queue" ? state.queueFilter : "",
    reference: view === "receipts" ? state.receiptReference : "",
  });
}

function updateTabIndicator() {
  const indicator = dom.tabIndicator;
  if (!indicator || !indicator.style) return;
  const activeTab = dom.viewTabs.find((tab) => tab.dataset.view === state.activeView);
  const tabLi = activeTab?.parentNode && activeTab.parentNode.nodeType === 1 ? activeTab.parentNode : null;
  if (!activeTab || !tabLi) {
    indicator.style.left = "0px";
    indicator.style.width = "0px";
    return;
  }
  const left = typeof tabLi.offsetLeft === "number" ? tabLi.offsetLeft : 0;
  const width = typeof tabLi.offsetWidth === "number" ? tabLi.offsetWidth : 0;
  indicator.style.left = `${left}px`;
  indicator.style.width = `${width}px`;
}

function updateChrome() {
  const fac = selectedFactoryRecord();
  const facLabel = fac ? `${fac.name || fac.factory_id} (${fac.current_version || "Unknown (not provided)"})` : (state.selectedFactoryId || "");
  if (dom.viewHeading) dom.viewHeading.textContent = getViewLabel(state.activeView, T.factory_viewer);
  if (dom.factorySubtitle) {
    if (fac && fac.damaged) {
      dom.factorySubtitle.textContent = T.factory_id_status_damaged_uncertain(fac.name || fac.factory_id, fac.factory_id);
    } else if (fac && fac.deleted) {
      const deletedAt = fac.deletion?.deleted_at || T.unknown_not_provided;
      dom.factorySubtitle.textContent = T.factory_id_current_version_deleted_at(fac.name || fac.factory_id, fac.factory_id, fac.current_version || T.unknown_not_provided, deletedAt);
    } else {
      dom.factorySubtitle.textContent = fac
        ? T.factory_id_current_version_management(fac.name || fac.factory_id, fac.factory_id, fac.current_version || T.unknown_not_provided, fac.management || T.unknown_not_provided)
        : (state.selectedFactoryId
          ? T.factory_id_2(state.selectedFactoryId)
          : T.select_a_factory_from_the_sidebar_or_l);
    }
  }
  if (dom.headerScope) {
    const scopeSuffix = fac?.damaged ? T.damaged_read_only : (fac?.deleted ? T.deleted_read_only : T.read_only);
    dom.headerScope.textContent = facLabel ? `${facLabel}${scopeSuffix}` : T.read_only_local_dashboard;
  }
  for (const tab of dom.viewTabs) {
    const view = tab.dataset.view;
    const isCurrent = view === state.activeView;
    const rawHref = tabHrefForView(view);
    const href = rawHref ? safeHref(rawHref) : null;
    const available = Boolean(href);
    const parentLi = tab.parentNode && tab.parentNode.nodeType === 1 ? tab.parentNode : null;
    tab.classList.toggle("active", isCurrent);
    tab.classList.toggle("blue-grey-text", !available);
    tab.classList.toggle("text-lighten-2", !available);
    if (parentLi) parentLi.classList.toggle("disabled", !available);
    if (isCurrent) {
      tab.setAttribute("aria-current", "page");
    } else {
      tab.removeAttribute("aria-current");
    }
    if (available) {
      setAttrs(tab, { href }, SAFE_HTML_ATTRS);
      tab.removeAttribute("aria-disabled");
    } else {
      tab.removeAttribute("href");
      tab.setAttribute("aria-disabled", "true");
    }
  }
  updateTabIndicator();
}

let sidebarSecondaryBox = null;

function ensureSidebarSecondaryContainer() {
  const parent = dom.factoriesList?.parentNode;
  if (!parent) return null;
  if (!sidebarSecondaryBox || sidebarSecondaryBox.parentNode !== parent) {
    sidebarSecondaryBox = el("div", undefined, { class: "section" });
    parent.append(sidebarSecondaryBox);
  }
  return sidebarSecondaryBox;
}

function createSidebarFactoryItem(f, metaText, targetView) {
  const canLink = typeof f.factory_id === "string" && VALID_ID.test(f.factory_id);
  if (!canLink) {
    const box = el("div", undefined, { class: "collection-item grey-text text-darken-4" });
    const nameEl = el("div");
    nameEl.append(el("strong", f.name || f.factory_id || T.unknown_factory));
    box.append(nameEl);
    box.append(el("div", metaText, { class: "grey-text text-darken-3" }));
    return box;
  }
  const href = pageUrl({ factory: f.factory_id, view: targetView || "live" });
  const isSelected = f.factory_id === state.selectedFactoryId;
  const a = el("a", undefined, {
    href,
    class: isSelected
      ? "collection-item active teal darken-3 white-text"
      : "collection-item grey-text text-darken-4",
    ...(isSelected ? { "aria-current": "page" } : {}),
  });
  const nameEl = el("div");
  nameEl.append(el("strong", f.name || f.factory_id));
  a.append(nameEl);
  a.append(el("div", metaText, { class: isSelected ? "white-text" : "grey-text text-darken-3" }));
  a.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    if (isNarrowViewport()) setDrawerOpen(false, "main");
    navigateToUrl(href, true);
  });
  return a;
}

function renderSidebarFactories() {
  if (!dom.factoriesList) return;
  dom.factoriesList.replaceChildren();
  const secondary = ensureSidebarSecondaryContainer();
  if (secondary) secondary.replaceChildren();
  if (state.factoriesStatus === "loading") {
    dom.factoriesList.setAttribute("aria-busy", "true");
    dom.factoriesList.append(el("div", T.loading_factories, { class: `collection-item ${toneClasses("muted")}` }));
    return;
  }
  dom.factoriesList.setAttribute("aria-busy", "false");
  if (state.factoriesStatus === "error" || state.factoriesError) {
    const err = state.factoriesError || { status: null, message: T.failed_to_load_factories_list, detail: "" };
    const errBox = el("div", undefined, { class: `collection-item ${toneClasses("error")}`, role: "alert" });
    const head = el("div");
    head.append(el("span", err.status ? T.http(err.status) : T.error, { class: `chip ${toneClasses("error")}` }));
    head.append(el("strong", err.message || T.request_failed));
    errBox.append(head);
    if (err.detail) errBox.append(el("p", err.detail));
    dom.factoriesList.append(errBox);
    return;
  }
  const hasAny = state.factories.length > 0 || state.deletedFactories.length > 0 || state.damagedFactories.length > 0;
  if (!hasAny) {
    const item = el("div", undefined, { class: "collection-item" });
    item.append(absenceNode(state.factoriesAbsence || { absence: "no records", explanation: T.no_published_factories_2 }));
    dom.factoriesList.append(item);
  } else if (!state.factories.length) {
    const item = el("div", undefined, { class: "collection-item" });
    item.append(absenceNode({ absence: "no records", explanation: T.no_active_factories_2 }));
    dom.factoriesList.append(item);
  } else {
    for (const f of state.factories) {
      if (!f || typeof f.factory_id !== "string") continue;
      const mgmt = resolveSidebarManagementLabel(f.management);
      dom.factoriesList.append(createSidebarFactoryItem(f, `${f.current_version || "v?"} · ${mgmt} · ${f.factory_id}`, "live"));
    }
  }

  if (!secondary) return;
  if (state.damagedFactories.length > 0) {
    const dmgSec = el("section", undefined, { class: "section" });
    dmgSec.append(el("h3", T.damaged_uncertain(state.damagedFactories.length), { class: "red-text text-darken-4" }));
    const dmgList = el("div", undefined, { class: "collection" });
    for (const f of state.damagedFactories) {
      if (!f || typeof f.factory_id !== "string") continue;
      dmgList.append(createSidebarFactoryItem(f, T.damaged_uncertain_3(f.factory_id), "inspect"));
    }
    dmgSec.append(dmgList);
    secondary.append(dmgSec);
  }

  const deletedDetails = el("details", undefined, {
    class: "collapsible",
    ...(state.deletedSectionOpen ? { open: true } : {}),
  });
  deletedDetails.addEventListener("toggle", () => {
    state.deletedSectionOpen = Boolean(deletedDetails.open);
  });
  deletedDetails.append(el("summary", T.deleted(state.deletedFactories.length), { class: "collapsible-header grey-text text-darken-3" }));
  const delBody = el("div", undefined, { class: "collapsible-body" });
  if (!state.deletedFactories.length) {
    delBody.append(el("p", T.no_deleted_factories, { class: "grey-text text-darken-3" }));
  } else {
    const delList = el("div", undefined, { class: "collection" });
    for (const f of state.deletedFactories) {
      if (!f || typeof f.factory_id !== "string") continue;
      const deletedAt = f.deletion?.deleted_at || T.unknown_time;
      delList.append(createSidebarFactoryItem(f, T.deleted_3(f.current_version || "v?", deletedAt, f.factory_id), "live"));
    }
    delBody.append(delList);
  }
  deletedDetails.append(delBody);
  secondary.append(deletedDetails);
}

function formatDeletionBannerText(source) {
  const del = source?.deletion;
  const deletedAt = del?.deleted_at || source?.deleted_at || T.unknown_not_provided;
  const actor = del?.deleted_by?.pi_session_id
    ? T.by(del.deleted_by.pi_session_id, del.deleted_by.incarnation_id)
    : (del?.deleted_by?.incarnation_id ? T.by_2(del.deleted_by.incarnation_id) : "");
  return T.deleted_at_history_and_retained_versio(deletedAt, actor);
}

function renderDeletedBanner(source) {
  return banner("deleted", T.deleted_2, T.this_factory_is_permanently_deleted, formatDeletionBannerText(source));
}

function appendDeletedBannerIfPresent(container, data, fallback) {
  const source = data?.deleted ? data : (fallback?.deleted ? fallback : null);
  if (source) container.append(renderDeletedBanner(source));
}

/* ---------- Pure DOM View Renderers ---------- */

function renderFactoriesView(container) {
  if (state.factoriesStatus === "loading") {
    container.append(el("p", T.loading_factories));
    return;
  }
  if (state.factoriesStatus === "error" || state.factoriesError) {
    const err = state.factoriesError || { status: null, message: T.unable_to_load_factories_list, detail: "" };
    container.append(errorBanner(err.status, err.message || T.unable_to_load_factories_list, err.detail));
    return;
  }
  const hasAny = state.factories.length > 0 || state.deletedFactories.length > 0 || state.damagedFactories.length > 0;
  if (!hasAny) {
    if (state.factoriesAbsence) {
      container.append(banner(state.factoriesAbsence.absence, undefined, T.no_published_factories, state.factoriesAbsence.explanation || T.no_factories_are_published_in_this_con));
    } else {
      container.append(banner(T.no_records_2, T.no_records, T.no_published_factories, T.no_factories_are_published_in_this_con));
    }
    return;
  }
  if (state.factories.length > 0) {
    const rows = state.factories.map((f) => {
      const href = pageUrl({ factory: f.factory_id, view: "live" });
      return [
        { asRowHeader: true, content: el("strong", f.name || f.factory_id) },
        statusPill(f.management),
        buildLink(T.open_live_graph_for(f.name || f.factory_id), href, "btn teal darken-3 white-text"),
      ];
    });
    container.append(buildTable(T.published_active_factories_in_the_conf, [labelOf("factoryName"), labelOf("management"), T.live_graph], rows));
    const evidenceRows = state.factories.map((f) => [
      { asRowHeader: true, content: el("strong", f.name || f.factory_id) },
      el("code", f.factory_id),
      f.current_version || T.unknown_not_provided,
      statusPill(f.management),
    ]);
    const factoriesNeedOpen = state.factories.some((f) => !f.current_version || !f.management);
    container.append(detailsDisclosure(T.factory_identifiers, [buildTable(T.identifiers_of_the_published_active_fa, [T.factory, T.factory_id, legacyLabelOf("currentVersion"), legacyLabelOf("management")], evidenceRows)], factoriesNeedOpen));
  } else {
    container.append(banner(T.no_records_2, T.no_active_factories, T.no_active_factories, T.no_active_factories_remain_see_damaged));
  }

  if (state.damagedFactories.length > 0) {
    const dmgSec = el("section", undefined, { class: "card" });
    const dmgBody = el("div", undefined, { class: "card-content" });
    dmgBody.append(el("h3", T.damaged_uncertain_factories, { class: "card-title" }));
    dmgBody.append(banner("unavailable", T.damaged_2, T.deletion_evidence_could_not_be_verifie, T.affected_factories_fail_closed_and_are));
    const dmgRows = state.damagedFactories.map((f) => {
      const canOpen = typeof f.factory_id === "string" && VALID_ID.test(f.factory_id);
      return [
        { asRowHeader: true, content: el("strong", f.name || f.factory_id) },
        el("code", f.factory_id),
        statusPill("uncertain", T.damaged_uncertain_2),
        f.explanation || T.deletion_evidence_is_damaged,
        canOpen
          ? buildLink(T.inspect(f.name || f.factory_id), pageUrl({ factory: f.factory_id, view: "inspect" }), "btn-flat teal-text text-darken-3")
          : "—",
      ];
    });
    dmgBody.append(buildTable(T.factories_with_damaged_deletion_eviden, [T.factory, T.factory_id, T.status, T.explanation, T.inspect_2], dmgRows));
    dmgSec.append(dmgBody);
    container.append(dmgSec);
  }

  if (state.deletedFactories.length > 0) {
    const delSec = el("section", undefined, { class: "card" });
    const delBody = el("div", undefined, { class: "card-content" });
    delBody.append(el("h3", T.deleted_factories, { class: "card-title" }));
    const delRows = state.deletedFactories.map((f) => {
      const href = pageUrl({ factory: f.factory_id, view: "live" });
      return [
        { asRowHeader: true, content: el("strong", f.name || f.factory_id) },
        el("code", f.factory_id),
        f.current_version || T.unknown_not_provided,
        statusPill("deleted"),
        f.deletion?.deleted_at || T.unknown_not_provided,
        buildLink(T.open_deleted_factory(f.name || f.factory_id), href, "btn-flat teal-text text-darken-3"),
      ];
    });
    delBody.append(buildTable(T.permanently_retired_deleted_factories, [T.factory, T.factory_id, T.current_version, T.status, T.deleted_at, T.open_2], delRows));
    delSec.append(delBody);
    container.append(delSec);
  }
}

function renderHeadStatusBlock(head) {
  if (!head || typeof head !== "object") return null;
  const wrap = el("section", undefined, { class: "card" });
  const body = el("div", undefined, { class: "card-content" });
  body.append(el("h3", T.queue_head_eligibility, { class: "card-title" }));
  const elig = resolveHeadEligibility(head);
  const facts = el("dl", undefined, { class: "row" });
  facts.append(
    factItem(T.eligible_to_launch, statusPill(elig.eligibleStatus, elig.eligibleLabel)),
    factItem(T.blocking_kind, elig.blockingKind === "text" ? elig.blockingText : statusPill(elig.blockingStatus, elig.blockingLabel)),
    factItem(T.head_input, isAbsenceObject(head.input) ? absenceNode(head.input) : (head.input ? `${head.input.reference || head.input.input_id || "Unknown (not provided)"} (${head.input.bound_version || "Unknown (not provided)"})` : statusPill(undefined))),
  );
  body.append(facts);
  if (head.explanation) body.append(el("p", head.explanation));
  if (head.without_control_fence && typeof head.without_control_fence === "object") {
    body.append(el("p", T.without_stop_fence(head.without_control_fence.explanation || head.without_control_fence.blocking_kind || T.unknown_not_provided), { class: "grey-text text-darken-3" }));
  }
  wrap.append(body);
  return wrap;
}

function renderNodeLinkOrAbsence(linkObj, labelPrefix) {
  if (!linkObj || typeof linkObj !== "object") return renderValue(linkObj);
  if (isAbsenceObject(linkObj)) return absenceNode(linkObj);
  if (typeof linkObj.href === "string" && typeof linkObj.node_id === "string") {
    const label = labelPrefix ? T.in(labelPrefix, linkObj.node_id, linkObj.version || T.bound) : linkObj.node_id;
    return buildLink(label, linkObj.href, "blue-text text-darken-3 mono");
  }
  return renderValue(linkObj);
}

function setAttrIfChanged(node, key, value) {
  if (key === "href" || (!SAFE_SVG_ATTRS.has(key) && !SAFE_HTML_ATTRS.has(key))) return;
  const str = value === true ? "" : String(value);
  if (node.getAttribute(key) !== str) {
    node.setAttribute(key, str);
  }
}

function setTextIfChanged(node, text) {
  const str = text === undefined || text === null ? "" : String(text);
  if (node.textContent !== str) {
    node.textContent = str;
  }
}

function createDetailState() {
  return {
    mode: null,
    nodeId: null,
    sigs: Object.create(null),
    headingEl: null,
    bodyPlaceholder: null,
    headerEl: null,
    reasonEl: null,
    factsDl: null,
    causesWrap: null,
    outputSec: null,
    outputBody: null,
    outputLoadedKey: "",
    outputFactoryId: "",
    outputNodeSnapshot: null,
    outputHasRendered: false,
    outputLastError: false,
    outputDisclosureOpen: new Map(),
    outputAttemptEntries: new Map(),
    outputTrackedDisclosures: new Map(),
    outputFocusTargets: new Map(),
    actionsEl: null,
    detailsEl: null,
    detailsDl: null,
  };
}

function resetDetailOutputState(ds) {
  ds.outputLoadedKey = "";
  ds.outputFactoryId = "";
  ds.outputNodeSnapshot = null;
  ds.outputHasRendered = false;
  ds.outputLastError = false;
  ds.outputDisclosureOpen = new Map();
  ds.outputAttemptEntries = new Map();
  ds.outputTrackedDisclosures = new Map();
  ds.outputFocusTargets = new Map();
}

function abortOutputRequest() {
  state.outputRequestSeq++;
  if (state.outputController) {
    state.outputController.abort();
    state.outputController = null;
  }
}

function formatDelegateUsageText(usage) {
  if (!usage || typeof usage !== "object") return T.unavailable;
  const count = (v) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "unavailable");
  const model = typeof usage.model === "string" && usage.model
    ? `${usage.model}${usage.model_source ? ` (${usage.model_source})` : ""}`
    : "unavailable";
  const parts = [
    T.input_2(count(usage.input_tokens)),
    T.cached_input(count(usage.cached_input_tokens)),
    T.cache_write(count(usage.cache_write_tokens)),
    T.output(count(usage.output_tokens)),
    T.model_2(model),
  ];
  if (typeof usage.input_tokens === "number" && typeof usage.cached_input_tokens === "number") {
    const total = usage.input_tokens + usage.cached_input_tokens;
    if (total > 0) parts.push(T.cache_hit(Math.round((usage.cached_input_tokens / total) * 100)));
  }
  return parts.join(", ");
}

function delegateAuthText(d) {
  if (typeof d.auth !== "string" || !d.auth) return undefined;
  return d.auth === "api_key" && typeof d.provider === "string" && d.provider ? T.api_key_via(d.provider) : d.auth;
}

function renderDelegateOutputSection(del) {
  const sec = el("div", undefined, { class: "section" });
  const heading = el("h6", T.delegate);
  const isBypass = del.permission_posture === "bypass" || del.unbounded_external_effects === true;
  if (isBypass) heading.append(statusPill("needs_attention", T.unbounded_external_effects));
  sec.append(heading);
  const metaDl = el("dl", undefined, { class: "row" });
  const postureText = isBypass
    ? T.unbounded_external_effects_2(del.permission_posture)
    : String(del.permission_posture || "unavailable");
  const transcriptNode = el("span");
  if (typeof del.transcript_path === "string" && del.transcript_path) {
    transcriptNode.append(el("code", del.transcript_path));
  } else {
    transcriptNode.append(document.createTextNode(T.unavailable));
  }
  if (typeof del.transcript_sha256 === "string" && del.transcript_sha256) {
    transcriptNode.append(document.createTextNode(T.sha256(del.transcript_sha256)));
  }
  metaDl.append(
    factItem(T.harness, del.harness || T.unavailable),
    factItem(T.cli_version, del.cli_version || T.unavailable),
    factItem(T.permission_posture, postureText),
    ...(delegateAuthText(del) ? [factItem(T.auth_mode, delegateAuthText(del))] : []),
    factItem(T.error_class, del.error_class || T.none),
    ...(del.session_id ? [factItem(T.session_id, del.session_id)] : []),
    factItem(T.transcript, transcriptNode),
    factItem(T.usage, formatDelegateUsageText(del.usage)),
  );
  sec.append(metaDl);
  return sec;
}

function renderCommandOutputSection(cmd) {
  const cmdSec = el("div", undefined, { class: "section" });
  cmdSec.append(el("h6", T.command_output));
  const metaDl = el("dl", undefined, { class: "row" });
  metaDl.append(
    factItem(T.exit_code, cmd.exit_code === null || cmd.exit_code === undefined ? T.null : String(cmd.exit_code)),
    factItem(T.signal, cmd.signal || T.none),
    factItem(T.duration, cmd.duration_ms !== undefined ? T.ms(cmd.duration_ms) : T.unknown_not_provided),
    factItem(T.output_bytes, T.stdout_b_stderr_b(cmd.stdout_bytes ?? 0, cmd.stderr_bytes ?? 0)),
  );
  cmdSec.append(metaDl);
  if (cmd.spawn_error) {
    const errDiv = el("div", undefined, { class: "section" });
    errDiv.append(el("strong", T.spawn_error), el("div", cmd.spawn_error, { class: "output-text" }));
    cmdSec.append(errDiv);
  }
  if (cmd.termination_error) {
    const errDiv = el("div", undefined, { class: "section" });
    errDiv.append(el("strong", T.termination_error), el("div", cmd.termination_error, { class: "output-text" }));
    cmdSec.append(errDiv);
  }
  const streamsRow = el("div", undefined, { class: "row" });
  const outCol = el("div", undefined, { class: "col s12 m6" });
  outCol.append(el("strong", T.standard_output));
  outCol.append(typeof cmd.stdout_excerpt === "string" && cmd.stdout_excerpt.length > 0
    ? el("div", cmd.stdout_excerpt, { class: "output-text mono" })
    : el("p", T.no_standard_output_excerpt_recorded, { class: "grey-text text-darken-3" }));
  const errCol = el("div", undefined, { class: "col s12 m6" });
  errCol.append(el("strong", T.standard_error));
  errCol.append(typeof cmd.stderr_excerpt === "string" && cmd.stderr_excerpt.length > 0
    ? el("div", cmd.stderr_excerpt, { class: "output-text mono" })
    : el("p", T.no_standard_error_excerpt_recorded, { class: "grey-text text-darken-3" }));
  streamsRow.append(outCol, errCol);
  cmdSec.append(streamsRow);
  return cmdSec;
}

function renderBoundedTextListSection(title, listObj) {
  if (!listObj || !Array.isArray(listObj.items) || listObj.items.length === 0) return null;
  const sec = el("div", undefined, { class: "section" });
  sec.append(el("h6", title));
  const ul = el("ul", undefined, { class: "collection" });
  for (const item of listObj.items) {
    ul.append(el("li", item, { class: "collection-item output-text" }));
  }
  sec.append(ul);
  if (listObj.omitted_count > 0) {
    sec.append(el("p", listObj.omitted_marker || T.truncated_items_omitted(listObj.omitted_count), { class: "grey-text text-darken-3" }));
  }
  return sec;
}

function setDetailsOpen(detailsEl, shouldOpen) {
  if (!detailsEl) return;
  if (shouldOpen) {
    if (!detailsEl.hasAttribute("open")) detailsEl.setAttribute("open", "");
    if (!detailsEl.open) detailsEl.open = true;
  } else {
    if (detailsEl.hasAttribute("open")) detailsEl.removeAttribute("open");
    if (detailsEl.open) detailsEl.open = false;
  }
}

function getAttemptDisclosureKey(att, idx, seenKeys) {
  let baseKey;
  if (typeof att.attempt_id === "string" && att.attempt_id) {
    baseKey = `id:${att.attempt_id}`;
  } else if (typeof att.attempt_number === "number" && Number.isFinite(att.attempt_number)) {
    baseKey = `num:${att.attempt_number}`;
  } else {
    baseKey = `unverified:${idx}`;
  }
  let key = baseKey;
  if (seenKeys) {
    let dup = 1;
    while (seenKeys.has(key)) {
      key = `${baseKey}#${dup++}`;
    }
    seenKeys.add(key);
  }
  return key;
}

function syncOpenDisclosuresFromDom(ds) {
  if (!ds || !(ds.outputTrackedDisclosures instanceof Map)) return;
  for (const [key, tracked] of ds.outputTrackedDisclosures.entries()) {
    if (!tracked || !tracked.detailsEl) continue;
    const domOpen = Boolean(tracked.detailsEl.open);
    if (domOpen !== tracked.defaultOpen) {
      ds.outputDisclosureOpen.set(key, domOpen);
    } else {
      ds.outputDisclosureOpen.delete(key);
    }
  }
}

function getFocusedOutputKey(slot, ds) {
  if (!slot || !ds || !(ds.outputFocusTargets instanceof Map)) return null;
  const active = document.activeElement;
  if (!active || !slot.contains(active)) return null;
  for (const [focusKey, targetEl] of ds.outputFocusTargets.entries()) {
    if (targetEl === active) return focusKey;
  }
  return typeof active.getAttribute === "function" ? active.getAttribute("data-focus-key") : null;
}

function upsertSubDisclosure(existingSub, subKey, focusKey, headingText, isOpen, bodySig, buildBodyNodes, nextTrackedDisclosures, nextFocusTargets) {
  let entry = existingSub;
  if (!entry) {
    const details = el("details", undefined, { class: "collapsible" });
    const headingEl = el("h6", headingText, { class: "inline" });
    const summaryEl = el("summary", undefined, { class: "collapsible-header", "data-focus-key": focusKey });
    summaryEl.append(headingEl);
    const body = el("div", undefined, { class: "collapsible-body" });
    body.append(...buildBodyNodes());
    details.append(summaryEl, body);
    entry = { details, summaryEl, headingEl, body, bodySig };
  } else {
    setTextIfChanged(entry.headingEl, headingText);
    if (entry.bodySig !== bodySig) {
      entry.body.replaceChildren(...buildBodyNodes());
      entry.bodySig = bodySig;
    }
  }
  setDetailsOpen(entry.details, isOpen);
  nextTrackedDisclosures.set(subKey, { detailsEl: entry.details, defaultOpen: false });
  nextFocusTargets.set(focusKey, entry.summaryEl);
  return entry;
}

function buildAttemptBodyNodes(att, attKey, ds, existingEntry, nextTrackedDisclosures, nextFocusTargets) {
  const nodes = [];
  let outputsEntry = null;
  let artifactsEntry = null;

  if (att.evidence === "available") {
    const facts = el("dl", undefined, { class: "row" });
    facts.append(
      factItem(T.attempt_id, isAbsenceObject(att.attempt_id) ? absenceNode(att.attempt_id) : el("code", att.attempt_id)),
    );
    if (isAbsenceObject(att.attempt_number)) {
      facts.append(factItem(T.attempt_number, absenceNode(att.attempt_number)));
    }
    if (att.completed_at) facts.append(factItem(T.completed_at, att.completed_at));
    nodes.push(facts);

    const sumSec = el("div", undefined, { class: "section" });
    sumSec.append(el("h6", T.summary));
    sumSec.append(att.summary
      ? el("div", att.summary, { class: "output-text" })
      : el("p", T.no_summary_recorded, { class: "grey-text text-darken-3" }));
    nodes.push(sumSec);

    const detSec = el("div", undefined, { class: "section" });
    detSec.append(el("h6", T.detail));
    detSec.append(att.detail
      ? el("div", att.detail, { class: "output-text" })
      : el("p", T.no_detail_recorded, { class: "grey-text text-darken-3" }));
    nodes.push(detSec);

    if (att.command && typeof att.command === "object") {
      nodes.push(renderCommandOutputSection(att.command));
    }
    if (att.delegate && typeof att.delegate === "object") {
      nodes.push(renderDelegateOutputSection(att.delegate));
    }

    if (att.verification && Array.isArray(att.verification.items) && att.verification.items.length > 0) {
      const verSec = el("div", undefined, { class: "section" });
      verSec.append(el("h6", T.verification));
      const verList = el("ul", undefined, { class: "collection" });
      for (const item of att.verification.items) {
        const li = el("li", undefined, { class: "collection-item" });
        const head = el("div");
        head.append(
          statusPill(item.result, item.result),
          document.createTextNode(" "),
          el("code", item.check_id || T.unknown),
          document.createTextNode(` · ${item.applicability || T.unknown} · ${item.scope_kind || T.unknown}`),
        );
        if (item.completed_at) head.append(document.createTextNode(` · ${item.completed_at}`));
        li.append(head);
        if (item.reason) li.append(el("div", item.reason, { class: "output-text" }));
        verList.append(li);
      }
      verSec.append(verList);
      if (att.verification.omitted_count > 0) {
        verSec.append(el("p", att.verification.omitted_marker || T.truncated_items_omitted(att.verification.omitted_count), { class: "grey-text text-darken-3" }));
      }
      nodes.push(verSec);
    }

    const warnSec = renderBoundedTextListSection(T.warnings, att.warnings);
    if (warnSec) nodes.push(warnSec);

    const nextSec = renderBoundedTextListSection(T.next_steps, att.next_steps);
    if (nextSec) nodes.push(nextSec);

    if (typeof att.outputs_text === "string") {
      const outKey = `${attKey}:outputs`;
      const outFocusKey = `output:${outKey}`;
      const outOpen = ds?.outputDisclosureOpen?.has(outKey) ? Boolean(ds.outputDisclosureOpen.get(outKey)) : false;
      outputsEntry = upsertSubDisclosure(
        existingEntry?.outputsEntry || null,
        outKey,
        outFocusKey,
        T.structured_outputs,
        outOpen,
        att.outputs_text,
        () => [el("div", att.outputs_text, { class: "output-text mono" })],
        nextTrackedDisclosures,
        nextFocusTargets,
      );
      nodes.push(outputsEntry.details);
    }

    if (att.artifacts && Array.isArray(att.artifacts.items) && att.artifacts.items.length > 0) {
      const artKey = `${attKey}:artifacts`;
      const artFocusKey = `output:${artKey}`;
      const artOpen = ds?.outputDisclosureOpen?.has(artKey) ? Boolean(ds.outputDisclosureOpen.get(artKey)) : false;
      const artCount = att.artifacts.total_count ?? att.artifacts.items.length;
      const artSig = JSON.stringify(att.artifacts);
      artifactsEntry = upsertSubDisclosure(
        existingEntry?.artifactsEntry || null,
        artKey,
        artFocusKey,
        T.artifacts(artCount),
        artOpen,
        artSig,
        () => {
          const artList = el("ul", undefined, { class: "collection" });
          for (const art of att.artifacts.items) {
            const li = el("li", undefined, { class: "collection-item" });
            const head = el("div");
            const label = art.action ? `${art.type || "artifact"} (${art.action})` : (art.type || "artifact");
            head.append(el("strong", label));
            if (art.missing) {
              head.append(document.createTextNode(" "), statusPill("unavailable", T.missing));
            }
            li.append(head);
            li.append(art.description
              ? el("div", art.description, { class: "output-text" })
              : el("p", T.no_description_recorded, { class: "grey-text text-darken-3" }));
            artList.append(li);
          }
          const bodyNodes = [artList];
          if (att.artifacts.omitted_count > 0) {
            bodyNodes.push(el("p", att.artifacts.omitted_marker || T.truncated_items_omitted(att.artifacts.omitted_count), { class: "grey-text text-darken-3" }));
          }
          return bodyNodes;
        },
        nextTrackedDisclosures,
        nextFocusTargets,
      );
      nodes.push(artifactsEntry.details);
    }

    if (typeof att.omitted_characters === "number" && att.omitted_characters > 0) {
      nodes.push(el("p", T.truncated_character_omitted(att.omitted_characters, att.omitted_characters === 1 ? "" : "s"), { class: "grey-text text-darken-3" }));
    }
  } else {
    nodes.push(absenceNode(att));
    if (isAbsenceObject(att.attempt_number)) {
      const facts = el("dl", undefined, { class: "row" });
      facts.append(factItem(T.attempt_number, absenceNode(att.attempt_number)));
      nodes.push(facts);
    }
    if (att.disposition_reason) {
      const dispSec = el("div", undefined, { class: "section" });
      dispSec.append(el("h6", T.disposition_reason));
      dispSec.append(el("div", att.disposition_reason, { class: "output-text" }));
      nodes.push(dispSec);
    }
    if (att.error_message) {
      const errSec = el("div", undefined, { class: "section" });
      errSec.append(el("h6", T.recorded_error));
      errSec.append(el("div", att.error_message, { class: "output-text" }));
      nodes.push(errSec);
    }
    if (att.causes && Array.isArray(att.causes.items) && att.causes.items.length > 0) {
      const causesSec = el("div", undefined, { class: "section" });
      causesSec.append(el("h6", T.causes));
      causesSec.append(buildTable(
        T.attempt_causes,
        [T.source_node, T.state, T.reason, T.check],
        att.causes.items.map((c) => [
          el("code", c.node_id),
          statusPill(c.state),
          el("div", c.reason, { class: "output-text" }),
          c.check ? `${c.check.name} (${c.check.evidence})` : "—",
        ]),
      ));
      if (att.causes.omitted_count > 0) {
        causesSec.append(el("p", att.causes.omitted_marker || T.truncated_items_omitted(att.causes.omitted_count), { class: "grey-text text-darken-3" }));
      }
      nodes.push(causesSec);
    }
    if (att.command && typeof att.command === "object") {
      nodes.push(renderCommandOutputSection(att.command));
    }
    if (att.delegate && typeof att.delegate === "object") {
      nodes.push(renderDelegateOutputSection(att.delegate));
    }
    if (typeof att.omitted_characters === "number" && att.omitted_characters > 0) {
      nodes.push(el("p", T.truncated_character_omitted(att.omitted_characters, att.omitted_characters === 1 ? "" : "s"), { class: "grey-text text-darken-3" }));
    }
  }
  return { nodes, outputsEntry, artifactsEntry };
}

function upsertAttemptDisclosure(att, attKey, isOpen, defaultOpen, ds, existingEntry, nextTrackedDisclosures, nextFocusTargets) {
  const attemptHeading = typeof att.attempt_number === "number"
    ? T.attempt_of(att.attempt_number, att.max_attempts ?? "?")
    : T.attempt_number_unverified_of(att.max_attempts ?? "?");
  const statusLabel = att.status_text || att.status;
  const summarySig = JSON.stringify([attemptHeading, att.status, statusLabel]);
  const bodySig = JSON.stringify(att);
  const focusKey = `output:${attKey}`;

  const summaryChildren = () => [
    el("strong", attemptHeading, { role: "heading", "aria-level": "5" }),
    document.createTextNode(" "),
    statusPill(att.status, statusLabel),
  ];

  let entry = existingEntry;
  if (!entry) {
    const details = el("details", undefined, { class: "collapsible" });
    const summaryEl = el("summary", undefined, { class: "collapsible-header", "data-focus-key": focusKey });
    summaryEl.append(...summaryChildren());
    const body = el("div", undefined, { class: "collapsible-body" });
    const built = buildAttemptBodyNodes(att, attKey, ds, null, nextTrackedDisclosures, nextFocusTargets);
    body.append(...built.nodes);
    details.append(summaryEl, body);
    entry = {
      details,
      summaryEl,
      body,
      summarySig,
      bodySig,
      outputsEntry: built.outputsEntry,
      artifactsEntry: built.artifactsEntry,
    };
  } else {
    if (entry.summarySig !== summarySig) {
      entry.summaryEl.replaceChildren(...summaryChildren());
      entry.summarySig = summarySig;
    }
    if (entry.bodySig !== bodySig) {
      const built = buildAttemptBodyNodes(att, attKey, ds, entry, nextTrackedDisclosures, nextFocusTargets);
      entry.body.replaceChildren(...built.nodes);
      entry.bodySig = bodySig;
      entry.outputsEntry = built.outputsEntry;
      entry.artifactsEntry = built.artifactsEntry;
    } else {
      if (entry.outputsEntry) {
        const outKey = `${attKey}:outputs`;
        const outFocusKey = `output:${outKey}`;
        const outOpen = ds?.outputDisclosureOpen?.has(outKey) ? Boolean(ds.outputDisclosureOpen.get(outKey)) : false;
        setDetailsOpen(entry.outputsEntry.details, outOpen);
        nextTrackedDisclosures.set(outKey, { detailsEl: entry.outputsEntry.details, defaultOpen: false });
        nextFocusTargets.set(outFocusKey, entry.outputsEntry.summaryEl);
      }
      if (entry.artifactsEntry) {
        const artKey = `${attKey}:artifacts`;
        const artFocusKey = `output:${artKey}`;
        const artOpen = ds?.outputDisclosureOpen?.has(artKey) ? Boolean(ds.outputDisclosureOpen.get(artKey)) : false;
        setDetailsOpen(entry.artifactsEntry.details, artOpen);
        nextTrackedDisclosures.set(artKey, { detailsEl: entry.artifactsEntry.details, defaultOpen: false });
        nextFocusTargets.set(artFocusKey, entry.artifactsEntry.summaryEl);
      }
    }
  }
  setDetailsOpen(entry.details, isOpen);
  nextTrackedDisclosures.set(attKey, { detailsEl: entry.details, defaultOpen });
  nextFocusTargets.set(focusKey, entry.summaryEl);
  return entry;
}

function reconcileSlotChildren(slot, targetNodes) {
  const targetSet = new Set(targetNodes);
  for (const child of Array.from(slot.children)) {
    if (!targetSet.has(child)) {
      child.remove();
    }
  }
  for (let i = 0; i < targetNodes.length; i++) {
    const want = targetNodes[i];
    const cur = slot.children[i] || null;
    if (cur !== want) {
      slot.insertBefore(want, cur);
    }
  }
}

function renderAttemptOutputBody(slot, data, errorInfo, ds) {
  syncOpenDisclosuresFromDom(ds);
  const focusedKey = getFocusedOutputKey(slot, ds);
  slot.setAttribute("aria-busy", "false");
  if (ds) {
    ds.outputHasRendered = true;
    ds.outputLastError = Boolean(errorInfo) || !data || typeof data !== "object";
  }

  const clearRenderedEntries = () => {
    if (!ds) return;
    ds.outputAttemptEntries = new Map();
    ds.outputTrackedDisclosures = new Map();
    ds.outputFocusTargets = new Map();
  };

  if (errorInfo) {
    clearRenderedEntries();
    slot.replaceChildren(errorBanner(errorInfo.status, errorInfo.message, errorInfo.detail));
    return;
  }
  if (!data || typeof data !== "object") {
    clearRenderedEntries();
    slot.replaceChildren(absenceNode({ absence: "evidence unavailable", explanation: T.attempt_output_response_was_empty_or_i }));
    return;
  }
  const attempts = Array.isArray(data.attempts)
    ? data.attempts.filter((a) => a && typeof a === "object")
    : (data.latest_attempt && typeof data.latest_attempt === "object" ? [data.latest_attempt] : []);
  if (attempts.length === 0) {
    clearRenderedEntries();
    const nodes = [];
    if (data.steering) nodes.push(renderSteeringNotesSection(data.steering, data.node_id));
    nodes.push(absenceNode(isAbsenceObject(data)
      ? data
      : { absence: "evidence unavailable", explanation: data.explanation || T.attempt_output_evidence_is_unavailable }));
    slot.replaceChildren(...nodes);
    return;
  }

  const seenKeys = new Set();
  const nextAttemptEntries = new Map();
  const nextTrackedDisclosures = new Map();
  const nextFocusTargets = new Map();
  const nodes = [];
  if (data.steering) nodes.push(renderSteeringNotesSection(data.steering, data.node_id));

  attempts.forEach((att, idx) => {
    const attKey = getAttemptDisclosureKey(att, idx, seenKeys);
    const defaultOpen = idx === 0;
    const isOpen = ds?.outputDisclosureOpen?.has(attKey)
      ? Boolean(ds.outputDisclosureOpen.get(attKey))
      : defaultOpen;
    const existingEntry = ds?.outputAttemptEntries?.get(attKey) || null;
    const entry = upsertAttemptDisclosure(att, attKey, isOpen, defaultOpen, ds, existingEntry, nextTrackedDisclosures, nextFocusTargets);
    nextAttemptEntries.set(attKey, entry);
    nodes.push(entry.details);
  });

  if (isAbsenceObject(data.total_attempts)) {
    const totalWrap = el("p");
    totalWrap.append(absenceNode(data.total_attempts));
    nodes.push(totalWrap);
  }
  if (typeof data.omitted_attempts === "number" && data.omitted_attempts > 0) {
    nodes.push(el("p", data.omitted_marker || T.truncated_attempt_omitted(data.omitted_attempts, data.omitted_attempts === 1 ? "" : "s"), { class: "grey-text text-darken-3" }));
  }

  if (ds) {
    ds.outputAttemptEntries = nextAttemptEntries;
    ds.outputTrackedDisclosures = nextTrackedDisclosures;
    ds.outputFocusTargets = nextFocusTargets;
  }
  reconcileSlotChildren(slot, nodes);

  if (focusedKey && ds?.outputFocusTargets?.has(focusedKey)) {
    const focusTarget = ds.outputFocusTargets.get(focusedKey);
    if (focusTarget && document.activeElement !== focusTarget) {
      focusTarget.focus({ preventScroll: true });
    }
  }
}

async function requestNodeOutput(factoryId, nodeId, ds, nodeSnapshot, options) {
  abortOutputRequest();
  const slot = ds.outputBody;
  if (!slot) return;
  const outputKey = `${factoryId}\u0000${nodeId}`;
  ds.outputLoadedKey = "";
  ds.outputLastError = false;
  ds.outputFactoryId = factoryId;
  ds.outputNodeSnapshot = nodeSnapshot || null;
  const url = outputApiUrl(factoryId, nodeId);
  if (!url) {
    renderAttemptOutputBody(slot, null, {
      status: null,
      message: T.invalid_factory_or_node_identifier,
      detail: T.unable_to_request_attempt_output_witho,
    }, ds);
    ds.outputLoadedKey = outputKey;
    return;
  }
  const seq = ++state.outputRequestSeq;
  const controller = new AbortController();
  state.outputController = controller;
  slot.setAttribute("aria-busy", "true");
  if (!ds.outputHasRendered) {
    slot.replaceChildren(el("p", T.loading_attempt_output));
  }
  try {
    const data = await fetchJsonStrict(url, controller.signal);
    if (seq !== state.outputRequestSeq || factoryId !== state.selectedFactoryId || nodeId !== state.selectedGraphNodeId || state.activeView !== "live") return;
    if (!matchesSelectedOutputTarget(data, factoryId, nodeId)) {
      const gotFactory = data && typeof data === "object" && typeof data.factory_id === "string" ? data.factory_id : "missing";
      const gotNode = data && typeof data === "object" && typeof data.node_id === "string" ? data.node_id : "missing";
      renderAttemptOutputBody(slot, null, {
        status: null,
        message: T.output_response_did_not_match_the_sele,
        detail: T.expected_factory_node_but_received(factoryId, nodeId, gotFactory, gotNode),
      }, ds);
      ds.outputLoadedKey = outputKey;
      return;
    }
    renderAttemptOutputBody(slot, data, null, ds);
    ds.outputLoadedKey = outputKey;
    if (options?.announceOnFinish && state.liveDom?.announcer && state.liveDom.factoryId === factoryId) {
      const msg = resolveFinishedOutputAnnouncement(nodeId, data, nodeSnapshot);
      if (msg) setTextIfChanged(state.liveDom.announcer, msg);
    }
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (seq !== state.outputRequestSeq || factoryId !== state.selectedFactoryId || nodeId !== state.selectedGraphNodeId || state.activeView !== "live") return;
    renderAttemptOutputBody(slot, null, {
      status: err?.status || null,
      message: err?.message || T.failed_to_load_attempt_output,
      detail: err?.detail || T.unable_to_fetch_attempt_output_from_th,
    }, ds);
    ds.outputLoadedKey = outputKey;
  } finally {
    if (seq === state.outputRequestSeq && state.outputController === controller) {
      state.outputController = null;
    }
  }
}

function buildDetailHeaderNodes(node) {
  const nodes = [
    el("strong", node.id, { class: "mono" }),
    statusPill(node.status, node.status_text || node.status),
  ];
  if (node.kind) nodes.push(el("span", node.kind, { class: `chip ${toneClasses("muted")}` }));
  if (node.parked) nodes.push(el("span", T.parked, { class: `chip ${toneClasses("warn")}` }));
  return nodes;
}

function buildDetailFactNodes(node, att) {
  const items = [];
  if (att) {
    items.push(
      factItem(T.attempt_id, isAbsenceObject(att.attempt_id) ? absenceNode(att.attempt_id) : el("code", att.attempt_id)),
      factItem(T.attempt_count, T.of(att.attempt_number ?? "?", att.max_attempts ?? "?")),
      factItem(T.instance_id, el("code", att.instance_id)),
      factItem(T.process_state, att.process_state),
      factItem(T.resource_state, att.resource_state),
    );
    if (att.result_status) items.push(factItem(T.result_status, att.result_status));
    if (att.summary) items.push(factItem(T.summary, att.summary));
    if (att.command) {
      items.push(factItem(T.command_outcome, T.exit_signal_duration_ms(att.command.exit_code ?? T.null, att.command.signal ?? T.none, att.command.duration_ms)));
    }
    if (Array.isArray(att.waiting_on) && att.waiting_on.length) {
      items.push(factItem(T.waiting_on, att.waiting_on.join(", ")));
    }
    if (att.loop) {
      items.push(factItem(T.review_loop, T.attempt(att.loop.attempt, att.loop.max_attempts, att.loop.finalized ? T.finalized : T.not_finalized, att.loop.last_verdict ? T.last_verdict(att.loop.last_verdict) : "")));
    }
  }
  if (node.join) {
    items.push(factItem(T.join_policy, `${node.join.policy} (${(node.join.sources || []).join(", ")})`));
  }
  return items;
}

function buildTimestampFactNodes(att) {
  const items = [];
  if (att.started_at) items.push(factItem(T.started_at, att.started_at));
  if (att.updated_at) items.push(factItem(T.updated_at, att.updated_at));
  if (att.completed_at) items.push(factItem(T.completed_at, att.completed_at));
  if (att.waiting_for_human_since) items.push(factItem(T.waiting_for_human_since, att.waiting_for_human_since));
  return items;
}

function patchLiveNodeDetail(detailEl, node, boundVersion, detailState, options) {
  const ds = detailState || createDetailState();
  if (!ds.headingEl) {
    ds.headingEl = el("h3", T.selected_node, { class: "card-title" });
    detailEl.replaceChildren(ds.headingEl);
  }
  if (!node) {
    if (ds.mode !== "empty") {
      abortOutputRequest();
      detailEl.replaceChildren(ds.headingEl);
      ds.bodyPlaceholder = el("p", T.select_a_node_in_the_graph_click_or_pr);
      detailEl.append(ds.bodyPlaceholder);
      ds.mode = "empty";
      ds.nodeId = null;
      ds.sigs = Object.create(null);
      ds.headerEl = null;
      ds.reasonEl = null;
      ds.factsDl = null;
      ds.causesWrap = null;
      ds.outputSec = null;
      ds.outputBody = null;
      resetDetailOutputState(ds);
      ds.actionsEl = null;
      ds.detailsEl = null;
      ds.detailsDl = null;
    }
    return ds;
  }

  const att = node.current_attempt && typeof node.current_attempt === "object" ? node.current_attempt : null;
  const cfgLink = node.configuration_link || (node.configuration_url ? { href: node.configuration_url, node_id: node.id, version: boundVersion } : null);
  const hasTimestamps = Boolean(att && (att.started_at || att.updated_at || att.completed_at || att.waiting_for_human_since));
  const nextSigs = {
    header: JSON.stringify([node.id, node.status, node.status_text, node.kind, Boolean(node.parked)]),
    reason: typeof node.reason === "string" ? node.reason : "",
    facts: JSON.stringify({
      att: att ? {
        id: att.attempt_id,
        n: att.attempt_number,
        max: att.max_attempts,
        inst: att.instance_id,
        ps: att.process_state,
        rs: att.resource_state,
        res: att.result_status,
        sum: att.summary,
        cmd: att.command,
        wo: att.waiting_on,
        loop: att.loop,
      } : null,
      join: node.join || null,
    }),
    causes: att && Array.isArray(att.causes) && att.causes.length ? JSON.stringify(att.causes) : "",
    actions: JSON.stringify(cfgLink ? { cfgLink, bv: boundVersion } : null),
    timestamps: hasTimestamps ? JSON.stringify([att.started_at, att.updated_at, att.completed_at, att.waiting_for_human_since]) : "",
  };

  if (ds.mode !== "node" || ds.nodeId !== node.id) {
    ds.mode = "node";
    ds.nodeId = node.id;
    ds.sigs = nextSigs;
    ds.bodyPlaceholder = null;
    ds.headerEl = el("div");
    ds.headerEl.append(...buildDetailHeaderNodes(node));
    ds.reasonEl = nextSigs.reason ? el("p", nextSigs.reason) : null;
    ds.factsDl = el("dl", undefined, { class: "row" });
    ds.factsDl.append(...buildDetailFactNodes(node, att));
    ds.causesWrap = nextSigs.causes
      ? buildTable(T.node_blocker_failure_causes, [T.source_node, T.state, T.reason, T.check], att.causes.map((c) => [
        el("code", c.node_id),
        statusPill(c.state),
        c.reason,
        c.check ? `${c.check.name} (${c.check.evidence})` : "—",
      ]))
      : null;
    ds.outputSec = el("section", undefined, { class: "card", "aria-live": "off" });
    const outputCardBody = el("div", undefined, { class: "card-content" });
    outputCardBody.append(el("h4", T.attempt_output, { class: "card-title" }));
    ds.outputBody = el("div", undefined, { "aria-busy": "false" });
    outputCardBody.append(ds.outputBody);
    ds.outputSec.append(outputCardBody);
    resetDetailOutputState(ds);
    ds.actionsEl = el("div", undefined, { class: "section" });
    if (cfgLink && isAbsenceObject(cfgLink)) {
      ds.actionsEl.append(absenceNode(cfgLink));
    } else if (cfgLink && typeof cfgLink.href === "string") {
      ds.actionsEl.append(buildLink(T.view_configuration_for_in(node.id, cfgLink.version || boundVersion || T.bound_version), cfgLink.href, "btn teal darken-3 white-text"));
    }
    if (hasTimestamps) {
      ds.detailsEl = el("details", undefined, { class: "collapsible" });
      ds.detailsEl.append(el("summary", T.optional_attempt_timestamps, { class: "collapsible-header" }));
      const tsBody = el("div", undefined, { class: "collapsible-body" });
      ds.detailsDl = el("dl", undefined, { class: "row" });
      ds.detailsDl.append(...buildTimestampFactNodes(att));
      tsBody.append(ds.detailsDl);
      ds.detailsEl.append(tsBody);
    } else {
      ds.detailsEl = null;
      ds.detailsDl = null;
    }
    const children = [ds.headingEl, ds.headerEl];
    if (ds.reasonEl) children.push(ds.reasonEl);
    children.push(ds.factsDl);
    if (ds.causesWrap) children.push(ds.causesWrap);
    children.push(ds.outputSec);
    children.push(ds.actionsEl);
    if (ds.detailsEl) children.push(ds.detailsEl);
    detailEl.replaceChildren(...children);
    void requestNodeOutput(state.selectedFactoryId, node.id, ds, node);
    return ds;
  }

  if (nextSigs.header !== ds.sigs.header) {
    ds.headerEl.replaceChildren(...buildDetailHeaderNodes(node));
  }
  if (nextSigs.reason !== ds.sigs.reason) {
    if (nextSigs.reason) {
      if (ds.reasonEl) {
        setTextIfChanged(ds.reasonEl, nextSigs.reason);
      } else {
        ds.reasonEl = el("p", nextSigs.reason);
        detailEl.insertBefore(ds.reasonEl, ds.factsDl);
      }
    } else if (ds.reasonEl) {
      ds.reasonEl.remove();
      ds.reasonEl = null;
    }
  }
  if (nextSigs.facts !== ds.sigs.facts) {
    ds.factsDl.replaceChildren(...buildDetailFactNodes(node, att));
  }
  if (nextSigs.causes !== ds.sigs.causes) {
    if (ds.causesWrap) {
      ds.causesWrap.remove();
      ds.causesWrap = null;
    }
    if (nextSigs.causes) {
      ds.causesWrap = buildTable(T.node_blocker_failure_causes, [T.source_node, T.state, T.reason, T.check], att.causes.map((c) => [
        el("code", c.node_id),
        statusPill(c.state),
        c.reason,
        c.check ? `${c.check.name} (${c.check.evidence})` : "—",
      ]));
      detailEl.insertBefore(ds.causesWrap, ds.outputSec || ds.actionsEl);
    }
  }
  if (nextSigs.actions !== ds.sigs.actions) {
    ds.actionsEl.replaceChildren();
    if (cfgLink && isAbsenceObject(cfgLink)) {
      ds.actionsEl.append(absenceNode(cfgLink));
    } else if (cfgLink && typeof cfgLink.href === "string") {
      ds.actionsEl.append(buildLink(T.view_configuration_for_in(node.id, cfgLink.version || boundVersion || T.bound_version), cfgLink.href, "btn teal darken-3 white-text"));
    }
  }
  if (nextSigs.timestamps !== ds.sigs.timestamps) {
    if (hasTimestamps) {
      if (ds.detailsEl && ds.detailsDl) {
        ds.detailsDl.replaceChildren(...buildTimestampFactNodes(att));
      } else {
        if (ds.detailsEl) ds.detailsEl.remove();
        ds.detailsEl = el("details", undefined, { class: "collapsible" });
        ds.detailsEl.append(el("summary", T.optional_attempt_timestamps, { class: "collapsible-header" }));
        const tsBody = el("div", undefined, { class: "collapsible-body" });
        ds.detailsDl = el("dl", undefined, { class: "row" });
        ds.detailsDl.append(...buildTimestampFactNodes(att));
        tsBody.append(ds.detailsDl);
        ds.detailsEl.append(tsBody);
        detailEl.append(ds.detailsEl);
      }
    } else if (ds.detailsEl) {
      ds.detailsEl.remove();
      ds.detailsEl = null;
      ds.detailsDl = null;
    }
  }
  ds.sigs = nextSigs;
  const outputKey = `${state.selectedFactoryId}\u0000${node.id}`;
  const prevFactoryId = ds.outputFactoryId;
  const isSameFactory = prevFactoryId === state.selectedFactoryId;
  const needsRefetch = shouldRefetchNodeOutput(ds.outputNodeSnapshot, node, {
    prevFactoryId,
    nextFactoryId: state.selectedFactoryId,
  });
  ds.outputNodeSnapshot = node;
  ds.outputFactoryId = state.selectedFactoryId;
  const retryOnError = Boolean(options?.retryOutputOnError && ds.outputLastError && !state.outputController);
  if (needsRefetch || retryOnError || (ds.outputLoadedKey !== outputKey && !state.outputController)) {
    void requestNodeOutput(state.selectedFactoryId, node.id, ds, node, {
      announceOnFinish: needsRefetch && isSameFactory,
    });
  }
  return ds;
}

function layoutGraphNodes(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const inbound = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    if (e.kind !== "feedback" && byId.has(e.from) && byId.has(e.to)) {
      inbound.get(e.to).push(e.from);
    }
  }
  const rankMemo = new Map();
  const visiting = new Set();
  function rankOf(id) {
    if (rankMemo.has(id)) return rankMemo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let r = 0;
    for (const src of inbound.get(id) || []) {
      r = Math.max(r, rankOf(src) + 1);
    }
    visiting.delete(id);
    rankMemo.set(id, r);
    return r;
  }
  const columns = new Map();
  for (const n of nodes) {
    const r = rankOf(n.id);
    if (!columns.has(r)) columns.set(r, []);
    columns.get(r).push(n.id);
  }
  const maxRows = Math.max(1, ...Array.from(columns.values()).map((c) => c.length));
  const colCount = Math.max(1, columns.size);
  const nodeW = 220;
  const nodeH = 74;
  const colGap = 350;
  const rowGap = 132;
  const padX = 48;
  const padY = 48;
  const positions = new Map();
  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  sortedCols.forEach((colKey, colIdx) => {
    const ids = columns.get(colKey);
    ids.forEach((id, rowIdx) => {
      positions.set(id, {
        x: padX + colIdx * colGap,
        y: padY + rowIdx * rowGap,
        w: nodeW,
        h: nodeH,
      });
    });
  });
  return {
    positions,
    width: Math.max(540, padX * 2 + (colCount - 1) * colGap + nodeW),
    height: Math.max(260, padY * 2 + (maxRows - 1) * rowGap + nodeH + 70),
  };
}

function buildKeyedEdges(edges) {
  const seen = new Map();
  return edges.map((edge) => {
    const base = edge.kind === "feedback"
      ? `fb:${edge.from}\u0000${edge.to}\u0000${edge.field ?? ""}`
      : `dep:${edge.from}\u0000${edge.to}\u0000${edge.dependency_policy ?? ""}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { key: count === 0 ? base : `${base}#${count}`, edge };
  });
}

function computeEdgeRenderData(edge, idx, positions) {
  const a = positions.get(edge.from);
  const b = positions.get(edge.to);
  if (!a || !b) return null;
  if (edge.kind === "feedback") {
    const startX = a.x + a.w / 2;
    const startY = a.y + a.h;
    const endX = b.x + b.w / 2;
    const endY = b.y + b.h;
    const arcY = Math.max(startY, endY) + 46 + (idx % 2) * 18;
    const mx = (startX + endX) / 2;
    const my = arcY - 6;
    const lblText = T.feedback_max(edge.reject || T.reject, edge.to, edge.max_revisions ?? "?");
    const lblW = Math.min(260, lblText.length * 6.5 + 14);
    return {
      pathClass: "edge-feedback",
      d: `M ${startX} ${startY} C ${startX} ${arcY}, ${endX} ${arcY}, ${endX} ${endY}`,
      markerEnd: "url(#arrow-feedback)",
      bgX: mx - lblW / 2,
      bgY: my - 11,
      bgW: lblW,
      bgH: 16,
      textX: mx,
      textY: my + 1,
      lblText,
    };
  }
  const x1 = a.x + a.w;
  const y1 = a.y + a.h / 2;
  const x2 = b.x;
  const y2 = b.y + b.h / 2;
  const cx1 = x1 + (x2 - x1) * 0.45;
  const cx2 = x2 - (x2 - x1) * 0.45;
  const pol = edge.dependency_policy === "require_success"
    ? "require"
    : (edge.dependency_policy === "allow_partial" ? "partial" : "unknown");
  const st = edge.state || "unknown";
  const lblText = `${st} (${pol})`;
  const lblW = lblText.length * 6.2 + 12;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2 - 8;
  return {
    pathClass: `edge-dep ${pol === "partial" ? "edge-allow-partial" : ""} edge-${st}`,
    d: `M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`,
    markerEnd: pol === "partial" ? "url(#arrow-partial)" : "url(#arrow-solid)",
    bgX: mx - lblW / 2,
    bgY: my - 11,
    bgW: lblW,
    bgH: 15,
    textX: mx,
    textY: my,
    lblText,
  };
}

function createGraphController(initialGraph, detailEl, initialBoundVersion) {
  let currentBoundVersion = initialGraph.bound_version || initialBoundVersion;
  let initialLayout = layoutGraphNodes(
    Array.isArray(initialGraph.nodes) ? initialGraph.nodes : [],
    Array.isArray(initialGraph.edges) ? initialGraph.edges : [],
  );
  let initialBox = { x: 0, y: 0, width: initialLayout.width, height: initialLayout.height };
  let viewBox = { ...initialBox };
  const detailState = createDetailState();

  const wrapper = el("section", undefined, { class: "card" });
  const cardBody = el("div", undefined, { class: "card-content" });
  const heading = el("h3", T.run_graph_topology_bound(initialGraph.topology || T.unknown, currentBoundVersion || T.unknown), { class: "card-title" });
  cardBody.append(heading);

  const legend = el("div", undefined, { class: "row grey-text text-darken-3" });
  legend.append(
    el("div", T.dependency_require_success_solid_line_, { class: "col s12 m6" }),
    el("div", T.dependency_allow_partial_dashed_line_h, { class: "col s12 m6" }),
    el("div", T.feedback_edge_dotted_dashed_loop_arc_d, { class: "col s12 m6" }),
    el("div", T.join_node_join_badge_multiple_inbound_, { class: "col s12 m6" }),
  );
  cardBody.append(legend);

  const stage = el("div", undefined, { class: "section" });
  const svg = svgEl("svg", {
    class: "graph-svg",
    viewBox: `${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`,
    role: "group",
    "aria-label": T.run_graph_diagram_use_0_and_arrow_keys,
    tabindex: "0",
  });

  function applyBox() {
    svg.setAttribute("viewBox", `${Math.round(viewBox.x)} ${Math.round(viewBox.y)} ${Math.max(120, Math.round(viewBox.width))} ${Math.max(80, Math.round(viewBox.height))}`);
  }
  function zoomBy(factor) {
    const cx = viewBox.x + viewBox.width / 2;
    const cy = viewBox.y + viewBox.height / 2;
    viewBox.width = Math.max(180, Math.min(initialBox.width * 4, viewBox.width * factor));
    viewBox.height = Math.max(120, Math.min(initialBox.height * 4, viewBox.height * factor));
    viewBox.x = cx - viewBox.width / 2;
    viewBox.y = cy - viewBox.height / 2;
    applyBox();
  }
  function panBy(dx, dy) {
    viewBox.x += dx;
    viewBox.y += dy;
    applyBox();
  }
  function resetBox() {
    viewBox = { ...initialBox };
    applyBox();
  }

  const toolbar = el("div", undefined, { class: "section", role: "toolbar", "aria-label": T.graph_zoom_and_pan_controls });
  const btnIn = el("button", T.zoom_in, { type: "button", class: "btn-flat teal-text text-darken-3" });
  const btnOut = el("button", T.zoom_out, { type: "button", class: "btn-flat teal-text text-darken-3" });
  const btnReset = el("button", T.reset_0, { type: "button", class: "btn-flat teal-text text-darken-3" });
  const btnLeft = el("button", T.pan_left, { type: "button", class: "btn-flat teal-text text-darken-3" });
  const btnRight = el("button", T.pan_right, { type: "button", class: "btn-flat teal-text text-darken-3" });
  const btnUp = el("button", T.pan_up, { type: "button", class: "btn-flat teal-text text-darken-3" });
  const btnDown = el("button", T.pan_down, { type: "button", class: "btn-flat teal-text text-darken-3" });
  btnIn.addEventListener("click", () => zoomBy(0.8));
  btnOut.addEventListener("click", () => zoomBy(1.25));
  btnReset.addEventListener("click", resetBox);
  btnLeft.addEventListener("click", () => panBy(-60, 0));
  btnRight.addEventListener("click", () => panBy(60, 0));
  btnUp.addEventListener("click", () => panBy(0, -60));
  btnDown.addEventListener("click", () => panBy(0, 60));
  toolbar.append(
    btnIn,
    document.createTextNode(" "),
    btnOut,
    document.createTextNode(" "),
    btnReset,
    document.createTextNode(" "),
    btnLeft,
    document.createTextNode(" "),
    btnUp,
    document.createTextNode(" "),
    btnDown,
    document.createTextNode(" "),
    btnRight,
  );
  cardBody.append(toolbar);

  const defs = svgEl("defs");
  const mSolid = svgEl("marker", { id: "arrow-solid", markerWidth: "10", markerHeight: "10", refX: "9", refY: "5", orient: "auto", markerUnits: "userSpaceOnUse" });
  mSolid.append(svgEl("path", { d: "M0,1 L9,5 L0,9 Z", fill: "#455a64" }));
  const mPartial = svgEl("marker", { id: "arrow-partial", markerWidth: "10", markerHeight: "10", refX: "9", refY: "5", orient: "auto", markerUnits: "userSpaceOnUse" });
  mPartial.append(svgEl("path", { d: "M1,1 L9,5 L1,9 Z", fill: "#ffffff", stroke: "#455a64", "stroke-width": "1.5" }));
  const mFeedback = svgEl("marker", { id: "arrow-feedback", markerWidth: "10", markerHeight: "10", refX: "9", refY: "5", orient: "auto", markerUnits: "userSpaceOnUse" });
  mFeedback.append(svgEl("path", { d: "M0,5 L5,1 L10,5 L5,9 Z", fill: "#bf360c" }));
  defs.append(mSolid, mPartial, mFeedback);

  const edgesLayer = svgEl("g", { class: "graph-edges-layer" });
  const nodesLayer = svgEl("g", { class: "graph-nodes-layer" });
  svg.append(defs, edgesLayer, nodesLayer);

  const edgeEntries = new Map();
  const nodeEntries = new Map();
  let edgeOrder = [];
  let nodeOrder = [];

  function selectNodeById(nodeId) {
    const reselectedSame = state.selectedGraphNodeId === nodeId;
    state.selectedGraphNodeId = nodeId;
    for (const [id, entry] of nodeEntries.entries()) {
      const active = id === nodeId;
      entry.g.classList.toggle("selected", active);
      setAttrIfChanged(entry.g, "aria-pressed", active ? "true" : "false");
    }
    const target = nodeEntries.get(nodeId)?.nodeData || null;
    patchLiveNodeDetail(detailEl, target, currentBoundVersion, detailState, {
      retryOutputOnError: reselectedSame,
    });
  }

  function createEdgeEntry(key, renderData) {
    const g = svgEl("g", { "data-edge-key": key });
    const path = svgEl("path", {
      class: renderData.pathClass,
      d: renderData.d,
      "marker-end": renderData.markerEnd,
    });
    const bg = svgEl("rect", {
      class: "edge-label-bg",
      x: renderData.bgX,
      y: renderData.bgY,
      width: renderData.bgW,
      height: renderData.bgH,
      rx: 3,
    });
    const text = svgEl("text", {
      class: "edge-label-text",
      x: renderData.textX,
      y: renderData.textY,
    }, renderData.lblText);
    g.append(path, bg, text);
    return { g, path, bg, text };
  }

  function updateEdgeEntry(entry, renderData) {
    setAttrIfChanged(entry.path, "class", renderData.pathClass);
    setAttrIfChanged(entry.path, "d", renderData.d);
    setAttrIfChanged(entry.path, "marker-end", renderData.markerEnd);
    setAttrIfChanged(entry.bg, "x", renderData.bgX);
    setAttrIfChanged(entry.bg, "y", renderData.bgY);
    setAttrIfChanged(entry.bg, "width", renderData.bgW);
    setAttrIfChanged(entry.bg, "height", renderData.bgH);
    setAttrIfChanged(entry.text, "x", renderData.textX);
    setAttrIfChanged(entry.text, "y", renderData.textY);
    setTextIfChanged(entry.text, renderData.lblText);
  }

  function buildNodeAttrsAndText(n, pos) {
    const meta = resolveStatusMeta(n.status, n.status_text || undefined);
    const statusLabel = meta.label;
    const isSelected = state.selectedGraphNodeId === n.id;
    return {
      gClass: `graph-node status-${n.status || "unknown"}${isSelected ? " selected" : ""}`,
      ariaPressed: isSelected ? "true" : "false",
      ariaLabel: `${n.id}${n.join ? " (join)" : ""}: ${statusLabel}${n.reason ? `. ${n.reason}` : ""}`,
      rectX: pos.x,
      rectY: pos.y,
      rectW: pos.w,
      rectH: pos.h,
      hasJoin: Boolean(n.join),
      joinPoints: `${pos.x - 7},${pos.y + pos.h / 2} ${pos.x},${pos.y + pos.h / 2 - 7} ${pos.x + 7},${pos.y + pos.h / 2} ${pos.x},${pos.y + pos.h / 2 + 7}`,
      titleX: pos.x + 12,
      titleY: pos.y + 22,
      titleText: n.join ? T.join_2(n.id) : n.id,
      statusX: pos.x + 12,
      statusY: pos.y + 43,
      statusText: `${meta.symbol} ${statusLabel}`,
      metaX: pos.x + 12,
      metaY: pos.y + 61,
      metaText: n.current_attempt?.loop
        ? T.attempt_4(n.kind || T.unknown, n.current_attempt.loop.attempt, n.current_attempt.loop.max_attempts)
        : `${n.kind || "unknown"}`,
    };
  }

  function createNodeEntry(n, pos) {
    const d = buildNodeAttrsAndText(n, pos);
    const g = svgEl("g", {
      class: d.gClass,
      tabindex: "0",
      role: "button",
      "aria-pressed": d.ariaPressed,
      "aria-label": d.ariaLabel,
      "data-node-id": n.id,
      "data-focus-key": `graph-node:${n.id}`,
    });
    const rect = svgEl("rect", { class: "node-box", x: d.rectX, y: d.rectY, width: d.rectW, height: d.rectH, rx: 6 });
    g.append(rect);
    let joinPoly = null;
    if (d.hasJoin) {
      joinPoly = svgEl("polygon", { points: d.joinPoints, fill: "#37474f" });
      g.append(joinPoly);
    }
    const titleEl = svgEl("text", { class: "node-title", x: d.titleX, y: d.titleY }, d.titleText);
    const statusEl = svgEl("text", { class: "node-status-line", x: d.statusX, y: d.statusY }, d.statusText);
    const metaEl = svgEl("text", { class: "node-meta-line", x: d.metaX, y: d.metaY }, d.metaText);
    g.append(titleEl, statusEl, metaEl);

    const entry = { g, rect, joinPoly, titleEl, statusEl, metaEl, nodeData: n };
    g.addEventListener("click", () => selectNodeById(entry.nodeData.id));
    g.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectNodeById(entry.nodeData.id);
      }
    });
    return entry;
  }

  function updateNodeEntry(entry, n, pos) {
    entry.nodeData = n;
    const d = buildNodeAttrsAndText(n, pos);
    setAttrIfChanged(entry.g, "class", d.gClass);
    setAttrIfChanged(entry.g, "aria-pressed", d.ariaPressed);
    setAttrIfChanged(entry.g, "aria-label", d.ariaLabel);
    setAttrIfChanged(entry.rect, "x", d.rectX);
    setAttrIfChanged(entry.rect, "y", d.rectY);
    setAttrIfChanged(entry.rect, "width", d.rectW);
    setAttrIfChanged(entry.rect, "height", d.rectH);
    if (d.hasJoin) {
      if (entry.joinPoly) {
        setAttrIfChanged(entry.joinPoly, "points", d.joinPoints);
      } else {
        entry.joinPoly = svgEl("polygon", { points: d.joinPoints, fill: "#37474f" });
        entry.g.insertBefore(entry.joinPoly, entry.titleEl);
      }
    } else if (entry.joinPoly) {
      entry.joinPoly.remove();
      entry.joinPoly = null;
    }
    setAttrIfChanged(entry.titleEl, "x", d.titleX);
    setAttrIfChanged(entry.titleEl, "y", d.titleY);
    setTextIfChanged(entry.titleEl, d.titleText);
    setAttrIfChanged(entry.statusEl, "x", d.statusX);
    setAttrIfChanged(entry.statusEl, "y", d.statusY);
    setTextIfChanged(entry.statusEl, d.statusText);
    setAttrIfChanged(entry.metaEl, "x", d.metaX);
    setAttrIfChanged(entry.metaEl, "y", d.metaY);
    setTextIfChanged(entry.metaEl, d.metaText);
  }

  function reconcileLayerOrder(layer, orderedElements) {
    for (let i = 0; i < orderedElements.length; i++) {
      const want = orderedElements[i];
      const cur = layer.children[i] || null;
      if (cur !== want) {
        layer.insertBefore(want, cur);
      }
    }
  }

  function applyGraph(graph, boundVersion) {
    currentBoundVersion = graph.bound_version || boundVersion;
    setTextIfChanged(heading, T.run_graph_topology_bound(graph.topology || T.unknown, currentBoundVersion || T.unknown));
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const edges = Array.isArray(graph.edges) ? graph.edges : [];
    const layout = layoutGraphNodes(nodes, edges);
    initialBox = { x: 0, y: 0, width: layout.width, height: layout.height };

    const keyedEdges = buildKeyedEdges(edges)
      .map((item, idx) => ({ ...item, renderData: computeEdgeRenderData(item.edge, idx, layout.positions) }))
      .filter((item) => item.renderData !== null);
    const edgeDiff = planKeyedDiff(edgeOrder, keyedEdges, (item) => item.key);
    for (const k of edgeDiff.removedKeys) {
      const entry = edgeEntries.get(k);
      if (entry) {
        entry.g.remove();
        edgeEntries.delete(k);
      }
    }
    for (const kept of edgeDiff.kept) {
      const entry = edgeEntries.get(kept.key);
      if (entry) updateEdgeEntry(entry, kept.item.renderData);
    }
    const newEdgeEntries = [];
    for (const added of edgeDiff.added) {
      const entry = createEdgeEntry(added.key, added.item.renderData);
      edgeEntries.set(added.key, entry);
      newEdgeEntries.push(entry.g);
    }
    if (edgeDiff.orderChanged) {
      reconcileLayerOrder(edgesLayer, keyedEdges.map((k) => edgeEntries.get(k.key).g));
    } else if (newEdgeEntries.length) {
      edgesLayer.append(...newEdgeEntries);
    }
    edgeOrder = keyedEdges.map((k) => k.key);

    const visibleNodes = nodes.filter((n) => layout.positions.has(n.id));
    const nodeDiff = planKeyedDiff(nodeOrder, visibleNodes, (n) => n.id);
    for (const k of nodeDiff.removedKeys) {
      const entry = nodeEntries.get(k);
      if (entry) {
        entry.g.remove();
        nodeEntries.delete(k);
      }
    }
    for (const kept of nodeDiff.kept) {
      const entry = nodeEntries.get(kept.key);
      const pos = layout.positions.get(kept.key);
      if (entry && pos) updateNodeEntry(entry, kept.item, pos);
    }
    const newNodeElements = [];
    for (const added of nodeDiff.added) {
      const pos = layout.positions.get(added.key);
      if (!pos) continue;
      const entry = createNodeEntry(added.item, pos);
      nodeEntries.set(added.key, entry);
      newNodeElements.push(entry.g);
    }
    if (nodeDiff.orderChanged) {
      reconcileLayerOrder(nodesLayer, visibleNodes.map((n) => nodeEntries.get(n.id).g));
    } else if (newNodeElements.length) {
      nodesLayer.append(...newNodeElements);
    }
    nodeOrder = visibleNodes.map((n) => n.id);

    const selected = visibleNodes.find((n) => n.id === state.selectedGraphNodeId) || null;
    if (state.selectedGraphNodeId && !selected) state.selectedGraphNodeId = "";
    patchLiveNodeDetail(detailEl, selected, currentBoundVersion, detailState);
  }

  let drag = null;
  svg.addEventListener("pointerdown", (e) => {
    if (e.target instanceof Element && e.target.closest(".graph-node")) return;
    drag = { x: e.clientX, y: e.clientY };
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const scale = viewBox.width / Math.max(1, svg.clientWidth);
    viewBox.x -= (e.clientX - drag.x) * scale;
    viewBox.y -= (e.clientY - drag.y) * scale;
    drag.x = e.clientX;
    drag.y = e.clientY;
    applyBox();
  });
  svg.addEventListener("pointerup", () => { drag = null; });
  svg.addEventListener("pointercancel", () => { drag = null; });
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    zoomBy(e.deltaY > 0 ? 1.12 : 0.88);
  }, { passive: false });
  svg.addEventListener("keydown", (e) => {
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(0.8); }
    else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1.25); }
    else if (e.key === "0") { e.preventDefault(); resetBox(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); panBy(-60, 0); }
    else if (e.key === "ArrowRight") { e.preventDefault(); panBy(60, 0); }
    else if (e.key === "ArrowUp") { e.preventDefault(); panBy(0, -60); }
    else if (e.key === "ArrowDown") { e.preventDefault(); panBy(0, 60); }
  });

  stage.append(svg);
  cardBody.append(stage);
  wrapper.append(cardBody);
  applyGraph(initialGraph, initialBoundVersion);
  return {
    wrapper,
    patch: applyGraph,
  };
}

function buildLiveFactsList(data) {
  const run = data?.run || null;
  const hasRun = hasVerifiedRunIdentity(data);
  const boundVersion = (hasRun && typeof run.bound_version === "string" && run.bound_version)
    ? run.bound_version
    : (typeof data?.graph?.bound_version === "string" && data.graph.bound_version ? data.graph.bound_version : null);
  const stateVal = typeof data?.state === "string" && data.state.trim() ? data.state : "uncertain";
  const list = [
    {
      key: "live-state",
      label: legacyLabelOf("liveState"),
      sig: stateVal,
      build: () => statusPill(stateVal),
    },
    {
      key: "bound-version",
      label: legacyLabelOf("boundVersion"),
      sig: JSON.stringify(boundVersion ? [boundVersion, data?.current_version] : resolveLiveBoundVersionAbsence(data)),
      build: () => (boundVersion
        ? (boundVersion !== data?.current_version
          ? T.differs_from_current(boundVersion, data?.current_version || T.unknown)
          : T.matches_current(boundVersion))
        : absenceNode(resolveLiveBoundVersionAbsence(data))),
    },
    {
      key: "current-version",
      label: legacyLabelOf("currentVersion"),
      sig: String(data?.current_version ?? ""),
      build: () => data?.current_version,
    },
    {
      key: "run-identity",
      label: legacyLabelOf("runIdentity"),
      sig: JSON.stringify(hasRun ? [run.run_id, run.attempt_id] : resolveLiveRunIdentityAbsence(data)),
      build: () => (hasRun
        ? T.attempt_5(run.run_id, run.attempt_id ?? T.unknown)
        : absenceNode(resolveLiveRunIdentityAbsence(data))),
    },
    {
      key: "checked-at",
      label: legacyLabelOf("checkedAt"),
      sig: String(data?.checked_at ?? ""),
      build: () => data?.checked_at,
    },
  ];
  if (data?.deleted) {
    list.push({
      key: "deleted-at",
      label: T.deleted_at,
      sig: String(data?.deletion?.deleted_at ?? ""),
      build: () => data?.deletion?.deleted_at || T.unknown_not_provided,
    });
  }
  if (hasRun) {
    list.push(
      { key: "run-outcome", label: legacyLabelOf("runResult"), sig: String(data.outcome ?? ""), build: () => statusPill(data.outcome) },
      { key: "execution-settlement", label: legacyLabelOf("wrapUp"), sig: String(data.settlement ?? ""), build: () => statusPill(data.settlement) },
      { key: "capacity-release", label: legacyLabelOf("capacity"), sig: String(data.capacity_release ?? ""), build: () => statusPill(data.capacity_release) },
    );
  }
  return list;
}

function liveBoundVersion(data) {
  const run = data?.run || null;
  const hasRun = hasVerifiedRunIdentity(data);
  return (hasRun && typeof run.bound_version === "string" && run.bound_version)
    ? run.bound_version
    : (typeof data?.graph?.bound_version === "string" && data.graph.bound_version ? data.graph.bound_version : null);
}

function buildLiveLeadList(data) {
  const boundVersion = liveBoundVersion(data);
  const words = LABELS.values;
  const list = [
    {
      key: "lead-version",
      label: labelOf("boundVersion"),
      hint: "boundVersion",
      sig: JSON.stringify(boundVersion ? [boundVersion, data?.current_version] : resolveLiveBoundVersionAbsence(data)),
      build: () => (boundVersion
        ? (boundVersion !== data?.current_version
          ? words.runningVersionDiffers(boundVersion, data?.current_version)
          : words.runningVersion(boundVersion))
        : absenceNode(resolveLiveBoundVersionAbsence(data))),
    },
  ];
  if (hasVerifiedRunIdentity(data)) {
    list.push({
      key: "lead-result",
      label: labelOf("runResult"),
      hint: "runResult",
      sig: JSON.stringify([data.outcome ?? "", data.settlement ?? ""]),
      build: () => plainResultNode(data),
    });
  }
  return list;
}

/* Details opens by itself for damaged, uncertain or unavailable evidence, or a bound version that differs from the current one. */
function liveDetailsNeedOpen(data) {
  const stateVal = typeof data?.state === "string" && data.state.trim() ? data.state : "uncertain";
  if (stateVal === "uncertain" || isEvidenceTrouble(data?.evidence) || isEvidenceTrouble(data?.graph?.evidence)) return true;
  if (data?.run && isAbsenceObject(data.run) && data.run.absence === "evidence unavailable") return true;
  const bound = liveBoundVersion(data);
  return Boolean(bound && data?.current_version && bound !== data.current_version);
}

function liveBannerTitle(stateVal, hasRun) {
  if (stateVal === "deleted") return T.deleted_factory_permanently_retired;
  if (stateVal === "ended") return hasRun ? T.ended_run_not_active : T.factory_live_state_ended;
  if (stateVal === "running" && hasRun) return T.verified_released_run;
  return T.factory_live_state(stateVal);
}

function updateLiveStateBannerEl(bannerEl, stateVal, hasRun, reasonText) {
  const meta = resolveBannerMeta(stateVal, undefined);
  setAttrIfChanged(bannerEl, "class", T.card_panel(toneClasses(meta.tone)));
  const head = bannerEl.firstChild;
  const pill = head.children[0];
  setAttrIfChanged(pill, "class", T.chip(toneClasses(meta.tone)));
  setTextIfChanged(pill, `${meta.symbol} ${meta.label}`);
  const titleText = liveBannerTitle(stateVal, hasRun);
  let titleEl = head.children[1] || null;
  if (titleText) {
    if (!titleEl) {
      titleEl = el("strong", titleText);
      head.append(titleEl);
    } else {
      setTextIfChanged(titleEl, titleText);
    }
  } else if (titleEl) {
    titleEl.remove();
  }
  let reasonEl = bannerEl.children[1] || null;
  if (reasonText) {
    if (!reasonEl) {
      reasonEl = el("p", reasonText);
      bannerEl.append(reasonEl);
    } else {
      setTextIfChanged(reasonEl, reasonText);
    }
  } else if (reasonEl) {
    reasonEl.remove();
  }
}

function syncStaleSlot(staleSlot, stale, prevStaleSig) {
  const nextSig = stale ? JSON.stringify(stale) : "";
  if (nextSig === prevStaleSig) return nextSig;
  if (!stale) {
    staleSlot.replaceChildren();
    return "";
  }
  const reasonLine = T.last_successful_check_failure(stale.lastCheckedAt || T.unknown_not_provided, stale.reason || T.refresh_failed, stale.detail ? ` — ${stale.detail}` : "");
  const staleBanner = banner("stale", T.stale, T.showing_last_good_snapshot_refresh_fai, reasonLine);
  staleSlot.replaceChildren(staleBanner);
  return nextSig;
}

function syncBlockerSlot(blockerSlot, launchBlocker, prevSig) {
  const nextSig = launchBlocker && typeof launchBlocker === "object" ? JSON.stringify(launchBlocker) : "";
  if (nextSig === prevSig) return nextSig;
  if (!nextSig) {
    blockerSlot.replaceChildren();
    return "";
  }
  blockerSlot.replaceChildren(
    banner("blocked", T.launch_blocker, T.queue_head_blocked(launchBlocker.kind || T.unknown), launchBlocker.explanation),
  );
  return nextSig;
}

function syncHeadSlot(headSlot, headStatus, prevSig) {
  const nextSig = headStatus && typeof headStatus === "object" ? JSON.stringify(headStatus) : "";
  if (nextSig === prevSig) return nextSig;
  const block = renderHeadStatusBlock(headStatus);
  if (block) headSlot.replaceChildren(block);
  else headSlot.replaceChildren();
  return nextSig;
}

function syncSteeringSlot(steeringSlot, steering, prevSig) {
  const nextSig = steering && typeof steering === "object" ? JSON.stringify(steering) : "";
  if (nextSig === prevSig) return nextSig;
  steeringSlot.replaceChildren(renderSteeringNotesSection(steering));
  return nextSig;
}

function syncFactsGrid(factsEl, factNodesMap, factOrderRef, data, buildList = buildLiveFactsList) {
  const nextFacts = buildList(data);
  const diff = planKeyedDiff(factOrderRef.order, nextFacts, (f) => f.key);
  for (const k of diff.removedKeys) {
    const entry = factNodesMap.get(k);
    if (entry) {
      entry.box.remove();
      factNodesMap.delete(k);
    }
  }
  for (const kept of diff.kept) {
    const entry = factNodesMap.get(kept.key);
    if (entry && entry.sig !== kept.item.sig) {
      const val = kept.item.build();
      entry.dd.replaceChildren(val instanceof Node ? val : renderValue(val));
      entry.sig = kept.item.sig;
    }
  }
  const newBoxes = [];
  for (const added of diff.added) {
    const box = factItem(added.item.label, added.item.build(), added.item.hint);
    const dd = box.querySelector("dd") || box.children[1];
    factNodesMap.set(added.key, { box, dd, sig: added.item.sig });
    newBoxes.push(box);
  }
  if (diff.orderChanged) {
    nextFacts.forEach((f, i) => {
      const box = factNodesMap.get(f.key).box;
      const cur = factsEl.children[i] || null;
      if (cur !== box) factsEl.insertBefore(box, cur);
    });
  } else if (newBoxes.length) {
    factsEl.append(...newBoxes);
  }
  factOrderRef.order = nextFacts.map((f) => f.key);
}

function mountOrPatchLiveView(data, transition, stale) {
  dom.content.setAttribute("aria-live", "off");
  const hasRun = hasVerifiedRunIdentity(data);
  const stateVal = typeof data?.state === "string" && data.state.trim() ? data.state : "uncertain";
  const boundVersion = (hasRun && typeof data.run.bound_version === "string" && data.run.bound_version)
    ? data.run.bound_version
    : (typeof data?.graph?.bound_version === "string" && data.graph.bound_version ? data.graph.bound_version : null);
  const runKey = getLiveRunKey(data);
  const canPatch = Boolean(
    state.liveDom
    && state.liveDom.factoryId === state.selectedFactoryId
    && transition?.mode !== "next-run"
    && transition?.mode !== "replace",
  );

  if (!canPatch) {
    abortOutputRequest();
    if (transition?.clearSelection) state.selectedGraphNodeId = "";
    const staleSlot = el("div");
    const announcer = el("div", undefined, { class: "sr-only", "aria-live": "polite" });
    const stateBanner = banner(stateVal, undefined, liveBannerTitle(stateVal, hasRun), data?.reason);
    const blockerSlot = el("div");
    const leadEl = el("dl", undefined, { class: "row" });
    const leadNodesMap = new Map();
    const leadOrderRef = { order: [] };
    const factsEl = el("dl", undefined, { class: "row" });
    const factNodesMap = new Map();
    const factOrderRef = { order: [] };
    const headSlot = el("div");
    const steeringSlot = el("div");
    const graphSlot = el("div");

    const staleSig = syncStaleSlot(staleSlot, stale, null);
    const blockerSig = syncBlockerSlot(blockerSlot, data?.launch_blocker, null);
    syncFactsGrid(leadEl, leadNodesMap, leadOrderRef, data, buildLiveLeadList);
    syncFactsGrid(factsEl, factNodesMap, factOrderRef, data);
    const detailsNeeded = liveDetailsNeedOpen(data);
    const detailsEl = detailsDisclosure(T.run_evidence, [factsEl], detailsNeeded);
    const headSig = syncHeadSlot(headSlot, data?.head_status, null);
    const steeringSig = syncSteeringSlot(steeringSlot, data?.steering, null);

    let graphCtrl = null;
    let fallbackGraphSig = "";
    if (hasRenderableGraph(data)) {
      const detailPanel = el("section", undefined, { class: "card", "aria-live": "polite" });
      const detailBody = el("div", undefined, { class: "card-content" });
      detailPanel.append(detailBody);
      graphCtrl = createGraphController(data.graph, detailBody, boundVersion);
      graphSlot.append(graphCtrl.wrapper, detailPanel);
    } else {
      const graphFallback = resolveLiveGraphBanner(data, stateVal);
      fallbackGraphSig = JSON.stringify(graphFallback);
      graphSlot.append(banner(graphFallback.pillKey, undefined, T.run_graph, graphFallback.reason));
    }

    dom.content.replaceChildren(staleSlot, announcer, stateBanner, blockerSlot, leadEl, detailsEl, headSlot, steeringSlot, graphSlot);
    if (transition?.mode === "next-run") {
      setTextIfChanged(announcer, T.switched_to_run(data.run?.run_id || T.unknown, stateVal));
    }
    state.liveDom = {
      factoryId: state.selectedFactoryId,
      runKey,
      staleSlot,
      staleSig,
      hadStale: Boolean(stale),
      announcer,
      lastAnnouncedState: stateVal,
      stateBanner,
      blockerSlot,
      blockerSig,
      leadEl,
      leadNodesMap,
      leadOrderRef,
      factsEl,
      factNodesMap,
      factOrderRef,
      detailsEl,
      detailsNeeded,
      headSlot,
      headSig,
      steeringSlot,
      steeringSig,
      graphSlot,
      graphCtrl,
      fallbackGraphSig,
    };
    return;
  }

  const ld = state.liveDom;
  ld.runKey = runKey;
  ld.staleSig = syncStaleSlot(ld.staleSlot, stale, ld.staleSig);
  updateLiveStateBannerEl(ld.stateBanner, stateVal, hasRun, data?.reason);
  ld.blockerSig = syncBlockerSlot(ld.blockerSlot, data?.launch_blocker, ld.blockerSig);
  syncFactsGrid(ld.leadEl, ld.leadNodesMap, ld.leadOrderRef, data, buildLiveLeadList);
  syncFactsGrid(ld.factsEl, ld.factNodesMap, ld.factOrderRef, data);
  /* Open Details when trouble first appears; afterwards the operator's own open/closed choice survives the poll. */
  const detailsNeeded = liveDetailsNeedOpen(data);
  if (detailsNeeded && !ld.detailsNeeded) setDetailsOpen(ld.detailsEl, true);
  ld.detailsNeeded = detailsNeeded;
  ld.headSig = syncHeadSlot(ld.headSlot, data?.head_status, ld.headSig);
  ld.steeringSig = syncSteeringSlot(ld.steeringSlot, data?.steering, ld.steeringSig);

  if (hasRenderableGraph(data)) {
    ld.fallbackGraphSig = "";
    if (ld.graphCtrl) {
      ld.graphCtrl.patch(data.graph, boundVersion);
    } else {
      const detailPanel = el("section", undefined, { class: "card", "aria-live": "polite" });
      const detailBody = el("div", undefined, { class: "card-content" });
      detailPanel.append(detailBody);
      ld.graphCtrl = createGraphController(data.graph, detailBody, boundVersion);
      ld.graphSlot.replaceChildren(ld.graphCtrl.wrapper, detailPanel);
    }
  } else {
    if (ld.graphCtrl) {
      abortOutputRequest();
      ld.graphCtrl = null;
    }
    const graphFallback = resolveLiveGraphBanner(data, stateVal);
    const nextFallbackSig = JSON.stringify(graphFallback);
    if (nextFallbackSig !== ld.fallbackGraphSig) {
      ld.fallbackGraphSig = nextFallbackSig;
      ld.graphSlot.replaceChildren(banner(graphFallback.pillKey, undefined, T.run_graph, graphFallback.reason));
    }
  }

  const hasStaleNow = Boolean(stale);
  if (hasStaleNow && !ld.hadStale) {
    setTextIfChanged(ld.announcer, T.live_graph_is_stale_last_check(stale.reason, stale.lastCheckedAt || T.unknown));
  } else if (!hasStaleNow && ld.hadStale) {
    setTextIfChanged(ld.announcer, T.live_connection_recovered_state(stateVal));
  } else if (stateVal !== ld.lastAnnouncedState) {
    setTextIfChanged(ld.announcer, T.factory_live_state_changed_to(stateVal));
  }
  ld.hadStale = hasStaleNow;
  ld.lastAnnouncedState = stateVal;
}

function renderLiveView(container, data) {
  if (container === dom.content) {
    mountOrPatchLiveView(data, null, null);
    return;
  }
  const hasRun = hasVerifiedRunIdentity(data);
  const boundVersion = (hasRun && typeof data.run.bound_version === "string" && data.run.bound_version)
    ? data.run.bound_version
    : (typeof data?.graph?.bound_version === "string" && data.graph.bound_version ? data.graph.bound_version : null);
  const stateVal = typeof data?.state === "string" && data.state.trim() ? data.state : "uncertain";
  container.append(banner(stateVal, undefined, liveBannerTitle(stateVal, hasRun), data?.reason));
  if (data?.launch_blocker && typeof data.launch_blocker === "object") {
    container.append(banner("blocked", T.launch_blocker, T.queue_head_blocked(data.launch_blocker.kind || T.unknown), data.launch_blocker.explanation));
  }
  const lead = el("dl", undefined, { class: "row" });
  for (const f of buildLiveLeadList(data)) {
    lead.append(factItem(f.label, f.build(), f.hint));
  }
  const facts = el("dl", undefined, { class: "row" });
  for (const f of buildLiveFactsList(data)) {
    facts.append(factItem(f.label, f.build()));
  }
  container.append(lead, detailsDisclosure(T.run_evidence, [facts], liveDetailsNeedOpen(data)));
  const headBlock = renderHeadStatusBlock(data?.head_status);
  if (headBlock) container.append(headBlock);
  container.append(renderSteeringNotesSection(data?.steering));
  if (hasRenderableGraph(data)) {
    const detailPanel = el("section", undefined, { class: "card", "aria-live": "polite" });
    const detailBody = el("div", undefined, { class: "card-content" });
    detailPanel.append(detailBody);
    container.append(createGraphController(data.graph, detailBody, boundVersion).wrapper, detailPanel);
  } else {
    const graphFallback = resolveLiveGraphBanner(data, stateVal);
    container.append(banner(graphFallback.pillKey, undefined, T.run_graph, graphFallback.reason));
  }
}

function renderInspectNodeCard(node, isTarget) {
  const card = el("article", undefined, {
    id: safeNodeDomId(node.anchor, node.id),
    tabindex: "-1",
    class: isTarget ? "card blue-grey lighten-5 z-depth-3" : "card",
  });
  const cardBody = el("div", undefined, { class: "card-content" });
  const title = el("h4", undefined, { class: "card-title" });
  const kindPill = node.kind === "command"
    ? statusPill("active", T.command_2)
    : node.kind === "delegate"
      ? statusPill("active", T.delegate_3)
      : (node.kind === "agent" ? statusPill("running", T.agent) : statusPill(node.kind));
  title.append(el("span", node.id, { class: "mono" }), document.createTextNode(" "), kindPill);
  cardBody.append(title);
  if (node.kind_explanation) cardBody.append(el("p", node.kind_explanation, { class: "grey-text text-darken-3" }));

  const facts = el("dl", undefined, { class: "row" });
  facts.append(
    factItem(T.persona, isAbsenceObject(node.persona)
      ? absenceNode(node.persona)
      : (node.persona && typeof node.persona === "object" && node.persona.name ? String(node.persona.name) : statusPill(undefined))),
    factItem(T.model, isAbsenceObject(node.model)
      ? absenceNode(node.model)
      : (node.model && typeof node.model === "object" && node.model.id ? T.thinking(node.model.id, node.model.thinking || T.unknown_not_provided) : statusPill(undefined))),
    factItem(T.command, isAbsenceObject(node.command)
      ? absenceNode(node.command)
      : (node.command && typeof node.command === "object" && node.command.executable
        ? el("code", `${node.command.executable} ${(Array.isArray(node.command.args) ? node.command.args : []).join(" ")}`.trim())
        : statusPill(undefined))),
    ...(node.delegate && typeof node.delegate === "object"
      ? [factItem(T.delegate_2, (() => {
        const d = node.delegate;
        const wrap = el("span");
        const parts = [
          T.harness_2(d.harness || T.unavailable),
          T.posture(d.permission_posture || T.unavailable),
          ...(delegateAuthText(d) ? [T.auth(delegateAuthText(d))] : []),
          T.revision(d.revision || T.unavailable),
          T.inactivity_s(d.inactivity_s ?? T.unavailable),
        ];
        if (d.model) parts.push(T.model_2(d.model));
        if (d.effort) parts.push(T.effort(d.effort));
        wrap.append(document.createTextNode(parts.join(", ")));
        if (d.permission_posture === "bypass" || d.unbounded_external_effects === true) {
          wrap.append(document.createTextNode(" "), statusPill("needs_attention", T.unbounded_external_effects));
        }
        return wrap;
      })())]
      : []),
  );

  const depsNode = isAbsenceObject(node.dependencies)
    ? absenceNode(node.dependencies)
    : (node.dependencies && typeof node.dependencies === "object"
      ? (() => {
        const items = Array.isArray(node.dependencies.items) ? node.dependencies.items : [];
        if (!items.length) return el("span");
        const ul = el("ul", undefined, { class: "collection" });
        for (const item of items) {
          const li = el("li", undefined, { class: "collection-item" });
          li.append(renderNodeLinkOrAbsence(item));
          ul.append(li);
        }
        return ul;
      })()
      : absenceNode({ absence: "evidence unavailable", explanation: T.dependency_list_was_not_provided }));
  facts.append(factItem(T.dependencies, depsNode));

  const joinNode = isAbsenceObject(node.join)
    ? absenceNode(node.join)
    : (node.join && typeof node.join === "object"
      ? (() => {
        const wrap = el("div");
        wrap.append(el("span", T.policy(node.join.policy || T.unknown_not_provided)));
        const sources = Array.isArray(node.join.sources) ? node.join.sources : [];
        if (sources.length) {
          const ul = el("ul", undefined, { class: "collection" });
          for (const src of sources) {
            const li = el("li", undefined, { class: "collection-item" });
            li.append(renderNodeLinkOrAbsence(src));
            ul.append(li);
          }
          wrap.append(ul);
        }
        return wrap;
      })()
      : absenceNode({ absence: "evidence unavailable", explanation: T.join_policy_was_not_provided }));
  facts.append(factItem(T.join, joinNode));

  const decNode = isAbsenceObject(node.decision)
    ? absenceNode(node.decision)
    : (node.decision && typeof node.decision === "object"
      ? (() => {
        const wrap = el("div");
        wrap.append(el("p", node.decision.explanation || T.approve_reject(node.decision.field || T.unknown_2, node.decision.approve ?? "?", node.decision.reject ?? "?")));
        const meta = el("div");
        meta.append(document.createTextNode(T.feedback_target_2), renderNodeLinkOrAbsence(node.decision.feedback_target_link || node.decision.feedback_target));
        wrap.append(meta);
        if (Array.isArray(node.decision.loop_body_links) && node.decision.loop_body_links.length) {
          const lb = el("div");
          lb.append(document.createTextNode(T.loop_body));
          node.decision.loop_body_links.forEach((lnk, idx) => {
            if (idx > 0) lb.append(document.createTextNode(", "));
            lb.append(renderNodeLinkOrAbsence(lnk));
          });
          wrap.append(lb);
        }
        wrap.append(el("div", T.max_revisions_on_exhausted(node.decision.max_revisions ?? T.unknown_not_provided, node.decision.max_revisions_source || T.unknown_not_provided, node.decision.on_exhausted || T.unknown_not_provided)));
        return wrap;
      })()
      : absenceNode({ absence: "evidence unavailable", explanation: T.decision_configuration_was_not_provide }));
  facts.append(factItem(T.decision, decNode));

  facts.append(factItem(T.feedback_target, renderNodeLinkOrAbsence(node.feedback_target)));
  facts.append(factItem(T.required_checks, isAbsenceObject(node.required_checks)
    ? absenceNode(node.required_checks)
    : (node.required_checks && Array.isArray(node.required_checks.items) ? node.required_checks.items.join(", ") : statusPill(undefined))));
  cardBody.append(facts);

  const opt = el("details", undefined, { class: "collapsible", ...(isTarget ? { open: true } : {}) });
  opt.append(el("summary", T.optional_node_policies_limits, { class: "collapsible-header" }));
  const optBody = el("div", undefined, { class: "collapsible-body" });
  const pf = el("dl", undefined, { class: "row" });
  const pol = node.policies && typeof node.policies === "object" ? node.policies : {};
  pf.append(
    factItem(T.tools_policy, pol.tools?.explanation || renderValue(pol.tools)),
    factItem(T.skills_policy, pol.skills?.explanation || renderValue(pol.skills)),
    factItem(T.extensions_policy, pol.extensions?.explanation || renderValue(pol.extensions)),
    factItem(T.dependency_policy, isAbsenceObject(pol.dependency)
      ? absenceNode(pol.dependency)
      : (pol.dependency && typeof pol.dependency === "object"
        ? `${pol.dependency.policy || "Unknown (not provided)"} — ${pol.dependency.explanation || ""}`
        : absenceNode({ absence: "evidence unavailable", explanation: T.dependency_policy_was_not_provided }))),
    factItem(T.intervention_policy, isAbsenceObject(pol.intervention)
      ? absenceNode(pol.intervention)
      : (pol.intervention && typeof pol.intervention === "object"
        ? T.choices_2(pol.intervention.explanation || "", (Array.isArray(pol.intervention.choices) ? pol.intervention.choices : []).map((c) => `${c.choice_id} (${c.label})`).join(", "))
        : absenceNode({ absence: "evidence unavailable", explanation: T.intervention_policy_was_not_provided }))),
    factItem(T.task_timeout, isAbsenceObject(node.limits?.task_timeout_ms)
      ? absenceNode(node.limits.task_timeout_ms)
      : (node.limits?.task_timeout_ms && typeof node.limits.task_timeout_ms === "object"
        ? T.ms_3(node.limits.task_timeout_ms.value ?? T.unknown_2, node.limits.task_timeout_ms.inherited ? T.inherited : T.node_3)
        : absenceNode({ absence: "evidence unavailable", explanation: T.task_timeout_was_not_provided }))),
    factItem(T.dependency_wait_timeout, isAbsenceObject(node.limits?.dependency_wait_timeout_ms)
      ? absenceNode(node.limits.dependency_wait_timeout_ms)
      : (node.limits?.dependency_wait_timeout_ms && typeof node.limits.dependency_wait_timeout_ms === "object"
        ? T.ms_3(node.limits.dependency_wait_timeout_ms.value ?? T.unknown_2, node.limits.dependency_wait_timeout_ms.inherited ? T.inherited : T.node_3)
        : absenceNode({ absence: "evidence unavailable", explanation: T.dependency_wait_timeout_was_not_provid }))),
  );
  optBody.append(pf);
  opt.append(optBody);
  cardBody.append(opt);
  card.append(cardBody);
  return card;
}

/* Details opens by itself for damaged, uncertain or unavailable inspection evidence. */
function inspectDetailsNeedOpen(data, curVer, cap) {
  if (isEvidenceTrouble(resolveInspectOverallEvidence(data)) || curVer?.evidence === "unavailable") return true;
  if (data.damaged_records && data.damaged_records.count > 0) return true;
  if (isAbsenceObject(cap) && cap.absence === "evidence unavailable") return true;
  if (Array.isArray(data.versions) && data.versions.some((v) => v?.evidence === "unavailable")) return true;
  const def = data.definition;
  return !def || def.evidence === "unavailable" || (isAbsenceObject(def) && def.absence === "evidence unavailable");
}

function renderInspectView(container, data) {
  if (data?.evidence === "unavailable" && !data?.attention_summary) {
    container.append(banner("unavailable", T.evidence_unavailable_4, T.factory_inspection_unavailable, data.explanation));
    return;
  }
  appendDeletedBannerIfPresent(container, data);

  const summary = data.attention_summary || {};
  const mgmt = summary.management || data.management;
  const stop = summary.stop_state || data.stopped;
  const curVer = summary.current_version || { version: data.current_version };
  const cap = summary.capacity || data.capacity;
  const head = summary.queue_head || data.queue_head;
  const attn = summary.attention || data.attention;

  /* 1. What needs my attention? (never in an accordion) */
  const attnSec = el("section", undefined, { class: "card" });
  const attnBody = el("div", undefined, { class: "card-content" });
  attnBody.append(el("h3", T.what_needs_my_attention, { class: "card-title" }));
  const stopVal = resolveStopStateValue(stop);
  const topFacts = el("dl", undefined, { class: "row" });
  topFacts.append(
    factItem(labelOf("factoryName"), summary.name || data.name, "factoryName"),
    factItem(labelOf("management"), statusPill(mgmt?.state), "management"),
    factItem(labelOf("stopState"), stopVal.kind === "absence" ? absenceNode(stopVal.value) : statusPill(stopVal.value), "stopState"),
    factItem(labelOf("evidence"), statusPill(resolveInspectOverallEvidence(data)), "evidence"),
  );
  const identityFacts = el("dl", undefined, { class: "row" });
  identityFacts.append(
    factItem(legacyLabelOf("currentVersion"), curVer?.evidence === "unavailable" ? absenceNode(curVer) : (curVer?.version || data.current_version), "currentVersion"),
    factItem(T.inspected_version, data.inspected_version),
  );
  const inspectDetailNodes = [identityFacts];
  attnBody.append(topFacts);
  if (mgmt?.explanation) attnBody.append(el("p", mgmt.explanation));
  if (stop?.explanation && !isAbsenceObject(stop)) attnBody.append(el("p", stop.explanation));

  if (cap && !isAbsenceObject(cap)) {
    const holdDisplay = resolveBlockingHoldDisplay(cap.blocking_hold);
    const capLead = el("dl", undefined, { class: "row" });
    capLead.append(
      factItem(labelOf("queueRoom"), isAbsenceObject(cap.queue) ? absenceNode(cap.queue) : T.of(cap.queue_used ?? T.unknown_2, cap.queue_limit ?? T.unknown_2), "queueRoom"),
    );
    attnBody.append(capLead);
    const capFacts = el("dl", undefined, { class: "row" });
    capFacts.append(
      factItem(T.factory_run_slot, statusPill(cap.factory_slot?.state)),
      factItem(T.checkout_slot, statusPill(cap.checkout_slot?.state)),
      factItem(T.blocking_hold, holdDisplay.kind === "absence" ? absenceNode(holdDisplay.value) : holdDisplay.text),
    );
    inspectDetailNodes.push(capFacts);
  } else if (cap) {
    attnBody.append(absenceNode(cap));
  }

  if (head) {
    attnBody.append(el("h4", T.queue_head));
    attnBody.append(el("p", head.explanation || T.unknown_not_provided));
  }

  attnBody.append(el("h4", T.outstanding_attention));
  if (attn && Array.isArray(attn.items) && attn.items.length) {
    attnBody.append(buildTable(T.outstanding_attention_items_requiring_, [T.item, T.explanation, T.view], attn.items.map((item) => {
      let itemNode;
      if (!item.kind) {
        itemNode = statusPill(undefined);
      } else {
        const pillKey = item.kind === "uncertain" ? "uncertain" : "blocked";
        itemNode = item.label
          ? symbolChipWithText(resolveStatusMeta(pillKey, item.label), item.label)
          : statusPill(pillKey);
      }
      return [
        { asRowHeader: true, content: itemNode },
        item.explanation,
        buildLink(T.open(getViewLabel(item.detail_view)), item.detail_url),
      ];
    })));
  } else if (attn && isAbsenceObject(attn)) {
    attnBody.append(absenceNode(attn));
  } else {
    attnBody.append(el("p", attn?.explanation || T.unknown_not_provided));
  }
  attnSec.append(attnBody);
  container.append(attnSec);
  const inspectDetailsSlot = el("div");
  container.append(inspectDetailsSlot);
  container.append(renderSteeringNotesSection(data.steering));

  /* Target node banner if query targeted a specific node/factory */
  let focusAnchor = "";
  if (data.target_node) {
    if (data.target_node.verified === false) {
      container.append(banner("unavailable", T.unverifiable_link_target, T.target_could_not_be_verified_in(data.target_node.version || data.inspected_version), data.target_node.explanation));
    } else if (data.target_node.verified && data.target_node.node) {
      focusAnchor = safeNodeDomId(data.target_node.node.anchor, data.target_node.node.id);
      container.append(banner("available", T.target_resolved, T.showing_in(data.target_node.node.id, data.target_node.version), data.target_node.explanation));
    }
  }

  /* 2. Damaged records (always visible when present) */
  if (data.damaged_records && data.damaged_records.count > 0) {
    const dmg = el("section", undefined, { class: `card-panel ${toneClasses("error")}` });
    dmg.append(el("h3", T.damaged_or_unavailable_records));
    dmg.append(el("p", data.damaged_records.explanation));
    if (Array.isArray(data.damaged_records.items)) {
      dmg.append(buildTable(T.damaged_or_unavailable_record_areas, [T.scope_2, T.target_2, T.absence, T.explanation], data.damaged_records.items.map((item) => [
        { asRowHeader: true, content: el("code", item?.scope ?? T.unknown) },
        item?.version || item?.attempt_id || "—",
        absenceNode(item),
        item?.explanation,
      ])));
    } else {
      dmg.append(absenceNode({ absence: "evidence unavailable", explanation: T.damaged_record_item_details_were_not_p }));
    }
    container.append(dmg);
  }

  /* 3. Version selector and retained version history */
  const verSec = el("section", undefined, { class: "card" });
  const verBody = el("div", undefined, { class: "card-content" });
  verBody.append(el("h3", T.definition_versions_selector, { class: "card-title" }));
  verBody.append(el("p", T.selecting_a_retained_version_inspects_, { class: "grey-text text-darken-3" }));
  if (Array.isArray(data.versions) && data.versions.length) {
    const form = el("form", undefined, { class: "row" });
    const field = el("div", undefined, { class: "input-field col s12 m8" });
    const select = el("select", undefined, { id: "inspect-version-select", name: "version", class: "browser-default" });
    for (const v of data.versions) {
      const opt = el("option", `${v.version}${v.current ? T.current : ""}${v.evidence === "unavailable" ? T.damaged : ""}`, { value: v.version });
      if (v.version === data.inspected_version) opt.selected = true;
      select.append(opt);
    }
    const label = el("label", T.inspected_definition_version, { for: "inspect-version-select", class: "active grey-text text-darken-3" });
    field.append(select, label);
    const btnCol = el("div", undefined, { class: "input-field col s12 m4" });
    const submit = el("button", T.inspect_version, { type: "submit", class: "btn teal darken-3 white-text" });
    btnCol.append(submit);
    form.append(field, btnCol);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "inspect", version: select.value }), true);
    });
    verBody.append(form);

    inspectDetailNodes.push(buildTable(T.retained_definition_versions, [T.version, T.flags, T.restore_provenance, T.digest, T.created_at, T.evidence_2], data.versions.map((v) => {
      const flags = [];
      if (v.current) flags.push(T.current_2);
      if (v.inspected) flags.push(T.inspected);
      const restored = resolveRestoredFromDisplay(v.restored_from);
      return [
        { asRowHeader: true, content: buildLink(v.version, pageUrl({ factory: state.selectedFactoryId, view: "inspect", version: v.version })) },
        flags.length ? flags.join(", ") : "retained",
        restored.kind === "absence" ? absenceNode(restored.value) : restored.text,
        isAbsenceObject(v.digest) ? absenceNode(v.digest) : (v.digest ? el("code", String(v.digest).slice(0, 16) + "…") : statusPill(undefined)),
        isAbsenceObject(v.created_at) ? absenceNode(v.created_at) : v.created_at,
        v.evidence === "unavailable" ? absenceNode(v) : statusPill(v.evidence),
      ];
    })));
  }
  verSec.append(verBody);
  container.append(verSec);

  /* 4. Inspected definition nodes */
  const defSec = el("section", undefined, { class: "card" });
  const defBody = el("div", undefined, { class: "card-content" });
  defBody.append(el("h3", T.inspected_definition(data.inspected_version || T.unknown), { class: "card-title" }));
  const def = data.definition;
  if (!def || def.evidence === "unavailable" || isAbsenceObject(def)) {
    defBody.append(banner("unavailable", T.definition_unavailable, T.definition_is_unavailable(data.inspected_version || T.unknown), def?.explanation || T.the_selected_retained_definition_could));
  } else {
    const defRestored = resolveRestoredFromDisplay(def.restored_from);
    const defFacts = el("dl", undefined, { class: "row" });
    defFacts.append(
      factItem(T.version, def.version),
      factItem(T.topology, def.topology),
      factItem(T.restore_provenance, defRestored.kind === "absence" ? absenceNode(defRestored.value) : defRestored.text),
    );
    inspectDetailNodes.push(defFacts);
    if (Array.isArray(def.nodes)) {
      const targetId = data.target_node?.verified && data.target_node?.node ? data.target_node.node.id : "";
      for (const n of def.nodes) {
        defBody.append(renderInspectNodeCard(n, n.id === targetId));
      }
    }
    const limOpt = el("details", undefined, { class: "collapsible" });
    limOpt.append(el("summary", T.definition_limits_runtime_assumptions_, { class: "collapsible-header" }));
    const limBody = el("div", undefined, { class: "collapsible-body" });
    if (def.limits && typeof def.limits === "object") {
      const lf = el("dl", undefined, { class: "row" });
      lf.append(
        factItem(T.max_total_attempts, `${def.limits.max_total_attempts ?? T.unknown_not_provided} (${def.limits.max_total_attempts_source || T.unknown_not_provided})`),
        factItem(T.ready_timeout, def.limits.ready_timeout_ms !== undefined ? T.ms(def.limits.ready_timeout_ms) : statusPill(undefined)),
        factItem(T.default_task_timeout, isAbsenceObject(def.limits.task_timeout_ms) ? absenceNode(def.limits.task_timeout_ms) : (def.limits.task_timeout_ms !== undefined ? T.ms(def.limits.task_timeout_ms) : statusPill(undefined))),
        factItem(T.dependency_wait_timeout, def.limits.dependency_wait_timeout_ms !== undefined ? T.ms(def.limits.dependency_wait_timeout_ms) : statusPill(undefined)),
        factItem(T.liveness_timeout, def.limits.liveness_timeout_ms !== undefined ? T.ms(def.limits.liveness_timeout_ms) : statusPill(undefined)),
        factItem(T.cancel_grace, def.limits.cancel_grace_ms !== undefined ? T.ms(def.limits.cancel_grace_ms) : statusPill(undefined)),
      );
      limBody.append(lf);
    }
    const nf = def.not_frozen || data.runtime_assumptions;
    if (nf && Array.isArray(nf.not_frozen)) {
      if (nf.note) limBody.append(el("p", nf.note));
      limBody.append(buildTable(T.inputs_not_frozen_by_the_definition, [T.input, T.explanation], nf.not_frozen.map((r) => [
        { asRowHeader: true, content: r.label },
        r.explanation,
      ])));
    }
    limOpt.append(limBody);
    defBody.append(limOpt);
  }
  defSec.append(defBody);
  container.append(defSec);

  /* 5. Operation & evidence summary */
  if (data.operation_evidence) {
    const oe = data.operation_evidence;
    const rows = [
      [T.launch_attempts, oe.attempts],
      [T.input_admission, oe.admission],
      [T.bound_versions, oe.bound_versions],
      [T.capacity, oe.capacity],
      [T.requests, oe.requests],
      [T.proposals, oe.proposals],
      [T.attention, oe.attention],
    ].map(([label, area]) => [
      { asRowHeader: true, content: label },
      isAbsenceObject(area) ? absenceNode(area) : (area?.explanation || statusPill(undefined)),
      area?.detail_url ? buildLink(T.open(getViewLabel(area.detail_view)), area.detail_url) : "—",
    ]);
    inspectDetailNodes.push(el("h5", T.operation_evidence_summary), buildTable(T.operation_and_evidence_summary_links, [T.evidence_area, T.summary, T.detail_view], rows));
  }

  inspectDetailsSlot.append(detailsDisclosure(T.inspection_evidence, inspectDetailNodes, inspectDetailsNeedOpen(data, curVer, cap)));

  if (focusAnchor) {
    const targetEl = document.getElementById(focusAnchor);
    if (targetEl) {
      targetEl.scrollIntoView({ block: "nearest" });
      targetEl.focus();
    }
  }
}

function renderQueueView(container, data) {
  appendDeletedBannerIfPresent(container, data);
  const activeFilter = data?.filter === "all" ? "all" : state.queueFilter;
  const filterBar = el("div", undefined, { class: "section", role: "group", "aria-label": T.queue_filter_2 });
  const btnOpen = el("button", T.open_unfinished_uncertain, { type: "button", class: activeFilter === "open" ? "btn teal darken-3 white-text" : "btn-flat teal-text text-darken-3", "aria-pressed": activeFilter === "open" ? "true" : "false" });
  const btnAll = el("button", T.all_include_finished, { type: "button", class: activeFilter === "all" ? "btn teal darken-3 white-text" : "btn-flat teal-text text-darken-3", "aria-pressed": activeFilter === "all" ? "true" : "false" });
  btnOpen.addEventListener("click", () => navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "queue", filter: "open" }), true));
  btnAll.addEventListener("click", () => navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "queue", filter: "all" }), true));
  filterBar.append(btnOpen, document.createTextNode(" "), btnAll);
  container.append(filterBar);

  const ev = resolveSnapshotEvidence(data);
  container.append(banner(ev, undefined, T.queue_filter(activeFilter), data?.explanation));

  const headBlock = renderHeadStatusBlock(data?.head_status);
  if (headBlock) container.append(headBlock);

  const rows = Array.isArray(data?.entries) ? data.entries : [];
  if (!rows.length) {
    const emptyInfo = resolveEmptyCollectionBanner(data, ev, T.no_queue_entries);
    container.append(banner(emptyInfo.pillKey, undefined, T.queue_entries, emptyInfo.reason));
    return;
  }

  const currentVersion = typeof selectedFactoryRecord()?.current_version === "string" ? selectedFactoryRecord().current_version : "";
  const lead = el("ul", undefined, { class: "collection" });
  lead.setAttribute("aria-label", T.s_in_run_order(labelOf("queueEntry")));
  for (const r of rows) {
    const item = el("li", undefined, { class: "collection-item" });
    item.append(
      el("strong", `#${r.queue_position ?? "?"} `),
      el("code", r.reference || r.input_id),
      document.createTextNode(" "),
      r.bound_version ? document.createTextNode(`${LABELS.values.needsVersion(r.bound_version)} `) : unconfirmedNode(),
      document.createTextNode(" "),
      statusPill(r.disposition),
    );
    if (r.is_head) item.append(document.createTextNode(" "), statusPill("queued", T.queue_head));
    if (r.uncertain === true) item.append(document.createTextNode(" "), statusPill("uncertain", T.uncertain));
    item.append(document.createTextNode(" "), buildLink(T.receipt_for(r.reference), r.receipt_url));
    lead.append(item);
  }
  container.append(el("p", `${labelOf("queueEntry")}s: ${hintText("queueEntry")}`, { class: "grey-text text-darken-3" }), lead);
  const queueNeedsOpen = isEvidenceTrouble(ev)
    || rows.some((r) => r.uncertain === true || r.bound_version_evidence === "unavailable" || (currentVersion && r.bound_version && r.bound_version !== currentVersion));
  container.append(detailsDisclosure(T.queue_evidence, [queueEvidenceTable(rows, activeFilter, data)], queueNeedsOpen));
}

function queueEvidenceTable(rows, activeFilter, data) {
  return (buildTable(
    T.fifo_queue_entries_filter_total_admitt(activeFilter, data.total_count ?? rows.length),
    [T.position, T.submission_reference, T.bound_version_2, T.disposition, T.uncertainty, T.accepted_at, T.head, T.receipt],
    rows.map((r) => {
      const verNode = el("span");
      verNode.append(el("code", r.bound_version || "?"));
      if (r.bound_version_evidence === "unavailable") {
        verNode.append(document.createTextNode(" "), statusPill("unavailable", T.version_damaged));
      }
      const dispNode = el("div");
      dispNode.append(statusPill(r.disposition), el("div", r.disposition_explanation, { class: "grey-text text-darken-3" }));
      const verif = resolveBooleanVerification(r.uncertain);
      return [
        { asRowHeader: true, content: String(r.queue_position ?? "?") },
        el("code", r.reference || r.input_id),
        verNode,
        dispNode,
        statusPill(verif.status, verif.label),
        r.accepted_at,
        r.is_head ? statusPill("queued", T.queue_head) : "—",
        buildLink(T.receipt_for(r.reference), r.receipt_url),
      ];
    }),
  ));
}

function renderReceiptsView(container, data, errorInfo) {
  appendDeletedBannerIfPresent(container, data, selectedFactoryRecord());
  const receiptNote = banner("info", T.read_only_receipt, T.receipt_evidence_is_not_a_run_report, T.receipts_document_input_admission_boun);

  const form = el("form", undefined, { class: "row" });
  const field = el("div", undefined, { class: "input-field col s12 m8" });
  const input = el("input", undefined, { id: "receipt-ref-input", name: "reference", type: "text", required: true, value: state.receiptReference || "" });
  const label = el("label", T.submission_reference, { for: "receipt-ref-input", class: "active grey-text text-darken-3" });
  field.append(input, label);
  const btnCol = el("div", undefined, { class: "input-field col s12 m4" });
  const submit = el("button", T.look_up_receipt, { type: "submit", class: "btn teal darken-3 white-text" });
  btnCol.append(submit);
  form.append(field, btnCol);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const ref = input.value.trim();
    if (!ref) return;
    navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "receipts", reference: ref }), true);
  });
  container.append(form);

  if (errorInfo) {
    container.append(errorBanner(errorInfo.status, errorInfo.title, errorInfo.detail));
    return;
  }
  if (!state.receiptReference) {
    container.append(el("p", T.enter_a_submission_reference_above_or_));
    return;
  }
  if (!data || data.type !== "receipt") {
    const unexpected = resolveUnexpectedReceiptBanner(data);
    container.append(banner(unexpected.pillKey, undefined, T.receipt_unavailable, unexpected.reason));
    return;
  }

  const lead = el("dl", undefined, { class: "row" });
  lead.append(
    factItem(labelOf("receipt"), el("code", data.reference), "receipt"),
    factItem(labelOf("queueStatus"), statusPill(data.disposition), "queueStatus"),
    factItem(labelOf("boundVersion"), data.bound_version ? LABELS.values.needsVersion(data.bound_version) : unconfirmedNode(), "boundVersion"),
  );
  container.append(lead);
  const facts = el("dl", undefined, { class: "row" });
  facts.append(
    factItem(T.submission_reference, el("code", data.reference)),
    factItem(T.input_id, el("code", data.input_id)),
    factItem(T.queue_position, data.queue_position),
    factItem(T.accepted_at, data.accepted_at),
    factItem(legacyLabelOf("boundVersion"), el("code", data.bound_version)),
    factItem(legacyLabelOf("currentVersion"), isAbsenceObject(data.current_version) ? absenceNode(data.current_version) : el("code", data.current_version)),
    factItem(T.disposition, statusPill(data.disposition)),
    factItem(T.disposition_details, data.disposition_explanation),
  );
  const receiptDetailNodes = [receiptNote, facts];

  const att = data.attempt;
  const attBody = el("div");
  attBody.append(el("h5", legacyLabelOf("receiptAttempt")));
  if (!att || isAbsenceObject(att)) {
    attBody.append(absenceNode(att || { absence: "evidence unavailable", explanation: T.attempt_evidence_unavailable }));
  } else {
    if (att.uncertain) {
      container.append(banner("uncertain", T.uncertain, T.attempt_evidence_is_uncertain, att.state_explanation));
    }
    const af = el("dl", undefined, { class: "row" });
    af.append(
      factItem(T.attempt_id, el("code", att.attempt_id)),
      factItem(T.attempt_state, statusPill(att.state)),
      factItem(T.state_explanation, att.state_explanation),
      factItem(legacyLabelOf("boundVersion"), el("code", att.bound_version)),
      factItem(T.task_id, el("code", att.task_id)),
      factItem(T.request_id, el("code", att.request_id)),
      factItem(T.release_authorized, typeof att.release_authorized === "boolean" ? (att.release_authorized ? T.yes : T.no) : statusPill(undefined)),
      factItem(T.release_authorized_at, isAbsenceObject(att.release_authorized_at) ? absenceNode(att.release_authorized_at) : att.release_authorized_at),
      factItem(T.created_at, att.created_at),
      factItem(T.updated_at, att.updated_at),
    );
    attBody.append(af);
  }
  receiptDetailNodes.push(attBody);
  const currentOfRecord = isAbsenceObject(data.current_version) ? "" : data.current_version;
  const receiptNeedsOpen = Boolean(att && !isAbsenceObject(att) && att.uncertain)
    || !att || att.absence === "evidence unavailable"
    || (isAbsenceObject(data.current_version) && data.current_version.absence === "evidence unavailable")
    || Boolean(data.bound_version && currentOfRecord && data.bound_version !== currentOfRecord);
  container.append(detailsDisclosure(T.receipt_evidence, receiptDetailNodes, receiptNeedsOpen));
}

function renderRequestsView(container, data) {
  appendDeletedBannerIfPresent(container, data);
  const reqEv = resolveSnapshotEvidence(data);
  container.append(banner(
    reqEv,
    undefined,
    T.direction_exhaustion_requests_read_onl,
    T.answering_or_waking_requests_stays_in_(data?.explanation || ""),
  ));

  const recs = Array.isArray(data?.records) ? data.records : [];
  if (!recs.length) {
    const emptyInfo = resolveEmptyCollectionBanner(data, reqEv, T.no_requests_recorded);
    container.append(banner(emptyInfo.pillKey, undefined, T.request_records, emptyInfo.reason));
    return;
  }

  for (const r of recs) {
    const card = el("article", undefined, { class: "card" });
    const cardBody = el("div", undefined, { class: "card-content" });
    const head = el("div", undefined, { class: "card-title" });
    head.append(el("strong", r.request_id, { class: "mono" }), document.createTextNode(" "), statusPill(r.state), el("span", r.kind || T.unknown, { class: `chip ${toneClasses("muted")}` }));
    if (r.uncertain) head.append(statusPill("uncertain", T.uncertain));
    cardBody.append(head);

    if (r.uncertain && r.uncertainty) {
      cardBody.append(banner("uncertain", T.uncertain, T.request_evidence_uncertainty, r.uncertainty));
    }

    const qWrap = el("p");
    qWrap.append(el("strong", T.question), isAbsenceObject(r.question) ? absenceNode(r.question) : renderValue(r.question));
    cardBody.append(qWrap);

    const answerWords = LABELS.values;
    const answerText = r.response_recorded === true
      ? (r.response_consumed === true ? answerWords.answerUsed : answerWords.answerRecorded)
      : (r.response_recorded === false ? answerWords.answerWaiting : null);
    const leadFacts = el("dl", undefined, { class: "row" });
    leadFacts.append(factItem(labelOf("requestStatus"), answerText ? document.createTextNode(answerText) : unconfirmedNode(), "requestStatus"));
    cardBody.append(leadFacts);

    const facts = el("dl", undefined, { class: "row" });
    facts.append(
      factItem(T.node, isAbsenceObject(r.node_id) ? absenceNode(r.node_id) : (r.node_id ? el("code", r.node_id) : statusPill(undefined))),
      factItem(T.node_attempt, isAbsenceObject(r.node_attempt_id) ? absenceNode(r.node_attempt_id) : (r.node_attempt_id ? el("code", r.node_attempt_id) : statusPill(undefined))),
      factItem(T.response_recorded, isAbsenceObject(r.response_recorded)
        ? absenceNode(r.response_recorded)
        : (typeof r.response_recorded === "boolean"
          ? (r.response_recorded
            ? T.yes_2(r.recorded_response?.kind || T.recorded, r.recorded_response?.choice_id ? `: ${r.recorded_response.choice_id}` : "", r.responded_at ? T.at_2(r.responded_at) : "")
            : T.no)
          : statusPill(undefined))),
      factItem(T.response_consumed, isAbsenceObject(r.response_consumed)
        ? absenceNode(r.response_consumed)
        : (typeof r.response_consumed === "boolean"
          ? `${r.response_consumed ? "Yes" : "No"} — ${r.consumption_explanation || r.consumption || ""}${r.consumed_at ? ` (${r.consumed_at})` : ""}`
          : statusPill(undefined))),
      factItem(T.reconciliation, r.reconciliation
        ? `${r.reconciliation}${r.reconciliation_explanation ? ` — ${r.reconciliation_explanation}` : ""}`
        : statusPill(undefined)),
    );
    const choicesDiv = el("div", undefined, { class: "section" });
    choicesDiv.append(el("strong", T.choices));
    if (isAbsenceObject(r.choices)) {
      choicesDiv.append(absenceNode(r.choices));
    } else if (Array.isArray(r.choices)) {
      if (r.choices.length) {
        const ul = el("ul", undefined, { class: "collection" });
        for (const c of r.choices) {
          ul.append(el("li", `${c.label} [${c.choice_id}]${c.route ? T.route(c.route) : ""}`, { class: "collection-item" }));
        }
        choicesDiv.append(ul);
      }
    } else {
      choicesDiv.append(absenceNode({ absence: "evidence unavailable", explanation: T.choices_were_not_provided }));
    }
    cardBody.append(choicesDiv);

    const of = el("dl", undefined, { class: "row" });
    of.append(
      factItem(T.state_explanation, r.state_explanation),
      factItem(T.input_id, renderValue(r.input_id)),
      factItem(T.attempt_id, renderValue(r.attempt_id)),
      factItem(T.run_task_id, renderValue(r.task_id)),
      factItem(T.created_at, renderValue(r.created_at)),
    );
    if (r.exhaustion) of.append(factItem(T.exhaustion, T.blocked_by_on_exhausted(r.exhaustion.blocked_by, r.exhaustion.on_exhausted)));
    if (r.terminated) of.append(factItem(T.terminated, T.at(r.terminated.reason, r.terminated.at)));
    if (r.verdict) of.append(factItem(T.decision_verdict, `${r.verdict.state}${r.verdict.value ? `: ${r.verdict.value}` : ""}`));
    if (r.admissions !== undefined) {
      of.append(factItem(T.downstream_admissions, isAbsenceObject(r.admissions)
        ? absenceNode(r.admissions)
        : (Array.isArray(r.admissions) ? r.admissions.map((a) => `${a.node_id} (${a.kind}): ${a.state}`).join("; ") : renderValue(r.admissions))));
    }
    if (r.risk_lane) {
      of.append(factItem(T.risk_lane, isAbsenceObject(r.risk_lane.scope)
        ? (() => {
          const s = el("span", `${r.risk_lane.lane} (${r.risk_lane.requirement}) — `);
          s.append(absenceNode(r.risk_lane.scope));
          return s;
        })()
        : T.scope(r.risk_lane.lane, r.risk_lane.requirement, r.risk_lane.scope)));
    }
    const requestNeedsOpen = r.uncertain === true
      || [r.question, r.node_id, r.node_attempt_id, r.response_recorded, r.response_consumed, r.choices, r.admissions].some((v) => isAbsenceObject(v) && v.absence === "evidence unavailable");
    cardBody.append(detailsDisclosure(T.request_evidence_and_provenance, [facts, of], requestNeedsOpen));
    card.append(cardBody);
    container.append(card);
  }
}

function renderProposalsView(container, data) {
  appendDeletedBannerIfPresent(container, data);
  const propEv = resolveSnapshotEvidence(data);
  const notActiveNote = banner("info", T.not_active_constraints, data?.note || T.proposals_are_not_the_active_constrain, T.reviewing_confirming_retiring_or_resol);
  container.append(el("h3", T.s_not_active_yet(labelOf("proposal"))));
  container.append(banner(
    propEv,
    undefined,
    T.constraint_proposals,
    data?.explanation,
  ));

  const recs = Array.isArray(data?.records) ? data.records : [];
  if (!recs.length) {
    const emptyInfo = resolveEmptyCollectionBanner(data, propEv, T.no_proposals_recorded);
    container.append(banner(emptyInfo.pillKey, undefined, T.proposal_records, emptyInfo.reason));
    container.append(detailsDisclosure(T.proposal_evidence, [notActiveNote], isEvidenceTrouble(propEv)));
    return;
  }

  const lead = el("ul", undefined, { class: "collection" });
  for (const p of recs) {
    const item = el("li", undefined, { class: "collection-item" });
    const verif = resolveBooleanVerification(p.uncertain);
    item.append(el("span", p.text), document.createTextNode(" "), statusPill(p.outcome));
    if (p.uncertain === true) item.append(document.createTextNode(" "), statusPill(verif.status, verif.label));
    lead.append(item);
  }
  container.append(el("p", hintText("proposal"), { class: "grey-text text-darken-3" }), lead);
  const proposalsNeedOpen = isEvidenceTrouble(propEv)
    || recs.some((p) => p.uncertain === true || (isAbsenceObject(p.file_sync_state) && p.file_sync_state.absence === "evidence unavailable"));
  container.append(detailsDisclosure(T.proposal_evidence, [notActiveNote, proposalsEvidenceTable(recs)], proposalsNeedOpen));
}

function proposalsEvidenceTable(recs) {
  return (buildTable(
    T.learned_constraint_proposals_not_the_a,
    [T.proposal_2, T.action_ids, T.text, T.provenance, T.outcome, T.file_sync_state, T.uncertainty],
    recs.map((p) => {
      const prov = p.provenance || {};
      const provCell = el("div");
      provCell.append(
        el("div", T.source(prov.source || p.source || T.unknown_not_provided)),
        el("div", undefined, { class: "grey-text text-darken-3" }),
      );
      provCell.lastChild.append(document.createTextNode(T.run_2), renderValue(prov.run_id), document.createTextNode(T.attempt_2), renderValue(prov.attempt_id));
      const evDiv = el("div", undefined, { class: "grey-text text-darken-3" });
      evDiv.append(document.createTextNode(T.evidence), renderValue(prov.evidence_ref));
      provCell.append(evDiv);

      const outCell = el("div");
      outCell.append(statusPill(p.outcome), el("div", p.outcome_explanation, { class: "grey-text text-darken-3" }));
      if (p.rejection_reason) outCell.append(el("div", T.rejection_reason(p.rejection_reason), { class: "grey-text text-darken-3" }));
      if (Array.isArray(p.conflicting_ids) && p.conflicting_ids.length) outCell.append(el("div", T.conflicts(p.conflicting_ids.join(", "))));

      const syncCell = el("div");
      syncCell.append(isAbsenceObject(p.file_sync_state) ? absenceNode(p.file_sync_state) : statusPill(p.file_sync_state));
      if (p.file_sync_state_explanation && !isAbsenceObject(p.file_sync_state)) {
        syncCell.append(el("div", p.file_sync_state_explanation, { class: "grey-text text-darken-3" }));
      }

      const idInfo = el("div");
      idInfo.append(el("div", p.action), el("div", T.ref(p.reference || "—"), { class: "grey-text text-darken-3" }));
      if (p.target_constraint_id) idInfo.append(el("div", T.target(p.target_constraint_id), { class: "grey-text text-darken-3" }));
      if (p.assigned_constraint_id) idInfo.append(el("div", T.assigned(p.assigned_constraint_id), { class: "grey-text text-darken-3" }));

      const verif = resolveBooleanVerification(p.uncertain);
      const uncCell = p.uncertain === true && p.uncertainty
        ? symbolChipWithText(resolveStatusMeta(verif.status, verif.label), p.uncertainty)
        : statusPill(verif.status, verif.label);
      return [
        { asRowHeader: true, content: el("code", p.proposal_id) },
        idInfo,
        el("span", p.text),
        provCell,
        outCell,
        syncCell,
        uncCell,
      ];
    }),
  ));
}

// Display-only duration formatter; mirrors formatDurationMs in factory/telemetry.ts (keep in sync if units change).
function formatMetricsDurationMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return T.evidence_unavailable_5;
  if (ms < 1000) return T.ms_2(Math.round(ms));
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) return `${(ms / 60000).toFixed(1)}m`;
  return `${(ms / 3600000).toFixed(1)}h`;
}

function formatMetricsUnavailableReasons(total, byReason) {
  const count = typeof total === "number" ? total : 0;
  if (count === 0) return T.unavailable_0;
  const entries = byReason && typeof byReason === "object"
    ? Object.entries(byReason)
      .filter(([, value]) => typeof value === "number" && value > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, value]) => `${reason}: ${value}`)
    : [];
  return entries.length ? T.unavailable_3(count, entries.join(", ")) : T.unavailable_4(count);
}

function metricsDurationRow(metric, labelOverride) {
  const label = labelOverride || metric?.label || metric?.id || T.duration;
  if (!metric || !metric.available || !metric.value) {
    return [
      { asRowHeader: true, content: label },
      T.evidence_unavailable_5,
      "—",
      formatMetricsUnavailableReasons(metric?.unavailable_count, metric?.unavailable_by_reason),
    ];
  }
  const v = metric.value;
  return [
    { asRowHeader: true, content: label },
    T.mean(formatMetricsDurationMs(v.mean_ms)),
    T.min_max_total_n(formatMetricsDurationMs(v.min_ms), formatMetricsDurationMs(v.max_ms), formatMetricsDurationMs(v.total_ms), metric.sample_size),
    formatMetricsUnavailableReasons(metric.unavailable_count, metric.unavailable_by_reason),
  ];
}

function metricsRateRow(metric, extraDetail) {
  const label = metric?.label || metric?.id || T.rate;
  const coverage = metric?.outcome_coverage?.label || "—";
  if (!metric || !metric.available || typeof metric.value !== "number") {
    return [
      { asRowHeader: true, content: label },
      T.evidence_unavailable_5,
      extraDetail || "—",
      formatMetricsUnavailableReasons(metric?.unavailable_count, metric?.unavailable_by_reason),
      coverage,
    ];
  }
  const pct = `${(metric.value * 100).toFixed(1)}%`;
  const denom = `${metric.numerator}/${metric.denominator}${extraDetail ? `, ${extraDetail}` : ""}`;
  return [
    { asRowHeader: true, content: label },
    pct,
    denom,
    formatMetricsUnavailableReasons(metric.unavailable_count, metric.unavailable_by_reason),
    coverage,
  ];
}

function metricsRollbacksRow(metric, labelOverride, includeCoverage) {
  const label = labelOverride || metric?.label || metric?.id || T.rollbacks_per_bound_version;
  const coverage = includeCoverage ? (metric?.outcome_coverage?.label || "—") : "—";
  if (!metric || !metric.available || typeof metric.value !== "number") {
    return [
      { asRowHeader: true, content: label },
      T.evidence_unavailable_5,
      "—",
      formatMetricsUnavailableReasons(metric?.unavailable_count, metric?.unavailable_by_reason),
      coverage,
    ];
  }
  return [
    { asRowHeader: true, content: label },
    T.mean(metric.value.toFixed(2)),
    T.total_n(metric.total_rollbacks, metric.run_count),
    formatMetricsUnavailableReasons(metric.unavailable_count, metric.unavailable_by_reason),
    coverage,
  ];
}

function formatTokenReasonsSummary(prefix, total, byReason) {
  const count = typeof total === "number" ? total : 0;
  if (count === 0) return "";
  const entries = byReason && typeof byReason === "object"
    ? Object.entries(byReason)
      .filter(([, value]) => typeof value === "number" && value > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, value]) => `${reason}: ${value}`)
    : [];
  return entries.length ? `${prefix}=${count} [${entries.join(", ")}]` : `${prefix}=${count}`;
}

function renderMetricsView(container, data) {
  appendDeletedBannerIfPresent(container, data);
  if (!data || data.evidence === "unavailable" || isAbsenceObject(data)) {
    container.append(banner(
      "unavailable",
      undefined,
      T.factory_metrics,
      data?.explanation || T.factory_metrics_evidence_is_unavailabl,
    ));
    return;
  }

  const metricsNote = banner(
    "info",
    T.read_only_summary,
    T.shared_telemetry_projection,
    T.matches_factory_metrics_json_no_curren,
  );

  const m = data.metrics || {};
  const withheld = data.speed_and_cost_withheld === true;

  const leadFacts = el("dl", undefined, { class: "row" });
  const cycle = m.cycle_time;
  const firstPass = m.first_pass_approval_rate;
  if (!withheld) {
    leadFacts.append(factItem(labelOf("metricCycle"), cycle?.available && cycle.value
      ? `${formatMetricsDurationMs(cycle.value.mean_ms)} (${cycle.sample_size} ${cycle.sample_size === 1 ? T.run : T.runs})`
      : unconfirmedNode(), "metricCycle"));
  }
  leadFacts.append(
    factItem(labelOf("metricFirstPass"), firstPass?.available && typeof firstPass.value === "number"
      ? `${(firstPass.value * 100).toFixed(1)}%`
      : unconfirmedNode(), "metricFirstPass"),
    factItem(labelOf("metricOutcomes"), data.outcomes?.available
      ? (data.outcomes.coverage_label || T.settled_with_outcome(data.outcomes.settled_count ?? 0, data.outcomes.with_outcome_count ?? 0))
      : unconfirmedNode(), "metricOutcomes"),
  );
  if (withheld) {
    container.append(el("p", T.speed_and_cost_figures_are_withheld_un));
  }
  container.append(leadFacts);

  // Store-only metrics summary card
  const storeCard = el("section", undefined, { class: "card metrics-summary-card", "aria-label": T.factory_metrics_summary });
  const storeContent = el("div", undefined, { class: "card-content" });
  storeContent.append(el("h3", T.metrics_summary(data.factory_name || data.factory_id), { class: "card-title" }));
  if (data.generated_at) {
    storeContent.append(el("p", T.generated_at(data.generated_at), { class: "grey-text text-darken-3" }));
  }

  if (withheld) {
    storeContent.append(banner(
      "warn",
      T.withheld,
      T.speed_and_token_totals_withheld,
      data.speed_and_cost_withheld_reason || T.no_quality_metric_available_alongside_,
    ));
  } else {
    const speedRows = [
      metricsDurationRow(m.queue_wait),
      metricsDurationRow(m.cycle_time),
      metricsDurationRow(m.blocked_head_time),
    ];
    const byKind = m.blocked_head_time?.by_kind && typeof m.blocked_head_time.by_kind === "object"
      ? m.blocked_head_time.by_kind
      : {};
    for (const kindKey of Object.keys(byKind).sort()) {
      speedRows.push(metricsDurationRow(byKind[kindKey], `  ${byKind[kindKey]?.label || kindKey}`));
    }
    storeContent.append(buildTable(
      T.store_only_speed_metrics,
      [T.metric, T.value, T.breakdown, T.unavailable_2],
      speedRows,
    ));

    const ledger = data.token_ledger || {};
    const unavailText = formatTokenReasonsSummary("usage_unavailable", ledger.usage_unavailable_count, ledger.usage_unavailable_by_reason) || T.usage_unavailable_0;
    const runsUnavailText = formatTokenReasonsSummary("runs_without_evidence", ledger.runs_without_evidence_count, ledger.runs_without_evidence_by_reason);
    const ledgerDetails = el("div", undefined, { class: "metrics-token-ledger" });
    ledgerDetails.append(el("h4", T.token_and_cache_ledger));
    if (!ledger.available || !ledger.totals) {
      const meta = [unavailText, runsUnavailText].filter(Boolean).join(", ");
      ledgerDetails.append(el("p", T.evidence_unavailable(meta)));
    } else {
      const t = ledger.totals;
      const models = Array.isArray(ledger.models) && ledger.models.length ? ledger.models.join(", ") : "—";
      const rows = [
        [{ asRowHeader: true, content: T.input_tokens }, String(t.input)],
        [{ asRowHeader: true, content: T.cache_read_tokens }, String(t.cache_read)],
        [{ asRowHeader: true, content: T.cache_write_tokens }, String(t.cache_write)],
        [{ asRowHeader: true, content: T.output_tokens }, String(t.output)],
        [{ asRowHeader: true, content: T.recorded_attempts }, String(ledger.recorded_attempts ?? 0)],
        [{ asRowHeader: true, content: T.usage_unavailable }, unavailText],
      ];
      if (runsUnavailText) rows.push([{ asRowHeader: true, content: T.runs_without_evidence }, runsUnavailText]);
      if ((ledger.command_nodes_skipped ?? 0) > 0) rows.push([{ asRowHeader: true, content: T.command_nodes_skipped }, String(ledger.command_nodes_skipped)]);
      rows.push([{ asRowHeader: true, content: T.models }, models]);
      ledgerDetails.append(buildTable(T.token_and_cache_ledger_no_currency_cos, [T.field, T.value], rows));
    }
    storeContent.append(ledgerDetails);
  }

  // Quality metrics (store-only + run-evidence) — always shown beside speed/cost
  const humanMetric = m.human_intervention_rate;
  const humanExtra = humanMetric && humanMetric.available
    ? T.steering_direction(humanMetric.steering_note_count ?? 0, humanMetric.direction_request_count ?? 0)
    : "";
  const qualityRows = [
    metricsRateRow(m.exhaustion_rate),
    metricsRateRow(m.operator_clearance_rate),
    metricsRateRow(m.first_pass_approval_rate),
    metricsRollbacksRow(m.rollbacks_per_bound_version, undefined, true),
  ];
  const byVersion = m.rollbacks_per_bound_version?.by_version && typeof m.rollbacks_per_bound_version.by_version === "object"
    ? m.rollbacks_per_bound_version.by_version
    : {};
  for (const version of Object.keys(byVersion).sort()) {
    qualityRows.push(metricsRollbacksRow(byVersion[version], `  ${version}`, false));
  }
  qualityRows.push(metricsRateRow(m.check_and_command_failure_rate));
  qualityRows.push(metricsRateRow(humanMetric, humanExtra));
  storeContent.append(buildTable(
    T.quality_metrics_store_only_and_run_evi,
    [T.metric, T.value, T.denominator_detail, T.unavailable_2, T.outcome_coverage],
    qualityRows,
  ));

  // Outcome coverage & records (separate from settlement)
  const outcomes = data.outcomes || {};
  const outcomeSection = el("div", undefined, { class: "metrics-outcomes" });
  outcomeSection.append(el("h4", T.outcome_records_separate_from_settleme));
  if (!outcomes.available) {
    const errText = outcomes.error ? ` (${outcomes.error})` : "";
    outcomeSection.append(el("p", T.evidence_unavailable_2(errText, outcomes.coverage_label || T.settled_outcome_evidence_unavailable(outcomes.settled_count ?? 0))));
  } else if ((outcomes.settled_count ?? 0) === 0 && (outcomes.with_outcome_count ?? 0) === 0) {
    outcomeSection.append(el("p", T.evidence_unavailable_3(outcomes.coverage_label || T.t_0_settled_0_with_outcome)));
  } else {
    const byKind = outcomes.by_kind && typeof outcomes.by_kind === "object" ? outcomes.by_kind : {};
    const kindParts = ["merged", "reverted", "abandoned", "escaped-defect"]
      .filter((kind) => (byKind[kind] ?? 0) > 0)
      .map((kind) => `${kind}=${byKind[kind]}`);
    kindParts.push(T.unrecorded(outcomes.unrecorded_count ?? 0));
    outcomeSection.append(el("p", `${outcomes.coverage_label || T.settled_with_outcome(outcomes.settled_count ?? 0, outcomes.with_outcome_count ?? 0)} (${kindParts.join(", ")})`));
    const recs = Array.isArray(outcomes.records) ? outcomes.records : [];
    if (recs.length) {
      outcomeSection.append(buildTable(
        T.recorded_post_settlement_outcomes,
        [T.input, T.outcome, T.sequence_history, T.note],
        recs.map((rec) => {
          const seq = rec?.current?.seq ?? "?";
          const totalHist = rec?.history_count ?? 1;
          const histText = totalHist > 1 ? T.seq_total(seq, totalHist) : T.seq(seq);
          return [
            { asRowHeader: true, content: el("code", rec?.input_id || "—") },
            rec?.current?.outcome || "—",
            histText,
            rec?.current?.note || "—",
          ];
        }),
      ));
    }
  }
  storeContent.append(outcomeSection);
  storeCard.append(storeContent);
  const metricList = Object.values(m).filter((metric) => metric && typeof metric === "object");
  const metricsNeedOpen = data.outcomes?.available === false
    || metricList.some((metric) => metric.available === false && (metric.unavailable_count ?? 0) > 0);
  container.append(detailsDisclosure(T.metrics_evidence, [metricsNote, storeCard], metricsNeedOpen));
}

function render(view, data, errorInfo) {
  if (view !== "live" || errorInfo || !state.selectedFactoryId) {
    abortOutputRequest();
    state.liveDom = null;
    dom.content.setAttribute("aria-live", "polite");
    dom.content.replaceChildren();
  }
  if (view === "factories") {
    renderFactoriesView(dom.content);
    return;
  }
  if (!state.selectedFactoryId) {
    dom.content.append(el("p", T.select_a_factory_from_the_factories_si));
    return;
  }
  if (view === "receipts") {
    renderReceiptsView(dom.content, data, errorInfo);
    return;
  }
  if (errorInfo) {
    dom.content.append(errorBanner(errorInfo.status, errorInfo.title, errorInfo.detail));
    return;
  }
  if (view === "live") renderLiveView(dom.content, data);
  else if (view === "inspect") renderInspectView(dom.content, data);
  else if (view === "queue") renderQueueView(dom.content, data);
  else if (view === "requests") renderRequestsView(dom.content, data);
  else if (view === "proposals") renderProposalsView(dom.content, data);
  else if (view === "metrics") renderMetricsView(dom.content, data);
}

/* ---------- Fetching & Routing ---------- */

async function fetchJsonStrict(url, externalSignal, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const effectiveTimeout = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : FETCH_TIMEOUT_MS;
  let timedOut = false;
  const handleExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      const abortErr = new Error(T.request_aborted);
      abortErr.name = T.aborterror;
      throw abortErr;
    }
    externalSignal.addEventListener("abort", handleExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeout);

  let res;
  let rawText;
  try {
    res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    rawText = await res.text();
  } catch (err) {
    if (timedOut) {
      throw {
        status: null,
        timedOut: true,
        message: T.request_timed_out,
        detail: T.request_to_timed_out_after_s(url, Math.round(effectiveTimeout / 1000)),
      };
    }
    if (err && err.name === "AbortError") throw err;
    throw {
      status: null,
      message: err?.message || T.network_error,
      detail: T.unable_to_fetch_from_the_local_viewer(url),
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", handleExternalAbort);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    if (!res.ok) throw { status: res.status, message: T.http_2(res.status), detail: rawText.slice(0, 200) };
    throw { status: res.status, message: T.invalid_json_response, detail: T.the_viewer_received_a_non_json_respons };
  }
  if (!res.ok) {
    const errMsg = parsed && typeof parsed.error === "string" ? parsed.error : T.http_2(res.status);
    throw { status: res.status, message: errMsg, detail: T.request_to_failed_with_http(url, res.status) };
  }
  return parsed;
}

async function loadFactoriesList() {
  state.factoriesStatus = "loading";
  state.factoriesAbsence = null;
  state.factoriesError = null;
  renderSidebarFactories();
  try {
    const payload = await fetchJsonStrict("/api/factories");
    if (Array.isArray(payload)) {
      state.factories = payload;
      state.deletedFactories = [];
      state.damagedFactories = [];
      state.factoriesAbsence = null;
    } else if (payload && typeof payload === "object" && isAbsenceObject(payload)) {
      state.factories = Array.isArray(payload.factories)
        ? payload.factories
        : (Array.isArray(payload.records) ? payload.records : []);
      state.deletedFactories = Array.isArray(payload.deleted) ? payload.deleted : [];
      state.damagedFactories = Array.isArray(payload.damaged) ? payload.damaged : [];
      state.factoriesAbsence = payload;
    } else if (
      payload
      && typeof payload === "object"
      && Array.isArray(payload.factories)
      && (payload.deleted === undefined || Array.isArray(payload.deleted))
      && (payload.damaged === undefined || Array.isArray(payload.damaged))
    ) {
      state.factories = payload.factories;
      state.deletedFactories = Array.isArray(payload.deleted) ? payload.deleted : [];
      state.damagedFactories = Array.isArray(payload.damaged) ? payload.damaged : [];
      state.factoriesAbsence = null;
    } else {
      throw { status: null, message: T.invalid_factories_list, detail: T.expected_factories_list_object_or_json };
    }
    state.factoriesStatus = "loaded";
    state.factoriesError = null;
  } catch (err) {
    state.factories = [];
    state.deletedFactories = [];
    state.damagedFactories = [];
    state.factoriesAbsence = null;
    state.factoriesStatus = "error";
    state.factoriesError = {
      status: err?.status ?? null,
      timedOut: Boolean(err?.timedOut),
      message: err?.message || T.failed_to_load_factories_list,
      detail: err?.detail || "",
    };
  }
  renderSidebarFactories();
  updateChrome();
  if (state.activeView === "factories") {
    dom.content.setAttribute("aria-busy", "false");
    render("factories", null, null);
  } else if (state.activeView === "receipts" && !state.receiptReference && state.selectedFactoryId) {
    render("receipts", null, null);
  }
}

function buildApiUrlForCurrentState() {
  const f = encodeURIComponent(state.selectedFactoryId);
  if (state.activeView === "live") return `/api/factories/${f}/live`;
  if (state.activeView === "inspect") {
    const sp = new URLSearchParams();
    if (state.inspectVersion) sp.set("version", state.inspectVersion);
    if (state.inspectNode) sp.set("node", state.inspectNode);
    const qs = sp.toString();
    return `/api/factories/${f}/inspect${qs ? `?${qs}` : ""}`;
  }
  if (state.activeView === "queue") {
    return `/api/factories/${f}/queue?filter=${encodeURIComponent(state.queueFilter)}`;
  }
  if (state.activeView === "receipts") {
    if (!state.receiptReference) return null;
    return `/api/factories/${f}/receipts?${new URLSearchParams({ reference: state.receiptReference })}`;
  }
  if (state.activeView === "requests") return `/api/factories/${f}/requests`;
  if (state.activeView === "proposals") return `/api/factories/${f}/proposals`;
  if (state.activeView === "metrics") return `/api/factories/${f}/metrics`;
  return null;
}

function clearPollTimer() {
  if (state.livePollTimer !== null) {
    clearTimeout(state.livePollTimer);
    state.livePollTimer = null;
  }
}

function getPollStateSnapshot() {
  return {
    activeView: state.activeView,
    selectedFactoryId: state.selectedFactoryId,
    hidden: Boolean(document.hidden),
    inFlight: state.liveInFlight,
    hasPendingTimer: state.livePollTimer !== null,
    errorStatus: state.liveSession?.error?.status ?? null,
  };
}

function applyLivePollAction(action) {
  if (!action) return;
  if (action.cancelTimer) clearPollTimer();
  if (action.action === "cancel-timer") {
    clearPollTimer();
    return;
  }
  if (action.action === "schedule-timer") {
    clearPollTimer();
    state.livePollTimer = setTimeout(() => {
      state.livePollTimer = null;
      const next = computeNextPollAction(getPollStateSnapshot(), { type: "timer-fired" });
      applyLivePollAction(next);
    }, action.delayMs || LIVE_POLL_INTERVAL_MS);
    return;
  }
  if (action.action === "fetch-now") {
    void fetchLiveView({ isPoll: true });
  }
}

async function fetchLiveView({ isPoll }) {
  if (isPoll && state.liveInFlight) return;
  if (state.activeView !== "live" || !state.selectedFactoryId) return;
  const url = buildApiUrlForCurrentState();
  if (!url) return;

  if (!isPoll && state.controller) {
    state.controller.abort();
    state.controller = null;
  }
  const seq = ++state.requestSeq;
  const reqFactory = state.selectedFactoryId;
  const reqView = state.activeView;

  if (state.liveSession.factoryId !== reqFactory) {
    state.liveSession = createLiveSessionState(reqFactory);
    state.liveDom = null;
  }
  if (!isPoll && !state.liveSession.lastGood) {
    state.liveDom = null;
    dom.content.setAttribute("aria-live", "polite");
    dom.content.replaceChildren(el("p", T.loading_live_graph));
    dom.content.setAttribute("aria-busy", "true");
  }

  state.liveInFlight = true;
  applyLivePollAction(computeNextPollAction(getPollStateSnapshot(), { type: "sync" }));

  const controller = new AbortController();
  state.controller = controller;
  try {
    const data = await fetchJsonStrict(url, controller.signal);
    if (seq !== state.requestSeq || reqFactory !== state.selectedFactoryId || reqView !== state.activeView) return;
    const outcome = reduceLiveFetchOutcome(state.liveSession, {
      kind: "success",
      data,
      receivedAt: new Date().toISOString(),
    });
    state.liveSession = outcome.session;
    if (state.liveSession.lastGood) {
      mountOrPatchLiveView(state.liveSession.lastGood, outcome.transition, state.liveSession.stale);
    } else if (state.liveSession.error) {
      render("live", null, state.liveSession.error);
    }
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (seq !== state.requestSeq || reqFactory !== state.selectedFactoryId || reqView !== state.activeView) return;
    const outcome = reduceLiveFetchOutcome(state.liveSession, {
      kind: "error",
      status: err?.status ?? null,
      timedOut: Boolean(err?.timedOut),
      message: err?.message,
      detail: err?.detail,
      receivedAt: new Date().toISOString(),
    });
    state.liveSession = outcome.session;
    if (outcome.transition?.clearSelection) {
      state.selectedGraphNodeId = "";
    }
    if (state.liveSession.lastGood) {
      mountOrPatchLiveView(state.liveSession.lastGood, outcome.transition, state.liveSession.stale);
    } else if (state.liveSession.error) {
      render("live", null, state.liveSession.error);
    }
  } finally {
    if (seq === state.requestSeq) {
      dom.content.setAttribute("aria-busy", "false");
      if (state.controller === controller) state.controller = null;
      state.liveInFlight = false;
      if (reqFactory === state.selectedFactoryId && reqView === state.activeView) {
        applyLivePollAction(computeNextPollAction(getPollStateSnapshot(), { type: "fetch-finished", errorStatus: state.liveSession?.error?.status ?? null }));
      }
    }
  }
}

async function loadCurrentView() {
  clearPollTimer();
  const reqFactory = state.selectedFactoryId;
  const reqView = state.activeView;
  if (reqView !== "live" || !state.liveDom || state.liveDom.factoryId !== reqFactory) {
    abortOutputRequest();
  }
  if (state.controller) {
    state.controller.abort();
    state.controller = null;
  }
  state.liveInFlight = false;

  updateChrome();
  renderSidebarFactories();

  if (reqView === "live" && reqFactory) {
    await fetchLiveView({ isPoll: false });
    return;
  }

  state.liveSession = createLiveSessionState("");
  state.liveDom = null;
  const seq = ++state.requestSeq;

  if (reqView === "factories") {
    dom.content.setAttribute("aria-busy", state.factoriesStatus === "loading" ? "true" : "false");
    render("factories", null, null);
    return;
  }
  if (!reqFactory) {
    dom.content.setAttribute("aria-busy", "false");
    render(reqView, null, null);
    return;
  }

  const url = buildApiUrlForCurrentState();
  if (!url) {
    dom.content.setAttribute("aria-busy", "false");
    render(reqView, null, null);
    return;
  }

  /* Clear previous factory/view DOM immediately before fetching */
  dom.content.setAttribute("aria-live", "polite");
  dom.content.replaceChildren(el("p", T.loading(getViewLabel(reqView, reqView))));
  dom.content.setAttribute("aria-busy", "true");

  const controller = new AbortController();
  state.controller = controller;
  try {
    const data = await fetchJsonStrict(url, controller.signal);
    if (seq !== state.requestSeq || reqFactory !== state.selectedFactoryId || reqView !== state.activeView) return;
    if (!matchesSelectedFactory(data, reqFactory)) {
      render(reqView, null, {
        status: null,
        title: T.response_did_not_match_the_selected_fa,
        detail: T.expected_factory_but_received(reqFactory, typeof data?.factory_id === "string" ? data.factory_id : T.missing_2),
      });
      return;
    }
    render(reqView, data, null);
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (seq !== state.requestSeq || reqFactory !== state.selectedFactoryId || reqView !== state.activeView) return;
    render(reqView, null, {
      status: err?.status || null,
      title: err?.message || T.snapshot_request_failed,
      detail: err?.detail || T.unable_to_fetch_snapshot_evidence_from,
    });
  } finally {
    if (seq === state.requestSeq) {
      dom.content.setAttribute("aria-busy", "false");
      if (state.controller === controller) state.controller = null;
    }
  }
}

function applyUrlParams(search) {
  const sp = new URLSearchParams(search);
  const facParam = sp.get("factory") || "";
  const prevFactory = state.selectedFactoryId;
  const prevView = state.activeView;
  state.selectedFactoryId = VALID_ID.test(facParam) ? facParam : "";

  const viewParam = sp.get("view") || "";
  if (VALID_VIEWS.has(viewParam)) {
    state.activeView = viewParam;
  } else {
    state.activeView = state.selectedFactoryId ? "live" : "factories";
  }

  if (state.selectedFactoryId !== prevFactory || state.activeView !== "live" || prevView !== state.activeView) {
    clearPollTimer();
    state.selectedGraphNodeId = state.selectedFactoryId !== prevFactory ? "" : state.selectedGraphNodeId;
    if (state.selectedFactoryId !== prevFactory || state.activeView !== "live") {
      state.liveSession = createLiveSessionState(state.activeView === "live" ? state.selectedFactoryId : "");
      state.liveDom = null;
    }
  }

  const verParam = sp.get("version") || "";
  state.inspectVersion = VALID_VERSION.test(verParam) ? verParam : "";

  const nodeParam = sp.get("node") || "";
  state.inspectNode = VALID_ID.test(nodeParam) ? nodeParam : "";

  state.queueFilter = sp.get("filter") === "all" ? "all" : "open";
  state.receiptReference = (sp.get("reference") || "").trim();
}

function navigateToUrl(rawUrl, push) {
  const checked = pageUrlFromApiOrHref(rawUrl);
  if (!checked) return;
  const parsed = new URL(checked, window.location.origin);
  if (push && `${window.location.pathname}${window.location.search}` !== `${parsed.pathname}${parsed.search}`) {
    window.history.pushState(null, "", `${parsed.pathname}${parsed.search}`);
  }
  applyUrlParams(parsed.search);
  loadCurrentView();
}

function initEventHandlers() {
  for (const tab of dom.viewTabs) {
    tab.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const targetView = tab.dataset.view;
      if (!targetView || !VALID_VIEWS.has(targetView)) return;
      const href = tabHrefForView(targetView);
      if (!href) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      navigateToUrl(href, true);
    });
  }

  dom.menuToggle?.addEventListener("click", () => {
    const isOpen = dom.sidebar?.classList.contains("open");
    setDrawerOpen(!isOpen, isOpen ? "toggle" : "none");
  });
  dom.drawerClose?.addEventListener("click", () => setDrawerOpen(false, "toggle"));
  dom.drawerBackdrop?.addEventListener("click", () => setDrawerOpen(false, "toggle"));

  document.addEventListener("keydown", (e) => {
    if (!dom.sidebar?.classList.contains("open")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setDrawerOpen(false, "toggle");
      return;
    }
    if (e.key === "Tab" && isNarrowViewport()) {
      const focusables = getSidebarFocusables();
      if (!focusables.length) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!dom.sidebar.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  if (window.matchMedia) {
    const mql = window.matchMedia("(max-width: 992px)");
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", () => {
        syncDrawerForViewport();
        updateTabIndicator();
      });
    }
  }
  window.addEventListener("resize", () => {
    syncDrawerForViewport();
    updateTabIndicator();
  });

  window.addEventListener("popstate", () => {
    applyUrlParams(window.location.search);
    loadCurrentView();
  });

  document.addEventListener("visibilitychange", () => {
    const action = computeNextPollAction(getPollStateSnapshot(), {
      type: "visibility-change",
      hidden: Boolean(document.hidden),
    });
    applyLivePollAction(action);
  });
}

initEventHandlers();
syncDrawerForViewport();
applyUrlParams(window.location.search);
loadFactoriesList();
loadCurrentView();
