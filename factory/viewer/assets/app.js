/* Read-only Factory Web Viewer client.
   Renders exclusively via safe DOM nodes, textContent, and allowlisted attributes. */
"use strict";

const SVG_NS = "http://www.w3.org/2000/svg";
const Safe = window.FactoryViewerSafe;
const {
  LABELS,
  T,
  VALID_ID,
  VALID_VERSION,
  VALID_VIEWS,
  LIVE_POLL_INTERVAL_MS,
  safeHref,
  pageUrl,
  pageUrlFromApiOrHref,
  redirectLegacySearch,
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
  summarizeRunProgress,
  formatRunDuration,
  formatNodeDuration,
  summarizeNodeDuration,
  oneLineSummary,
  formatAge,
  splitQueueEntries,
  liveDisplayState,
  summarizeAttentionItems,
  countWaitingInputs,
  attentionCommand,
  ATTENTION_ITEM_CAP,
  STEP_META,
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
  "stroke-linecap",
  "stroke-linejoin",
  "font-size",
  "font-weight",
  "text-anchor",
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
  factoriesDom: null,
  factoriesStale: null,
  factoriesCheckedAt: "",
  listPollTimer: null,
  listInFlight: false,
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
  workDom: null,
  overviewDom: null,
  overviewQueue: null,
  overviewProgress: null,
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

/* Each internal term maps to { label, hint, glossaryTerm }. `label` is the plain wording a view leads with;
   `legacy` is the evidence wording kept verbatim inside Details so the auditor's strings stay available. */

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
  const finishedOutcomes = ["succeeded", "partial", "failed", "cancelled", "blocked"];
  if (settlement === "unsettled") return finishedOutcomes.includes(outcome) ? words.resultPending : words.resultInProgress;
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
function detailsDisclosure(headingText, bodyNodes, shouldOpen, context, headingTag = "h4", summaryLabel = labelOf("details")) {
  const disclosure = el("details", undefined, { class: "collapsible" });
  const visibleSummary = summaryLabel || labelOf("details");
  /* The visible word stays "Details" (or a section label such as "Evidence" on Stats); the accessible name combines heading and context when needed. */
  const ariaLabel = visibleSummary === labelOf("details") || visibleSummary !== headingText
    ? (context ? T.details_named_for(headingText, context) : T.details_named(headingText))
    : visibleSummary;
  disclosure.append(el("summary", visibleSummary, {
    class: "collapsible-header",
    "aria-label": ariaLabel,
  }));
  const body = el("div", undefined, { class: "collapsible-body" });
  body.append(el(headingTag, headingText), el("p", hintText("details"), { class: "grey-text text-darken-3" }), ...bodyNodes);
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

/* Views that read the live snapshot and poll on its cadence. */
function isLiveFamilyView(view) {
  return view === "graph" || view === "overview";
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
    filter: view === "work" ? state.queueFilter : "",
  });
}

function updateTabIndicator() {
  const indicator = dom.tabIndicator;
  if (!indicator || !indicator.style) return;
  const activeTab = dom.viewTabs.find((tab) => tab.dataset.view === state.activeView);
  const tabLi = activeTab?.parentNode && activeTab.parentNode.nodeType === 1 && activeTab.parentNode.classList.contains("tab") ? activeTab.parentNode : null;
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
  const facLabel = fac ? `${fac.name || fac.factory_id} (${fac.current_version || T.unknown_not_provided})` : (state.selectedFactoryId || "");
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
    setTextIfChanged(tab, getViewLabel(view, view));
    tab.classList.toggle("active", isCurrent);
    tab.classList.toggle("blue-grey-text", !available);
    tab.classList.toggle("text-lighten-2", !available);
    if (parentLi) parentLi.classList.toggle("disabled", !available);
    if (parentLi && String(parentLi.tagName).toLowerCase() === "li" && !parentLi.classList.contains("tab")) parentLi.classList.toggle("active", isCurrent);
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
let sidebarStaleSlot = null;
let sidebarSecondaryBody = null;
let sidebarSecondarySig = null;
let sidebarStaleSig = "";
let sidebarMode = "";
const sidebarItems = new Map();

function ensureSidebarSecondaryContainer() {
  const parent = dom.factoriesList?.parentNode;
  if (!parent) return null;
  if (!sidebarSecondaryBox || sidebarSecondaryBox.parentNode !== parent) {
    sidebarSecondaryBox = el("div", undefined, { class: "section" });
    sidebarStaleSlot = el("div");
    sidebarSecondaryBody = el("div");
    sidebarSecondaryBox.append(sidebarStaleSlot, sidebarSecondaryBody);
    parent.append(sidebarSecondaryBox);
    sidebarSecondarySig = null;
    sidebarStaleSig = "";
  }
  return sidebarSecondaryBox;
}

/* What a status dot says: a symbol and a word (never colour alone) plus its text alternative. Damaged entries and
   factories without a readable summary say "evidence unavailable"; nothing is guessed. */
function factoryDotModel(f, kind) {
  let meta;
  let attention = 0;
  if (kind === "deleted") {
    meta = resolveStatusMeta("deleted");
  } else if (kind === "damaged" || !f.summary || f.summary.evidence !== "available") {
    meta = resolveAbsenceMeta("evidence unavailable");
  } else {
    meta = resolveStatusMeta(f.summary.state);
    attention = Number.isInteger(f.summary.attention_count) && f.summary.attention_count > 0 ? f.summary.attention_count : 0;
  }
  return { symbol: meta.symbol, label: meta.label, tone: meta.tone, attention };
}

function createSidebarItem(f, targetView) {
  const canLink = typeof f.factory_id === "string" && VALID_ID.test(f.factory_id);
  const nameStrong = el("strong");
  const meta = el("div");
  const status = el("div");
  const entry = { canLink, nameStrong, meta, status, dotSig: null, selected: null, root: null };
  if (!canLink) {
    entry.root = el("div", undefined, { class: "collection-item grey-text text-darken-4" });
  } else {
    const href = pageUrl({ factory: f.factory_id, view: targetView || "overview" });
    entry.root = el("a", undefined, { href, class: "collection-item grey-text text-darken-4" });
    entry.root.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      if (isNarrowViewport()) setDrawerOpen(false, "main");
      navigateToUrl(href, true);
    });
  }
  const nameBox = el("div");
  nameBox.append(nameStrong);
  entry.root.append(nameBox, meta, status);
  return entry;
}

/* Updates one row in place, so a poll never replaces a link that has focus. */
function patchSidebarItem(entry, f, metaText, kind) {
  const selected = entry.canLink && f.factory_id === state.selectedFactoryId;
  if (entry.selected !== selected) {
    entry.selected = selected;
    setAttrIfChanged(entry.root, "class", selected ? "collection-item active teal darken-3 white-text" : "collection-item grey-text text-darken-4");
    if (selected) entry.root.setAttribute("aria-current", "page");
    else entry.root.removeAttribute("aria-current");
    setAttrIfChanged(entry.meta, "class", selected ? "white-text" : "grey-text text-darken-3");
  }
  setTextIfChanged(entry.nameStrong, f.name || f.factory_id || T.unknown_factory);
  setTextIfChanged(entry.meta, metaText);
  const dot = factoryDotModel(f, kind);
  const sig = JSON.stringify(dot);
  if (sig === entry.dotSig) return;
  entry.dotSig = sig;
  const chip = el("span", `${dot.symbol} ${dot.label}`, { class: `chip ${toneClasses(dot.tone)}`, role: "img", "aria-label": T.sidebar_status_alt(dot.label) });
  const nodes = [chip];
  if (dot.attention > 0) nodes.push(document.createTextNode(" "), el("span", T.sidebar_attention(dot.attention), { class: `chip ${toneClasses("warn")}` }));
  entry.status.replaceChildren(...nodes);
}

function buildSidebarSecondary() {
  const frag = [];
  if (state.damagedFactories.length > 0) {
    const dmgSec = el("section", undefined, { class: "section" });
    dmgSec.append(el("h3", T.damaged_uncertain(state.damagedFactories.length), { class: "red-text text-darken-4" }));
    const dmgList = el("div", undefined, { class: "collection" });
    for (const f of state.damagedFactories) {
      if (!f || typeof f.factory_id !== "string") continue;
      const item = createSidebarItem(f, "definition");
      patchSidebarItem(item, f, T.damaged_uncertain_3(f.factory_id), "damaged");
      dmgList.append(item.root);
    }
    dmgSec.append(dmgList);
    frag.push(dmgSec);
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
      const item = createSidebarItem(f, "overview");
      patchSidebarItem(item, f, T.deleted_3(f.current_version || T.unknown_version, deletedAt, f.factory_id), "deleted");
      delList.append(item.root);
    }
    delBody.append(delList);
  }
  deletedDetails.append(delBody);
  frag.push(deletedDetails);
  return frag;
}

function renderSidebarFactories() {
  if (!dom.factoriesList) return;
  const secondary = ensureSidebarSecondaryContainer();
  const setMode = (mode) => {
    if (sidebarMode === mode) return false;
    sidebarMode = mode;
    sidebarItems.clear();
    dom.factoriesList.replaceChildren();
    return true;
  };
  if (state.factoriesStatus === "loading") {
    setMode("loading");
    dom.factoriesList.replaceChildren();
    dom.factoriesList.setAttribute("aria-busy", "true");
    dom.factoriesList.append(el("div", T.loading_factories, { class: `collection-item ${toneClasses("muted")}` }));
    if (sidebarSecondaryBody) sidebarSecondaryBody.replaceChildren();
    sidebarSecondarySig = null;
    return;
  }
  dom.factoriesList.setAttribute("aria-busy", "false");
  if (state.factoriesStatus === "error" || state.factoriesError) {
    setMode("error");
    dom.factoriesList.replaceChildren();
    const err = state.factoriesError || { status: null, message: T.failed_to_load_factories_list, detail: "" };
    const errBox = el("div", undefined, { class: `collection-item ${toneClasses("error")}`, role: "alert" });
    const head = el("div");
    head.append(el("span", err.status ? T.http(err.status) : T.error, { class: `chip ${toneClasses("error")}` }));
    head.append(el("strong", err.message || T.request_failed));
    errBox.append(head);
    if (err.detail) errBox.append(el("p", err.detail));
    dom.factoriesList.append(errBox);
    if (sidebarSecondaryBody) sidebarSecondaryBody.replaceChildren();
    sidebarSecondarySig = null;
    return;
  }
  const hasAny = state.factories.length > 0 || state.deletedFactories.length > 0 || state.damagedFactories.length > 0;
  const active = state.factories.filter((f) => f && typeof f.factory_id === "string");
  if (!hasAny || !active.length) {
    const mode = !hasAny ? "none" : "no-active";
    setMode(mode);
    dom.factoriesList.replaceChildren();
    const item = el("div", undefined, { class: "collection-item" });
    item.append(!hasAny
      ? absenceNode(state.factoriesAbsence || { absence: "no records", explanation: T.no_published_factories_2 })
      : absenceNode({ absence: "no records", explanation: T.no_active_factories_2 }));
    dom.factoriesList.append(item);
  } else {
    setMode("list");
    const wanted = new Set(active.map((f) => f.factory_id));
    for (const [id, entry] of sidebarItems) {
      if (!wanted.has(id)) {
        entry.root.remove();
        sidebarItems.delete(id);
      }
    }
    active.forEach((f, index) => {
      let entry = sidebarItems.get(f.factory_id);
      if (!entry) {
        entry = createSidebarItem(f, "overview");
        sidebarItems.set(f.factory_id, entry);
      }
      patchSidebarItem(entry, f, `${f.current_version || T.unknown_version} · ${resolveSidebarManagementLabel(f.management)} · ${f.factory_id}`, "active");
      /* Only move a row that is out of place: moving an attached node would drop its focus. */
      if (dom.factoriesList.children[index] !== entry.root) dom.factoriesList.insertBefore(entry.root, dom.factoriesList.children[index] || null);
    });
  }

  if (!secondary) return;
  sidebarStaleSig = syncStaleSlot(sidebarStaleSlot, state.factoriesStale, sidebarStaleSig);
  const sig = JSON.stringify([state.damagedFactories, state.deletedFactories, state.selectedFactoryId]);
  if (sig !== sidebarSecondarySig) {
    sidebarSecondarySig = sig;
    sidebarSecondaryBody.replaceChildren(...buildSidebarSecondary());
  }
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

/* The one-line status on a card: the Overview's own wording for the same state, fed by the summary. */
function factoryCardStatusText(summary) {
  const progress = summary.progress && typeof summary.progress === "object"
    ? {
      total: summary.progress.total,
      finished: summary.progress.finished,
      active: (Array.isArray(summary.progress.active) ? summary.progress.active : []).map((st) => ({ number: st.number, id: st.id, stateKey: st.state_key })),
    }
    : null;
  return overviewStatusText(summary, summary.state, progress);
}

function createFactoryCard(f) {
  const article = el("article", undefined, { class: "card" });
  const body = el("div", undefined, { class: "card-content" });
  const title = el("h4", undefined, { class: "card-title" });
  const pillSlot = el("div");
  const statusEl = el("p");
  const facts = el("div");
  body.append(title, pillSlot, statusEl, facts);
  const action = el("div", undefined, { class: "card-action" });
  article.append(body, action);
  const col = el("div", undefined, { class: "col s12 m6 l4" });
  col.append(article);
  const href = pageUrl({ factory: f.factory_id, view: "overview" });
  const link = buildLink(T.open_overview_for(f.name || f.factory_id), href, "btn teal darken-3 white-text");
  action.append(link);
  return { col, title, pillSlot, statusEl, facts, link, sig: null };
}

function patchFactoryCard(card, f) {
  setTextIfChanged(card.title, f.name || f.factory_id);
  setTextIfChanged(card.link, T.open_overview_for(f.name || f.factory_id));
  const sig = JSON.stringify([f.name, f.summary]);
  if (sig === card.sig) return;
  card.sig = sig;
  const summary = f.summary;
  if (!summary || summary.evidence !== "available") {
    card.pillSlot.replaceChildren(absenceNode({
      absence: "evidence unavailable",
      explanation: summary && typeof summary.explanation === "string" && summary.explanation ? summary.explanation : T.factory_card_no_summary,
    }));
    card.statusEl.replaceChildren();
    card.facts.replaceChildren();
    return;
  }
  const meta = resolveStatusMeta(summary.state);
  card.pillSlot.replaceChildren(el("span", `${meta.symbol} ${meta.label}`, { class: `chip ${toneClasses(meta.tone)}` }));
  setTextIfChanged(card.statusEl, factoryCardStatusText(summary));
  const depth = Number.isInteger(summary.queue_depth) ? summary.queue_depth : 0;
  const attention = Number.isInteger(summary.attention_count) ? summary.attention_count : 0;
  const attentionTone = attention > 0 ? "warn" : "muted";
  card.facts.replaceChildren(
    el("span", depth > 0 ? T.overview_queue_depth(depth) : T.factory_card_queue_empty, { class: `chip ${toneClasses("info")}` }),
    document.createTextNode(" "),
    el("span", attention > 0 ? T.factory_card_attention(attention) : T.factory_card_attention_none, { class: `chip ${toneClasses(attentionTone)}` }),
  );
}

function createFactoriesDom() {
  const root = el("div");
  const staleSlot = el("div");
  const activeSlot = el("div");
  const heading = el("h3", T.factory_cards_heading);
  const row = el("div", undefined, { class: "row" });
  const detailsHost = el("div");
  const noneSlot = el("div");
  const damagedSlot = el("div");
  const deletedSlot = el("div");
  activeSlot.append(noneSlot, heading, row, detailsHost);
  root.append(staleSlot, activeSlot, damagedSlot, deletedSlot);
  return { root, staleSlot, staleSig: "", heading, row, detailsHost, details: null, detailsNeeded: false, idsSig: null, noneSlot, cards: new Map(), damagedSlot, damagedSig: null, deletedSlot, deletedSig: null };
}

function patchFactoriesDom(fd) {
  fd.staleSig = syncStaleSlot(fd.staleSlot, state.factoriesStale, fd.staleSig);
  const active = state.factories.filter((f) => f && typeof f.factory_id === "string");
  fd.heading.hidden = fd.row.hidden = active.length === 0;
  if (!active.length) {
    if (!fd.noneSlot.firstChild) fd.noneSlot.append(banner(T.no_records_3, T.no_active_factories, T.no_active_factories, T.no_active_factories_remain_see_damaged));
    fd.row.replaceChildren();
    fd.cards.clear();
    fd.detailsHost.replaceChildren();
    fd.details = null;
    fd.idsSig = null;
  } else {
    fd.noneSlot.replaceChildren();
    const wanted = new Set(active.map((f) => f.factory_id));
    for (const [id, card] of fd.cards) {
      if (!wanted.has(id)) {
        card.col.remove();
        fd.cards.delete(id);
      }
    }
    active.forEach((f, index) => {
      let card = fd.cards.get(f.factory_id);
      if (!card) {
        card = createFactoryCard(f);
        fd.cards.set(f.factory_id, card);
      }
      patchFactoryCard(card, f);
      if (fd.row.children[index] !== card.col) fd.row.insertBefore(card.col, fd.row.children[index] || null);
    });
    /* The identifiers keep their own Details, in the shape the table always had. */
    const idsSig = JSON.stringify(active.map((f) => [f.factory_id, f.name, f.current_version, f.management]));
    if (idsSig !== fd.idsSig) {
      fd.idsSig = idsSig;
      const evidenceRows = active.map((f) => [
        { asRowHeader: true, content: el("strong", f.name || f.factory_id) },
        el("code", f.factory_id),
        f.current_version || T.unknown_not_provided,
        statusPill(f.management),
      ]);
      const table = buildTable(T.identifiers_of_the_published_active_fa, [T.factory, T.factory_id, legacyLabelOf("currentVersion"), legacyLabelOf("management")], evidenceRows);
      const needOpen = active.some((f) => !f.current_version || !f.management);
      if (!fd.details) {
        fd.detailsBody = el("div");
        fd.details = detailsDisclosure(T.factory_identifiers, [fd.detailsBody], needOpen, undefined, "h3");
        fd.detailsHost.append(fd.details);
      } else if (needOpen && !fd.detailsNeeded) {
        setDetailsOpen(fd.details, true);
      }
      fd.detailsNeeded = needOpen;
      fd.detailsBody.replaceChildren(table);
    }
  }

  const damagedSig = JSON.stringify(state.damagedFactories);
  if (damagedSig !== fd.damagedSig) {
    fd.damagedSig = damagedSig;
    fd.damagedSlot.replaceChildren(...(state.damagedFactories.length ? [buildDamagedSection()] : []));
  }
  const deletedSig = JSON.stringify(state.deletedFactories);
  if (deletedSig !== fd.deletedSig) {
    fd.deletedSig = deletedSig;
    fd.deletedSlot.replaceChildren(...(state.deletedFactories.length ? [buildDeletedSection()] : []));
  }
}

function buildDamagedSection() {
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
      absenceNode({ absence: "evidence unavailable", explanation: T.factory_card_damaged_summary }),
      f.explanation || T.deletion_evidence_is_damaged,
      canOpen
        ? buildLink(T.inspect(f.name || f.factory_id), pageUrl({ factory: f.factory_id, view: "definition" }), "btn-flat teal-text text-darken-3")
        : "—",
    ];
  });
  dmgBody.append(buildTable(T.factories_with_damaged_deletion_eviden, [T.factory, T.factory_id, T.status, T.factory_summary, T.explanation, T.inspect_2], dmgRows));
  dmgSec.append(dmgBody);
  return dmgSec;
}

function buildDeletedSection() {
  const delSec = el("section", undefined, { class: "card" });
  const delBody = el("div", undefined, { class: "card-content" });
  delBody.append(el("h3", T.deleted_factories, { class: "card-title" }));
  const delRows = state.deletedFactories.map((f) => {
    const href = pageUrl({ factory: f.factory_id, view: "overview" });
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
  return delSec;
}

/* The Factories page: a card per active factory, patched in place so a list poll keeps focus on a card's link. */
function renderFactoriesView(container) {
  if (state.factoriesStatus === "loading") {
    state.factoriesDom = null;
    container.replaceChildren(el("p", T.loading_factories));
    return;
  }
  if (state.factoriesStatus === "error" || state.factoriesError) {
    state.factoriesDom = null;
    const err = state.factoriesError || { status: null, message: T.unable_to_load_factories_list, detail: "" };
    container.replaceChildren(errorBanner(err.status, err.message || T.unable_to_load_factories_list, err.detail));
    return;
  }
  const hasAny = state.factories.length > 0 || state.deletedFactories.length > 0 || state.damagedFactories.length > 0;
  if (!hasAny) {
    state.factoriesDom = null;
    container.replaceChildren(state.factoriesAbsence
      ? banner(state.factoriesAbsence.absence, undefined, T.no_published_factories, state.factoriesAbsence.explanation || T.no_factories_are_published_in_this_con)
      : banner(T.no_records_3, T.no_records_2, T.no_published_factories, T.no_factories_are_published_in_this_con));
    return;
  }
  let fd = state.factoriesDom;
  if (!fd || fd.root.parentNode !== container) {
    fd = createFactoriesDom();
    state.factoriesDom = fd;
    container.replaceChildren(fd.root);
  }
  patchFactoriesDom(fd);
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
    factItem(T.head_input, isAbsenceObject(head.input) ? absenceNode(head.input) : (head.input ? `${head.input.reference || head.input.input_id || T.unknown_not_provided} (${head.input.bound_version || T.unknown_not_provided})` : statusPill(undefined))),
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
    summaryEl: null,
    durationDd: null,
    modelDd: null,
    nodeDetails: null,
    detailsBody: null,
    detailsNeeded: false,
    leadState: null,
    troubleInputs: null,
    outputAtt: null,
    outputSec: null,
    outputBody: null,
    outputLoadedKey: "",
    outputFactoryId: "",
    outputNodeSnapshot: null,
    outputHasRendered: false,
    outputLastError: false,
    outputEvidenceUnavailable: false,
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
  ds.outputAtt = null;
  ds.outputLoadedKey = "";
  ds.outputFactoryId = "";
  ds.outputNodeSnapshot = null;
  ds.outputHasRendered = false;
  ds.outputLastError = false;
  ds.outputEvidenceUnavailable = false;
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

function renderDelegateOutputSection(del, evidenceSink) {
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
    factItem(T.error_class, del.error_class || T.none_2),
    ...(del.session_id ? [factItem(T.session_id, del.session_id)] : []),
    factItem(T.transcript, transcriptNode),
    factItem(T.usage, formatDelegateUsageText(del.usage)),
  );
  /* Posture, versions, session and transcript are evidence: they go under the attempt's Details, the warning pill stays beside the heading. */
  if (evidenceSink) {
    evidenceSink.push(metaDl);
    if (!isBypass) return null;
  } else {
    sec.append(metaDl);
  }
  return sec;
}

function renderCommandOutputSection(cmd, evidenceSink) {
  const cmdSec = el("div", undefined, { class: "section" });
  cmdSec.append(el("h6", T.command_output));
  const metaDl = el("dl", undefined, { class: "row" });
  metaDl.append(
    factItem(T.exit_code, cmd.exit_code === null || cmd.exit_code === undefined ? T.null : String(cmd.exit_code)),
    factItem(T.signal, cmd.signal || T.none_2),
    factItem(T.duration, cmd.duration_ms !== undefined ? T.ms(cmd.duration_ms) : T.unknown_not_provided),
    factItem(T.output_bytes, T.stdout_b_stderr_b(cmd.stdout_bytes ?? 0, cmd.stderr_bytes ?? 0)),
  );
  /* Exit code and signal are evidence: they go under the attempt's Details. */
  if (evidenceSink) evidenceSink.push(metaDl); else cmdSec.append(metaDl);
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

function formatLadderMeta(ladder, truncateModel = true, maxModelChars = 22) {
  if (!ladder || typeof ladder !== "object" || typeof ladder.model !== "string" || !ladder.model) return "";
  const modelText = truncateModel && ladder.model.length > maxModelChars ? `${ladder.model.slice(0, maxModelChars - 1)}…` : ladder.model;
  return T.node_ladder_meta(modelText, ladder.try_in_rung ?? 1, ladder.rung_tries ?? 1, ladder.rung ?? 1, ladder.total_rungs ?? 1);
}

function formatSkippedRungsText(skipped) {
  if (!Array.isArray(skipped) || skipped.length === 0) return "";
  return skipped.map((s) => T.skipped_rung_item(s.rung, s.model, s.cause)).join(", ");
}

function buildAttemptLadderNode(lad, attStatus) {
  if (!lad || typeof lad !== "object" || typeof lad.model !== "string") return null;
  const sec = el("div", undefined, { class: "section" });
  const isInFlight = attStatus === "pending" || attStatus === "waiting" || attStatus === "running";
  const outcomeText = lad.outcome === "unreachable"
    ? T.ladder_outcome_unreachable(lad.model_failure_cause)
    : (lad.outcome || (isInFlight ? T.ladder_outcome_in_progress : T.ladder_outcome_none));
  const headline = T.ladder_attempt_summary(
    lad.model,
    lad.thinking,
    lad.rung ?? 1,
    lad.total_rungs ?? 1,
    lad.try_in_rung ?? 1,
    lad.rung_tries ?? 1,
    outcomeText,
  );
  const label = lad.fallback_persona ? `${headline} · ${T.node_ladder_fallback(lad.fallback_persona)}` : headline;
  sec.append(el("h6", T.ladder_attempt_label), el("p", label, { class: "mono" }));
  if (lad.next_reason) {
    sec.append(el("p", T.ladder_next_reason(lad.next_reason), { class: "grey-text text-darken-3" }));
  }
  return sec;
}

function buildAttemptBodyNodes(att, attKey, ds, existingEntry, nextTrackedDisclosures, nextFocusTargets) {
  const nodes = [];
  const evidence = [];
  let outputsEntry = null;
  let artifactsEntry = null;

  const ladderSec = buildAttemptLadderNode(att.ladder, att.status);
  if (ladderSec) nodes.push(ladderSec);

  for (const [label, value] of [[T.provider_error, att.provider_error], [T.last_response, att.last_response]]) {
    if (!value) continue;
    const trace = el("div", undefined, { class: "section" });
    trace.append(el("h6", label), el("div", value, { class: "output-text" }));
    nodes.push(trace);
  }
  if (att.evidence === "available") {
    const facts = el("dl", undefined, { class: "row" });
    facts.append(
      factItem(T.attempt_id, isAbsenceObject(att.attempt_id) ? absenceNode(att.attempt_id) : el("code", att.attempt_id)),
    );
    if (isAbsenceObject(att.attempt_number)) {
      facts.append(factItem(T.attempt_number, absenceNode(att.attempt_number)));
    }
    if (att.completed_at) facts.append(factItem(T.completed_at, att.completed_at));
    evidence.push(facts);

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
      nodes.push(renderCommandOutputSection(att.command, evidence));
    }
    if (att.delegate && typeof att.delegate === "object") {
      const delegateSec = renderDelegateOutputSection(att.delegate, evidence);
      if (delegateSec) nodes.push(delegateSec);
    }

    if (att.verification && Array.isArray(att.verification.items) && att.verification.items.length > 0) {
      const verSec = el("div", undefined, { class: "section" });
      verSec.append(el("h6", T.verification));
      const verList = el("ul", undefined, { class: "collection" });
      for (const item of att.verification.items) {
        const li = el("li", undefined, { class: "collection-item" });
        const head = el("div");
        head.append(
          statusPill(item.result),
          document.createTextNode(" "),
          el("code", item.check_id || T.unknown_3),
          document.createTextNode(` · ${item.applicability || T.unknown_3} · ${item.scope_kind || T.unknown_3}`),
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
            const label = art.action ? `${art.type || T.artifact} (${art.action})` : (art.type || T.artifact);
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
      nodes.push(el("p", T.truncated_character_omitted(att.omitted_characters), { class: "grey-text text-darken-3" }));
    }
  } else {
    nodes.push(absenceNode(att));
    if (isAbsenceObject(att.attempt_number)) {
      const facts = el("dl", undefined, { class: "row" });
      facts.append(factItem(T.attempt_number, absenceNode(att.attempt_number)));
      evidence.push(facts);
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
      evidence.push(causesSec);
    }
    if (att.command && typeof att.command === "object") {
      nodes.push(renderCommandOutputSection(att.command, evidence));
    }
    if (att.delegate && typeof att.delegate === "object") {
      const delegateSec = renderDelegateOutputSection(att.delegate, evidence);
      if (delegateSec) nodes.push(delegateSec);
    }
    if (typeof att.omitted_characters === "number" && att.omitted_characters > 0) {
      nodes.push(el("p", T.truncated_character_omitted(att.omitted_characters), { class: "grey-text text-darken-3" }));
    }
  }
  /* Lineage ids, exit code, signal, posture and causes of this attempt sit under one Details that opens itself only for trouble. */
  let evidenceEntry = null;
  if (evidence.length > 0) {
    const evKey = `${attKey}:evidence`;
    const evFocusKey = `output:${evKey}`;
    const trouble = isEvidenceTrouble(att.evidence) || isAbsenceObject(att.attempt_id) || isAbsenceObject(att.attempt_number);
    const evOpen = ds?.outputDisclosureOpen?.has(evKey) ? Boolean(ds.outputDisclosureOpen.get(evKey)) : trouble;
    const details = detailsDisclosure(T.attempt_evidence, evidence, evOpen, attemptHeadingOf(att), "h6");
    const summaryEl = details.children[0];
    summaryEl.setAttribute("data-focus-key", evFocusKey);
    evidenceEntry = { details, summaryEl, defaultOpen: trouble };
    nodes.push(details);
    nextTrackedDisclosures.set(evKey, { detailsEl: details, defaultOpen: trouble });
    nextFocusTargets.set(evFocusKey, summaryEl);
  }
  return { nodes, outputsEntry, artifactsEntry, evidenceEntry };
}

function attemptHeadingOf(att) {
  return typeof att.attempt_number === "number"
    ? T.attempt_of(att.attempt_number, att.max_attempts ?? T.unknown_mark)
    : T.attempt_number_unverified_of(att.max_attempts ?? T.unknown_mark);
}

function upsertAttemptDisclosure(att, attKey, isOpen, defaultOpen, ds, existingEntry, nextTrackedDisclosures, nextFocusTargets) {
  const attemptHeading = attemptHeadingOf(att);
  const statusLabel = att.status_text || undefined;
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
      evidenceEntry: built.evidenceEntry,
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
      entry.evidenceEntry = built.evidenceEntry;
    } else {
      if (entry.evidenceEntry) {
        const evKey = `${attKey}:evidence`;
        const evFocusKey = `output:${evKey}`;
        const evOpen = ds?.outputDisclosureOpen?.has(evKey) ? Boolean(ds.outputDisclosureOpen.get(evKey)) : entry.evidenceEntry.defaultOpen;
        setDetailsOpen(entry.evidenceEntry.details, evOpen);
        nextTrackedDisclosures.set(evKey, { detailsEl: entry.evidenceEntry.details, defaultOpen: entry.evidenceEntry.defaultOpen });
        nextFocusTargets.set(evFocusKey, entry.evidenceEntry.summaryEl);
      }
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

function outputAttemptsOf(data) {
  if (!data || typeof data !== "object") return [];
  return Array.isArray(data.attempts)
    ? data.attempts.filter((a) => a && typeof a === "object")
    : (data.latest_attempt && typeof data.latest_attempt === "object" ? [data.latest_attempt] : []);
}

function renderAttemptOutputBody(slot, data, errorInfo, ds) {
  renderAttemptOutputSlot(slot, data, errorInfo, ds);
  if (ds) {
    ds.outputAtt = errorInfo ? null : (outputAttemptsOf(data)[0] || null);
    ds.outputEvidenceUnavailable = Boolean(!errorInfo && data && typeof data === "object" && (
      isEvidenceTrouble(data.evidence)
      || (isAbsenceObject(data) && data.absence === "evidence unavailable")
    ));
    refreshPanelLead(ds);
  }
}

function renderAttemptOutputSlot(slot, data, errorInfo, ds) {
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
  const attempts = outputAttemptsOf(data);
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
  const skippedText = formatSkippedRungsText(data.skipped_rungs);
  if (skippedText) {
    nodes.push(el("p", `${T.skipped_rungs_unavailable}: ${skippedText}`, { class: "grey-text text-darken-3" }));
  }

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
    nodes.push(el("p", data.omitted_marker || T.truncated_attempt_omitted(data.omitted_attempts), { class: "grey-text text-darken-3" }));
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
  ds.outputEvidenceUnavailable = false;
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
    if (seq !== state.outputRequestSeq || factoryId !== state.selectedFactoryId || nodeId !== state.selectedGraphNodeId || state.activeView !== "graph") return;
    if (!matchesSelectedOutputTarget(data, factoryId, nodeId)) {
      const gotFactory = data && typeof data === "object" && typeof data.factory_id === "string" ? data.factory_id : T.missing_2;
      const gotNode = data && typeof data === "object" && typeof data.node_id === "string" ? data.node_id : T.missing_2;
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
    if (seq !== state.outputRequestSeq || factoryId !== state.selectedFactoryId || nodeId !== state.selectedGraphNodeId || state.activeView !== "graph") return;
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
    statusPill(node.status, node.status_text || undefined),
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
      factItem(T.attempt_count, T.of(att.attempt_number ?? T.unknown_mark, att.max_attempts ?? T.unknown_mark)),
      factItem(T.instance_id, el("code", att.instance_id)),
      factItem(T.process_state, att.process_state),
      factItem(T.resource_state, att.resource_state),
    );
    if (att.result_status) items.push(factItem(T.result_status, att.result_status));
    if (att.summary) items.push(factItem(T.summary, att.summary));
    if (att.command) {
      items.push(factItem(T.command_outcome, T.exit_signal_duration_ms(att.command.exit_code ?? T.null, att.command.signal ?? T.none_2, att.command.duration_ms)));
    }
    if (Array.isArray(att.waiting_on) && att.waiting_on.length) {
      items.push(factItem(T.waiting_on, att.waiting_on.join(", ")));
    }
    if (att.loop) {
      items.push(factItem(T.review_loop, T.attempt(att.loop.attempt, att.loop.max_attempts, att.loop.finalized ? T.finalized : T.not_finalized, att.loop.last_verdict ? T.last_verdict(att.loop.last_verdict) : "")));
    }
  }
  if (node.ladder && typeof node.ladder === "object") {
    const lad = node.ladder;
    const ladText = T.node_ladder_meta(lad.model, lad.try_in_rung ?? 1, lad.rung_tries ?? 1, lad.rung ?? 1, lad.total_rungs ?? 1);
    items.push(factItem(T.ladder_attempt_label, lad.fallback_persona ? `${ladText} · ${T.node_ladder_fallback(lad.fallback_persona)}` : ladText));
    const skippedText = formatSkippedRungsText(lad.skipped_rungs);
    if (skippedText) items.push(factItem(T.skipped_rungs_unavailable, skippedText));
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

function leadItem(label) {
  const box = el("div", undefined, { class: "col s12 m6" });
  const dd = el("dd");
  box.append(el("dt", label, { class: "grey-text text-darken-3" }), dd);
  return { box, dd };
}

/* Model or harness, preferring delegate evidence from Attempt output and falling back to the bound Pi agent model from /live; a command node runs no model. */
function panelModelText(node, att, outAtt, ds) {
  if (node.kind === "command" || (att && att.command) || (outAtt && outAtt.command && !outAtt.delegate)) return T.node_model_not_applicable;
  if (node.ladder && typeof node.ladder === "object" && typeof node.ladder.model === "string" && node.ladder.model.trim()) {
    return formatLadderMeta(node.ladder, false);
  }
  const nodeModel = typeof node.model === "string" && node.model.trim() ? node.model.trim() : "";
  if (!outAtt && !ds.outputHasRendered) return nodeModel || T.node_model_not_loaded;
  if (!outAtt && (ds.outputLastError || ds.outputEvidenceUnavailable)) return nodeModel || T.node_model_unreadable;
  const delegate = outAtt && outAtt.delegate && typeof outAtt.delegate === "object" ? outAtt.delegate : null;
  const harness = delegate && typeof delegate.harness === "string" && delegate.harness ? delegate.harness : "";
  const model = delegate && delegate.usage && typeof delegate.usage.model === "string" && delegate.usage.model ? delegate.usage.model : "";
  if (model && harness) return T.node_model_value(model, harness);
  return model || harness || nodeModel || T.not_recorded;
}

/* Details opens by itself only for damaged, uncertain or unavailable evidence or a bound version that differs from the current one. */
function nodeDetailsTrouble(ds) {
  const c = ds.troubleInputs;
  if (!c) return false;
  /* An Uncertain node (needs_attention) is unresolved evidence, so its Details opens by itself. */
  if (c.node.status === "needs_attention" || isEvidenceTrouble(c.node.status)) return true;
  if (c.att && isAbsenceObject(c.att.attempt_id)) return true;
  if (c.cfgLink && isAbsenceObject(c.cfgLink)) return true;
  if (ds.outputEvidenceUnavailable) return true;
  if (ds.outputAtt && isEvidenceTrouble(ds.outputAtt.evidence)) return true;
  return Boolean(c.boundVersion && c.currentVersion && c.boundVersion !== c.currentVersion);
}

/* Re-reads the answer-first lines (summary, duration, model or harness) in place; runs on every poll and when the Attempt output arrives. */
function refreshPanelLead(ds) {
  const lead = ds.leadState;
  if (ds.mode !== "node" || !lead || !ds.summaryEl) return;
  setTextIfChanged(ds.summaryEl, oneLineSummary(lead.att && lead.att.summary) || oneLineSummary(ds.outputAtt && ds.outputAtt.summary) || T.no_summary_recorded);
  const durationText = lead.duration ? formatNodeDuration(lead.duration.ms) : null;
  setTextIfChanged(ds.durationDd, durationText ? (lead.duration.running ? T.duration_so_far(durationText) : durationText) : T.not_recorded);
  setTextIfChanged(ds.modelDd, panelModelText(lead.node, lead.att, ds.outputAtt, ds));
  const needed = nodeDetailsTrouble(ds);
  if (needed && !ds.detailsNeeded && ds.nodeDetails) setDetailsOpen(ds.nodeDetails, true);
  ds.detailsNeeded = needed;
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
      ds.summaryEl = null;
      ds.durationDd = null;
      ds.modelDd = null;
      ds.nodeDetails = null;
      ds.detailsBody = null;
      ds.detailsNeeded = false;
      ds.leadState = null;
      ds.troubleInputs = null;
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
      ladder: node.ladder || null,
      join: node.join || null,
    }),
    causes: att && Array.isArray(att.causes) && att.causes.length ? JSON.stringify(att.causes) : "",
    actions: JSON.stringify(cfgLink ? { cfgLink, bv: boundVersion } : null),
    timestamps: hasTimestamps ? JSON.stringify([att.started_at, att.updated_at, att.completed_at, att.waiting_for_human_since]) : "",
  };
  const buildCauses = () => buildTable(T.node_blocker_failure_causes, [T.source_node, T.state, T.reason, T.check], att.causes.map((c) => [
    el("code", c.node_id),
    statusPill(c.state),
    c.reason,
    c.check ? `${c.check.name} (${c.check.evidence})` : "—",
  ]));
  const buildTimestamps = () => {
    const wrap = el("details", undefined, { class: "collapsible" });
    wrap.append(el("summary", T.optional_attempt_timestamps, { class: "collapsible-header" }));
    const tsBody = el("div", undefined, { class: "collapsible-body" });
    const dl = el("dl", undefined, { class: "row" });
    dl.append(...buildTimestampFactNodes(att));
    tsBody.append(dl);
    wrap.append(tsBody);
    return { wrap, dl };
  };
  const buildActions = (holder) => {
    holder.replaceChildren();
    if (cfgLink && isAbsenceObject(cfgLink)) {
      holder.append(absenceNode(cfgLink));
    } else if (cfgLink && typeof cfgLink.href === "string") {
      holder.append(buildLink(T.view_configuration_for_in(node.id, cfgLink.version || boundVersion || T.bound_version), cfgLink.href, "btn teal darken-3 white-text"));
    }
  };
  ds.leadState = { node, att, duration: options?.duration || null };
  ds.troubleInputs = { node, att, cfgLink, boundVersion, currentVersion: options?.currentVersion || "" };

  if (ds.mode !== "node" || ds.nodeId !== node.id) {
    ds.mode = "node";
    ds.nodeId = node.id;
    ds.sigs = nextSigs;
    ds.bodyPlaceholder = null;
    ds.headerEl = el("div");
    ds.headerEl.append(...buildDetailHeaderNodes(node));
    ds.summaryEl = el("p");
    const durationItem = leadItem(T.duration);
    const modelItem = leadItem(T.node_model_or_harness);
    ds.durationDd = durationItem.dd;
    ds.modelDd = modelItem.dd;
    /* The panel is a polite live region; the elapsed time changes every poll, so this row stays out of announcements. */
    const leadDl = el("dl", undefined, { class: "row", "aria-live": "off" });
    leadDl.append(durationItem.box, modelItem.box);
    ds.reasonEl = nextSigs.reason ? el("p", nextSigs.reason) : null;
    ds.factsDl = el("dl", undefined, { class: "row" });
    ds.factsDl.append(...buildDetailFactNodes(node, att));
    ds.causesWrap = nextSigs.causes ? buildCauses() : null;
    ds.outputSec = el("section", undefined, { class: "card", "aria-live": "off" });
    const outputCardBody = el("div", undefined, { class: "card-content" });
    outputCardBody.append(el("h4", T.attempt_output, { class: "card-title" }));
    ds.outputBody = el("div", undefined, { "aria-busy": "false" });
    outputCardBody.append(ds.outputBody);
    ds.outputSec.append(outputCardBody);
    resetDetailOutputState(ds);
    ds.actionsEl = el("div", undefined, { class: "section" });
    buildActions(ds.actionsEl);
    if (hasTimestamps) {
      const ts = buildTimestamps();
      ds.detailsEl = ts.wrap;
      ds.detailsDl = ts.dl;
    } else {
      ds.detailsEl = null;
      ds.detailsDl = null;
    }
    /* Causes, exit code, signal, policies and lineage ids all live under this one disclosure, never beside the answer. */
    ds.detailsBody = el("div");
    ds.detailsBody.append(...[ds.reasonEl, ds.factsDl, ds.causesWrap, ds.actionsEl, ds.detailsEl].filter(Boolean));
    ds.detailsNeeded = nodeDetailsTrouble(ds);
    ds.nodeDetails = detailsDisclosure(T.node_evidence, [ds.detailsBody], ds.detailsNeeded, node.id, "h4");
    ds.nodeDetails.setAttribute("aria-live", "off");
    detailEl.replaceChildren(ds.headingEl, ds.headerEl, ds.summaryEl, leadDl, ds.outputSec, ds.nodeDetails);
    refreshPanelLead(ds);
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
        ds.detailsBody.insertBefore(ds.reasonEl, ds.factsDl);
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
      ds.causesWrap = buildCauses();
      ds.detailsBody.insertBefore(ds.causesWrap, ds.actionsEl);
    }
  }
  if (nextSigs.actions !== ds.sigs.actions) {
    buildActions(ds.actionsEl);
  }
  if (nextSigs.timestamps !== ds.sigs.timestamps) {
    if (hasTimestamps) {
      if (ds.detailsEl && ds.detailsDl) {
        ds.detailsDl.replaceChildren(...buildTimestampFactNodes(att));
      } else {
        if (ds.detailsEl) ds.detailsEl.remove();
        const ts = buildTimestamps();
        ds.detailsEl = ts.wrap;
        ds.detailsDl = ts.dl;
        ds.detailsBody.append(ds.detailsEl);
      }
    } else if (ds.detailsEl) {
      ds.detailsEl.remove();
      ds.detailsEl = null;
      ds.detailsDl = null;
    }
  }
  ds.sigs = nextSigs;
  refreshPanelLead(ds);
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
    const lblText = T.feedback_max(edge.reject || T.reject, edge.to, edge.max_revisions ?? T.unknown_mark);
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
  const polWord = pol === "require" ? T.edge_policy_require : (pol === "partial" ? T.edge_policy_partial : T.edge_policy_unknown);
  const lblText = `${st} (${polWord})`;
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

/* Node status key: the same node classes the graph draws with, so the swatch can never drift from the node outline. */
const NODE_STATUS_KEY = Object.freeze(["pending", "waiting", "running", "needs_attention", "succeeded", "partial", "failed", "blocked", "skipped", "cancelled"]);

function buildNodeStatusKey() {
  const wrap = el("div", undefined, { class: "section" });
  wrap.append(el("h4", T.node_status_key), el("p", T.node_status_key_note, { class: "grey-text text-darken-3" }));
  const list = el("ul", undefined, { class: "row" });
  for (const key of NODE_STATUS_KEY) {
    const meta = resolveStatusMeta(key);
    const item = el("li", undefined, { class: "col s6 m4 l3" });
    const swatch = svgEl("svg", { width: "30", height: "20", viewBox: "0 0 30 20", "aria-hidden": "true", focusable: "false" });
    const g = svgEl("g", { class: `graph-node status-${key}` });
    g.append(svgEl("rect", { class: "node-box", x: 2, y: 2, width: 26, height: 16, rx: 3 }));
    swatch.append(g);
    item.append(swatch, document.createTextNode(` ${meta.symbol} ${meta.label}`));
    list.append(item);
  }
  wrap.append(list);
  return wrap;
}

function createGraphController(initialGraph, detailEl, initialBoundVersion, initialContext) {
  let currentBoundVersion = initialGraph.bound_version || initialBoundVersion;
  let currentContext = initialContext || {};
  const durationMemo = new Map();
  let durations = new Map();
  let initialLayout = layoutGraphNodes(
    Array.isArray(initialGraph.nodes) ? initialGraph.nodes : [],
    Array.isArray(initialGraph.edges) ? initialGraph.edges : [],
  );
  let initialBox = { x: 0, y: 0, width: initialLayout.width, height: initialLayout.height };
  let viewBox = { ...initialBox };
  const detailState = createDetailState();

  const wrapper = el("section", undefined, { class: "card" });
  const cardBody = el("div", undefined, { class: "card-content" });
  const heading = el("h3", T.run_graph_topology_bound(initialGraph.topology || T.unknown_3, currentBoundVersion || T.unknown_3), { class: "card-title" });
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
      duration: durations.get(nodeId) || null,
      currentVersion: currentContext.currentVersion,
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
    const duration = durations.get(n.id) || null;
    const durationText = duration ? formatNodeDuration(duration.ms) : null;
    /* A running node's elapsed time changes every poll, so it is not part of the node's accessible name (a focused node would be re-read). */
    const nameDuration = duration && !duration.running ? durationText : null;
    const ladderText = n.ladder ? formatLadderMeta(n.ladder, true, durationText ? 13 : 22) : "";
    const baseMeta = n.current_attempt?.loop
      ? T.attempt_4(n.kind || T.unknown_3, n.current_attempt.loop.attempt, n.current_attempt.loop.max_attempts)
      : `${n.kind || "unknown"}`;
    const metaText = durationText ? T.node_meta_duration(baseMeta, durationText) : baseMeta;
    return {
      gClass: `graph-node status-${n.status || "unknown"}${isSelected ? " selected" : ""}`,
      ariaPressed: isSelected ? "true" : "false",
      ariaLabel: T.node_aria_label(n.id, Boolean(n.join), statusLabel, n.reason, nameDuration),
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
      ladderText,
      durationText: durationText || "",
      metaText,
      metaSig: ladderText ? `L:${ladderText}\u0000${durationText || ""}` : `P:${metaText}`,
    };
  }

  function applyNodeMeta(metaEl, d) {
    if (d.ladderText) {
      const ladderPart = d.durationText ? `${d.ladderText} · ` : d.ladderText;
      const children = [svgEl("tspan", { class: "node-ladder-line" }, ladderPart)];
      if (d.durationText) children.push(svgEl("tspan", undefined, d.durationText));
      metaEl.replaceChildren(...children);
    } else {
      setTextIfChanged(metaEl, d.metaText);
    }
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
    const metaEl = svgEl("text", { class: "node-meta-line", x: d.metaX, y: d.metaY });
    applyNodeMeta(metaEl, d);
    g.append(titleEl, statusEl, metaEl);

    const entry = { g, rect, joinPoly, titleEl, statusEl, metaEl, metaSig: d.metaSig, nodeData: n };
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
    if (entry.metaSig !== d.metaSig) {
      applyNodeMeta(entry.metaEl, d);
      entry.metaSig = d.metaSig;
    }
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

  function applyGraph(graph, boundVersion, context) {
    currentBoundVersion = graph.bound_version || boundVersion;
    if (context) currentContext = context;
    setTextIfChanged(heading, T.run_graph_topology_bound(graph.topology || T.unknown_3, currentBoundVersion || T.unknown_3));
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const edges = Array.isArray(graph.edges) ? graph.edges : [];
    const layout = layoutGraphNodes(nodes, edges);
    initialBox = { x: 0, y: 0, width: layout.width, height: layout.height };

    /* Durations are read once per snapshot: elapsed time of a running node comes from the snapshot's own check time and never runs backwards. */
    durations = new Map();
    for (const n of nodes) {
      const duration = summarizeNodeDuration(n, currentContext.checkedAt, durationMemo);
      if (duration) durations.set(n.id, duration);
    }
    const liveKeys = new Set(Array.from(durations.values(), (d) => d.key).filter(Boolean));
    for (const key of Array.from(durationMemo.keys())) if (!liveKeys.has(key)) durationMemo.delete(key);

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
    patchLiveNodeDetail(detailEl, selected, currentBoundVersion, detailState, {
      duration: selected ? durations.get(selected.id) || null : null,
      currentVersion: currentContext.currentVersion,
    });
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
  cardBody.append(stage, buildNodeStatusKey());
  wrapper.append(cardBody);
  applyGraph(initialGraph, initialBoundVersion, currentContext);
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
  const stateVal = liveDisplayState(data);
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
          ? T.differs_from_current(boundVersion, data?.current_version || T.unknown_3)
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
        ? T.attempt_5(run.run_id, run.attempt_id ?? T.unknown_3)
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
  setAttrIfChanged(bannerEl, "class", `card-panel ${toneClasses(meta.tone)}`);
  const head = bannerEl.firstChild;
  const pill = head.children[0];
  setAttrIfChanged(pill, "class", `chip ${toneClasses(meta.tone)}`);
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
    banner("blocked", T.launch_blocker, T.queue_head_blocked(launchBlocker.kind || T.unknown_3), launchBlocker.explanation),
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

function graphContextOf(data) {
  return { checkedAt: data?.checked_at, currentVersion: data?.current_version };
}

function mountOrPatchLiveView(data, transition, stale) {
  dom.content.setAttribute("aria-live", "off");
  const hasRun = hasVerifiedRunIdentity(data);
  const stateVal = liveDisplayState(data);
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
    const priorAnnouncer = state.liveDom?.announcer && state.liveDom.announcer.parentNode === dom.content
      ? state.liveDom.announcer
      : null;
    const announcer = priorAnnouncer || el("div", undefined, { class: "sr-only", "aria-live": "polite" });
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
    const detailsEl = detailsDisclosure(T.run_evidence, [factsEl], detailsNeeded, undefined, "h3");
    const headSig = syncHeadSlot(headSlot, data?.head_status, null);
    const steeringSig = syncSteeringSlot(steeringSlot, data?.steering, null);

    let graphCtrl = null;
    let fallbackGraphSig = "";
    if (hasRenderableGraph(data)) {
      const detailPanel = el("section", undefined, { class: "card", "aria-live": "polite" });
      const detailBody = el("div", undefined, { class: "card-content" });
      detailPanel.append(detailBody);
      graphCtrl = createGraphController(data.graph, detailBody, boundVersion, graphContextOf(data));
      graphSlot.append(graphCtrl.wrapper, detailPanel);
    } else {
      const graphFallback = resolveLiveGraphBanner(data, stateVal);
      fallbackGraphSig = JSON.stringify([graphFallback, data?.restart_report ?? null]);
      graphSlot.append(banner(graphFallback.pillKey, undefined, T.run_graph, graphFallback.reason), ...savedRestartReportNodes(data?.restart_report));
    }

    const liveChildren = [staleSlot, announcer, stateBanner, blockerSlot, leadEl, detailsEl, headSlot, steeringSlot, graphSlot];
    if (priorAnnouncer) {
      reconcileSlotChildren(dom.content, liveChildren);
    } else {
      dom.content.replaceChildren(...liveChildren);
    }
    if (transition?.mode === "next-run") {
      setTextIfChanged(announcer, T.switched_to_run(data.run?.run_id || T.unknown_3, stateVal));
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
      ld.graphCtrl.patch(data.graph, boundVersion, graphContextOf(data));
    } else {
      const detailPanel = el("section", undefined, { class: "card", "aria-live": "polite" });
      const detailBody = el("div", undefined, { class: "card-content" });
      detailPanel.append(detailBody);
      ld.graphCtrl = createGraphController(data.graph, detailBody, boundVersion, graphContextOf(data));
      ld.graphSlot.replaceChildren(ld.graphCtrl.wrapper, detailPanel);
    }
  } else {
    if (ld.graphCtrl) {
      abortOutputRequest();
      ld.graphCtrl = null;
    }
    const graphFallback = resolveLiveGraphBanner(data, stateVal);
    const nextFallbackSig = JSON.stringify([graphFallback, data?.restart_report ?? null]);
    if (nextFallbackSig !== ld.fallbackGraphSig) {
      ld.fallbackGraphSig = nextFallbackSig;
      ld.graphSlot.replaceChildren(banner(graphFallback.pillKey, undefined, T.run_graph, graphFallback.reason), ...savedRestartReportNodes(data?.restart_report));
    }
  }

  const hasStaleNow = Boolean(stale);
  if (hasStaleNow && !ld.hadStale) {
    setTextIfChanged(ld.announcer, T.live_graph_is_stale_last_check(stale.reason, stale.lastCheckedAt || T.unknown_3));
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
  const stateVal = liveDisplayState(data);
  container.append(banner(stateVal, undefined, liveBannerTitle(stateVal, hasRun), data?.reason));
  if (data?.launch_blocker && typeof data.launch_blocker === "object") {
    container.append(banner("blocked", T.launch_blocker, T.queue_head_blocked(data.launch_blocker.kind || T.unknown_3), data.launch_blocker.explanation));
  }
  const lead = el("dl", undefined, { class: "row" });
  for (const f of buildLiveLeadList(data)) {
    lead.append(factItem(f.label, f.build(), f.hint));
  }
  const facts = el("dl", undefined, { class: "row" });
  for (const f of buildLiveFactsList(data)) {
    facts.append(factItem(f.label, f.build()));
  }
  container.append(lead, detailsDisclosure(T.run_evidence, [facts], liveDetailsNeedOpen(data), undefined, "h3"));
  const headBlock = renderHeadStatusBlock(data?.head_status);
  if (headBlock) container.append(headBlock);
  container.append(renderSteeringNotesSection(data?.steering));
  if (hasRenderableGraph(data)) {
    const detailPanel = el("section", undefined, { class: "card", "aria-live": "polite" });
    const detailBody = el("div", undefined, { class: "card-content" });
    detailPanel.append(detailBody);
    container.append(createGraphController(data.graph, detailBody, boundVersion, graphContextOf(data)).wrapper, detailPanel);
  } else {
    const graphFallback = resolveLiveGraphBanner(data, stateVal);
    container.append(banner(graphFallback.pillKey, undefined, T.run_graph, graphFallback.reason));
  }
}

/* ---------- Overview (status line, step chips, progress, timeline) ---------- */

const OVERVIEW_TIMELINE_LIMIT = 3;

function overviewStatusWord(progress) {
  return progress?.active.some((st) => st.stateKey === "waitingForYou") ? LABELS.step.waitingForYou : LABELS.status.running;
}

/* The plain one-line status and, where useful, a second line under it. */
function overviewStatusText(data, stateVal, progress) {
  if (stateVal === "deleted") return T.overview_retired;
  if (stateVal === "uncertain") return T.overview_uncertain;
  if (stateVal === "idle") return T.overview_idle;
  if (stateVal === "waiting") return T.overview_waiting;
  if (stateVal === "blocked") {
    return typeof data?.reason === "string" && data.reason ? T.overview_blocked(data.reason) : T.overview_blocked_plain;
  }
  if (stateVal === "ended") {
    const result = plainRunResult(data);
    return result ? T.overview_ended(result) : T.overview_ended_unconfirmed;
  }
  if (stateVal === "running") {
    const word = overviewStatusWord(progress);
    if (!progress) return word;
    if (progress.active.length === 1) {
      const [only] = progress.active;
      return T.overview_status_step(word, only.number, progress.total, only.id);
    }
    if (progress.active.length > 1) {
      return T.overview_status_parallel(word, progress.active.length, progress.total, progress.active.map((st) => st.id).join(", "));
    }
    return T.overview_status_between(word, progress.finished, progress.total);
  }
  return T.factory_live_state(stateVal);
}

function overviewStepCellNodes(step) {
  const meta = STEP_META[step.stateKey] || STEP_META.unknown;
  const nodes = [el("span", `${meta.symbol} ${meta.label}`, { class: `chip ${toneClasses(meta.tone)}` })];
  if (step.revision > 1) nodes.push(document.createTextNode(" "), el("span", T.overview_revision(step.revision), { class: `chip ${toneClasses("muted")}` }));
  const duration = formatNodeDuration(step.durationMs);
  if (duration) nodes.push(el("div", duration, { class: "grey-text text-darken-3" }));
  if (step.subtree) nodes.push(el("div", T.overview_subtree(step.subtree.finished, step.subtree.total), { class: "grey-text text-darken-3" }));
  return nodes;
}

function createOverviewSteps(progress) {
  const scroller = el("div", undefined, { class: "table-wrap" });
  const table = el("table");
  const headRow = el("tr");
  const bodyRow = el("tr");
  const cells = new Map();
  for (const step of progress.steps) {
    headRow.append(el("th", step.id, { scope: "col" }));
    const cell = el("td");
    bodyRow.append(cell);
    cells.set(step.id, { cell, sig: null });
  }
  const thead = el("thead");
  thead.append(headRow);
  const tbody = el("tbody");
  tbody.append(bodyRow);
  table.append(el("caption", T.overview_steps), thead, tbody);
  scroller.append(table);
  const bar = el("progress", undefined, { "aria-label": T.overview_progress_name });
  if (bar.style) bar.style.width = "100%";
  const meta = el("p");
  return { ids: progress.steps.map((st) => st.id).join("\u0000"), scroller, bar, meta, cells };
}

/* The Restart report saved when a run settled, shown while that run's graph cannot be read. */
function savedRestartReportNodes(report) {
  if (!report || typeof report.summary !== "string" || !report.summary) return [];
  return [el("h4", T.saved_restart_report(report.restart_seq, report.max_restarts)), el("div", report.summary, { class: "output-text" })];
}

function patchOverviewSteps(ov, progress, stateVal, report) {
  const slot = ov.stepsSlot;
  if (!progress) {
    ov.steps = null;
    const note = stateVal === "ended" ? T.overview_steps_not_kept : "";
    const sig = note && JSON.stringify([note, report ?? null]);
    if (ov.stepsNote !== sig) {
      ov.stepsNote = sig;
      slot.replaceChildren(...(note ? [el("p", note, { class: "grey-text text-darken-3" }), ...savedRestartReportNodes(report)] : []));
    }
    return;
  }
  ov.stepsNote = null;
  const ids = progress.steps.map((st) => st.id).join("\u0000");
  if (!ov.steps || ov.steps.ids !== ids) {
    ov.steps = createOverviewSteps(progress);
    slot.replaceChildren(ov.steps.scroller, ov.steps.bar, ov.steps.meta);
  }
  for (const step of progress.steps) {
    const entry = ov.steps.cells.get(step.id);
    const sig = JSON.stringify([step.stateKey, step.revision, step.durationMs, step.subtree]);
    if (entry.sig !== sig) {
      entry.sig = sig;
      entry.cell.replaceChildren(...overviewStepCellNodes(step));
    }
  }
  ov.steps.bar.max = Math.max(1, progress.total);
  ov.steps.bar.value = progress.finished;
  const duration = formatRunDuration(progress.elapsedMs);
  setTextIfChanged(ov.steps.meta, T.overview_join(
    T.overview_steps_finished(progress.finished, progress.total),
    duration ? T.overview_elapsed(duration) : T.overview_elapsed_unknown,
  ));
}

/* Plain wording for where a queued input stands; the head carries the server's own explanation when it is held. */
function overviewQueueState(entry, head) {
  const words = LABELS.values;
  if (entry.has_pending_restart) {
    const headBlocked = head && head.eligible === false && head.blocking_kind && head.blocking_kind !== "empty";
    if (entry.is_head && headBlocked) {
      return typeof head?.explanation === "string" && head.explanation ? T.overview_blocked(head.explanation) : words.queueHeld;
    }
    const pr = entry.pending_restart;
    return T.overview_pending_restart(pr?.restart_seq, pr?.max_restarts);
  }
  if (entry.disposition === "running") return words.queueRunning;
  if (entry.disposition === "launching") return words.queueLaunching;
  if (entry.disposition === "retryable") return words.queueRetry;
  const headBlocked = head && head.eligible === false && head.blocking_kind && head.blocking_kind !== "empty";
  if (entry.is_head && (entry.disposition === "blocked" || headBlocked)) {
    return typeof head?.explanation === "string" && head.explanation ? T.overview_blocked(head.explanation) : words.queueHeld;
  }
  if (entry.disposition === "blocked") return words.queueHeld;
  if (entry.is_head && head?.eligible === true) return words.queueNext;
  return words.queueWaiting;
}

function overviewFinishedResultNode(entry) {
  const words = LABELS.values;
  const extra = { skipped: words.resultSkipped, incomplete: words.resultIncomplete, error: words.resultError, needs_attention: words.resultNeedsLook };
  let key = null;
  let wording = null;
  if (entry.disposition === "discarded") {
    key = "discarded";
    wording = words.resultDiscarded;
  } else if (typeof entry.run_outcome === "string") {
    key = entry.run_outcome;
    wording = plainRunResult({ outcome: entry.run_outcome, settlement: "settled" });
  }
  /* A cleared input keeps saying so unless its recorded outcome is one of the plain results. */
  if (!wording && entry.disposition === "cleared") {
    key = "cleared";
    wording = words.resultCleared;
  }
  if (!wording && Object.hasOwn(extra, key)) wording = extra[key];
  if (!wording) return unconfirmedNode();
  const meta = resolveStatusMeta(key);
  return el("span", `${meta.symbol} ${wording}`, { class: `chip ${toneClasses(meta.tone)}` });
}

function overviewTimelineModel(queueState, data) {
  const queue = queueState?.data;
  if (!queue || queue.evidence === "unavailable" || !Array.isArray(queue.entries)) return null;
  const { open, done } = splitQueueEntries(queue.entries);
  return {
    head: queue.head_status && typeof queue.head_status === "object" ? queue.head_status : null,
    open,
    done: done.slice(0, OVERVIEW_TIMELINE_LIMIT),
    checkedAt: data?.checked_at,
    lastFinishedAt: done[0]?.finished_at,
  };
}

function patchOverviewTimeline(ov, model) {
  const sig = JSON.stringify(model);
  if (sig === ov.timelineSig) return;
  ov.timelineSig = sig;
  if (!model) {
    ov.upNextList.replaceChildren(el("li", T.overview_queue_unavailable, { class: "collection-item" }));
    ov.finishedList.replaceChildren();
    ov.depthSlot.replaceChildren();
    return;
  }
  /* A chip keeps its own display, so an empty one is removed rather than hidden. */
  /* Depth counts the inputs still waiting, not the one already running. */
  const waiting = countWaitingInputs(model.open);
  ov.depthSlot.replaceChildren(...(waiting ? [el("span", T.overview_queue_depth(waiting), { class: `chip ${toneClasses("info")}` })] : []));
  const upNext = model.open.slice(0, OVERVIEW_TIMELINE_LIMIT + 2).map((entry) => {
    const item = el("li", undefined, { class: "collection-item" });
    item.append(el("code", entry.reference || entry.input_id), document.createTextNode(" · "), document.createTextNode(overviewQueueState(entry, model.head)));
    return item;
  });
  ov.upNextList.replaceChildren(...(upNext.length ? upNext : [el("li", T.overview_nothing_queued, { class: "collection-item" })]));
  const finished = model.done.map((entry) => {
    const item = el("li", undefined, { class: "collection-item" });
    item.append(el("code", entry.reference || entry.input_id), document.createTextNode(" "), overviewFinishedResultNode(entry));
    const age = formatAge(entry.finished_at, model.checkedAt);
    if (age) item.append(document.createTextNode(" · "), el("span", age, { class: "grey-text text-darken-3" }));
    return item;
  });
  ov.finishedList.replaceChildren(...(finished.length ? finished : [el("li", T.overview_nothing_finished, { class: "collection-item" })]));
}

/* ---------- Attention list (Overview) ---------- */

const ATTENTION_TIERS = Object.freeze(Object.assign(Object.create(null), {
  person: { symbol: "⚑", tone: "warn", word: () => T.attention_tier_person },
  failure: { symbol: "✕", tone: "error", word: () => T.attention_tier_failure },
  notice: { symbol: "◦", tone: "muted", word: () => T.attention_tier_notice },
}));
const ATTENTION_COPIED_MS = 3000;

function attentionHeadline(item) {
  if (item.source === "blocked") return item.reference ? T.attention_blocked(item.reference) : T.attention_blocked_plain;
  if (item.source === "request") {
    if (item.requestState === "awaiting_consumption") return T.attention_request_recorded;
    return item.requestState === "uncertain" ? T.attention_request_uncertain : T.attention_request;
  }
  if (item.source === "proposal") return T.attention_proposal;
  if (item.source === "pending_restart") return T.attention_pending_restart(item.restartSeq, item.maxRestarts, item.remainingRestarts);
  if (item.source === "restart_skipped") return T.attention_restart_skipped;
  if (item.source === "restart_exhausted") return T.attention_restart_exhausted(item.usedRestarts, item.maxRestarts);
  if (item.source === "previous_report_unavailable") return T.attention_previous_report_unavailable;
  if (item.source === "failed_run") return T.attention_failed_run;
  if (item.source === "result") return (item.outcome === "partial" ? T.attention_result_partial : T.attention_result_failed)(item.reference || item.inputId || T.unknown_3);
  return T.attention_notice;
}

function attentionReason(item) {
  if (item.source === "blocked") {
    const base = item.reason || T.overview_blocked_plain;
    if (item.blockingKind === "stopped") return T.attention_reason_join(base, T.attention_stopped_reason);
    if (item.blockingKind === "unmanaged") return T.attention_reason_join(base, T.attention_unmanaged_reason);
    return base;
  }
  if (item.source === "request") {
    if (item.requestState === "awaiting_consumption") return T.attention_request_recorded_reason;
    return item.requestState === "uncertain" ? T.attention_request_uncertain_reason : T.attention_request_reason;
  }
  if (item.source === "proposal") return T.attention_proposal_reason;
  if (item.source === "pending_restart") return item.stopped ? T.attention_pending_restart_stopped_reason : T.attention_pending_restart_reason;
  if (item.source === "restart_skipped") return T.attention_restart_skipped_reason(item.reason, item.skipAction);
  if (item.source === "restart_exhausted") return T.attention_restart_exhausted_reason;
  if (item.source === "previous_report_unavailable") return T.attention_previous_report_unavailable_reason(item.reason);
  if (item.source === "failed_run") return item.reason || T.attention_failed_run_reason;
  if (item.source === "result") return item.reason || T.attention_result_reason;
  return T.attention_notice_reason;
}

function attentionWho(item) {
  if (item.source === "blocked" && item.blockingKind === "unmanaged") return T.attention_who(T.attention_who_unmanaged);
  return T.attention_who(item.tier === "person" ? T.attention_who_person : (item.tier === "failure" ? T.attention_who_failure : T.attention_who_notice));
}

/* Selecting the command makes the text easy to copy by hand when the clipboard is not available. */
function selectNodeText(node) {
  try {
    const selection = window.getSelection && window.getSelection();
    if (!selection || !document.createRange) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch (_err) {
    /* The text stays selectable by hand. */
  }
}

const attentionCopyTimers = new WeakMap();

function copyAttentionCommand(command, codeEl, statusEl) {
  const finish = (message) => {
    const prevTimer = attentionCopyTimers.get(statusEl);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      attentionCopyTimers.delete(statusEl);
    }
    statusEl.textContent = message;
    const timer = setTimeout(() => {
      if (attentionCopyTimers.get(statusEl) === timer) attentionCopyTimers.delete(statusEl);
      if (statusEl.textContent === message) statusEl.textContent = "";
    }, ATTENTION_COPIED_MS);
    attentionCopyTimers.set(statusEl, timer);
  };
  const clipboard = typeof navigator !== "undefined" && navigator && navigator.clipboard;
  if (!clipboard || typeof clipboard.writeText !== "function") {
    selectNodeText(codeEl);
    finish(T.attention_copy_failed);
    return;
  }
  let result;
  try {
    result = clipboard.writeText(command);
  } catch (_err) {
    selectNodeText(codeEl);
    finish(T.attention_copy_failed);
    return;
  }
  Promise.resolve(result).then(
    () => finish(T.attention_copied),
    () => { selectNodeText(codeEl); finish(T.attention_copy_failed); },
  );
}

function createAttentionCard(item, factoryId, open) {
  const tier = ATTENTION_TIERS[item.tier] || ATTENTION_TIERS.notice;
  const waiting = item.source === "request" && item.requestState === "awaiting_answer";
  const card = el("li", undefined, { class: "collection-item" });
  const word = waiting ? LABELS.step.waitingForYou : tier.word();
  const headline = attentionHeadline(item);
  card.append(
    el("span", `${tier.symbol} ${word}`, { class: `chip ${toneClasses(tier.tone)}` }),
    el("h4", headline),
    el("p", attentionReason(item)),
    el("p", attentionWho(item)),
  );
  const viewLabel = getViewLabel(item.view, item.view);
  /* Finished inputs are not in the Open list, so a card that knows its input opens that receipt row directly. */
  const href = pageUrl({ factory: factoryId, view: item.view, reference: item.linkReference || "" });
  if (href) {
    const linkRow = el("p");
    linkRow.append(buildLink(T.attention_open_in(viewLabel), href));
    card.append(linkRow);
  }
  const { command, noSingleCommand } = attentionCommand(item, factoryId);
  if (noSingleCommand) card.append(el("p", T.attention_no_single_command, { class: "grey-text text-darken-3" }));
  if (command) {
    const codeEl = el("code", command, { class: "mono" });
    const status = el("span", "", { "aria-live": "polite" });
    const button = el("button", T.attention_copy, { type: "button", class: "btn-flat teal-text text-darken-3", "aria-label": T.attention_copy_named(command) });
    button.addEventListener("click", () => copyAttentionCommand(command, codeEl, status));
    const row = el("p");
    row.append(codeEl, document.createTextNode(" "), button, document.createTextNode(" "), status);
    card.append(el("p", T.attention_command_label, { class: "grey-text text-darken-3" }), row);
  }
  const facts = el("dl", undefined, { class: "row" });
  for (const [label, value] of [[T.attention_fact_input, item.inputId], [T.attention_fact_attempt, item.attemptId], [T.attention_fact_request, item.requestId], [T.attention_fact_proposal, item.proposalId]]) {
    if (value) facts.append(factItem(label, el("code", value, { class: "mono" })));
  }
  const details = detailsDisclosure(T.attention_heading, [facts, el("p", hintText("attention"), { class: "grey-text text-darken-3" })], open, headline, "h5");
  card.append(details);
  return { node: card, details };
}

/* Patches the list in place: a card whose content did not change is the same element across polls, so focus and open Details survive. */
function patchAttention(ov, model, factoryId) {
  const mode = model.deleted ? "deleted" : (model.items.length ? "list" : (model.readable ? "empty" : "unreadable"));
  const sig = JSON.stringify([factoryId, mode, model.readable, model.total > ATTENTION_ITEM_CAP, model.items]);
  if (sig === ov.attentionSig) return;
  ov.attentionSig = sig;
  /* A chip keeps its own display, so an empty one is removed rather than hidden. */
  const countText = model.items.length ? (model.total > ATTENTION_ITEM_CAP ? T.attention_count_capped(ATTENTION_ITEM_CAP) : T.attention_count(model.items.length)) : "";
  ov.attentionCountSlot.replaceChildren(...(countText ? [el("span", countText, { class: `chip ${toneClasses("warn")}` })] : []));
  const kept = new Map();
  for (const item of model.items) {
    const itemSig = JSON.stringify(item);
    const prior = ov.attentionCards.get(item.key);
    if (prior && prior.sig === itemSig) {
      kept.set(item.key, prior);
      continue;
    }
    /* Changed content rebuilds that card only, carrying over whether the operator opened its Details. */
    const open = item.source === "uncertain" || Boolean(prior && prior.details && (prior.details.open || prior.details.hasAttribute("open")));
    kept.set(item.key, { sig: itemSig, ...createAttentionCard(item, factoryId, open) });
  }
  ov.attentionCards = kept;
  if (mode !== "list") {
    const message = mode === "deleted" ? T.attention_deleted : (mode === "empty" ? T.attention_empty : T.attention_unreadable);
    ov.attentionBody.replaceChildren(el("p", message));
    return;
  }
  const nodes = model.items.map((item) => kept.get(item.key).node);
  const same = ov.attentionList.parentNode === ov.attentionBody
    && ov.attentionList.children.length === nodes.length
    && nodes.every((node, i) => ov.attentionList.children[i] === node);
  if (!same) reconcileSlotChildren(ov.attentionList, nodes);
  if (!model.readable) {
    if (ov.attentionList.parentNode !== ov.attentionBody || ov.attentionBody.children.length !== 2 || ov.attentionBody.children[1].textContent !== T.attention_unreadable) {
      ov.attentionBody.replaceChildren(ov.attentionList, el("p", T.attention_unreadable));
    }
    return;
  }
  if (ov.attentionList.parentNode !== ov.attentionBody || ov.attentionBody.children.length !== 1) {
    ov.attentionBody.replaceChildren(ov.attentionList);
  }
}

function createOverviewDom() {
  const staleSlot = el("div");
  const announcer = el("div", undefined, { class: "sr-only", "aria-live": "polite" });
  const bannerSlot = el("div");
  const statusCard = el("section", undefined, { class: "card" });
  const statusBody = el("div", undefined, { class: "card-content" });
  const pillRow = el("div");
  const pill = el("span", "", { class: "chip" });
  const nameEl = el("span", "", { class: "grey-text text-darken-3" });
  pillRow.append(pill, document.createTextNode(" "), nameEl);
  const heading = el("h3", "", { class: "card-title" });
  const subline = el("p", "", { class: "grey-text text-darken-3" });
  const stepsSlot = el("div");
  const factsEl = el("dl", undefined, { class: "row" });
  const headSlot = el("div");
  statusBody.append(pillRow, heading, subline, stepsSlot);
  statusCard.append(statusBody);

  const timelineCard = el("section", undefined, { class: "card" });
  const timelineBody = el("div", undefined, { class: "card-content" });
  const upNextHeading = el("h3", T.overview_up_next, { class: "card-title" });
  const depthSlot = el("div");
  const upNextList = el("ul", undefined, { class: "collection" });
  upNextList.setAttribute("aria-label", T.overview_up_next);
  const finishedHeading = el("h3", T.overview_just_finished, { class: "card-title" });
  const finishedList = el("ul", undefined, { class: "collection" });
  finishedList.setAttribute("aria-label", T.overview_just_finished);
  timelineBody.append(upNextHeading, depthSlot, upNextList, finishedHeading, finishedList);
  timelineCard.append(timelineBody);

  const timelineCol = el("div", undefined, { class: "col s12 l7" });
  timelineCol.append(timelineCard);
  const attentionSlot = el("div", undefined, { class: "col s12 l5" });
  const attentionCard = el("section", undefined, { class: "card" });
  const attentionContent = el("div", undefined, { class: "card-content" });
  const attentionHeading = el("h3", T.attention_heading, { class: "card-title" });
  const attentionCountSlot = el("div");
  const attentionBody = el("div");
  const attentionList = el("ul", undefined, { class: "collection" });
  attentionList.setAttribute("aria-label", T.attention_heading);
  attentionContent.append(attentionHeading, attentionCountSlot, attentionBody);
  attentionCard.append(attentionContent);
  attentionSlot.append(attentionCard);
  const row = el("div", undefined, { class: "row" });
  row.append(timelineCol, attentionSlot);

  return {
    root: [staleSlot, announcer, bannerSlot, statusCard, row],
    staleSlot, staleSig: null, hadStale: false,
    announcer, lastAnnouncedState: null,
    bannerSlot, bannerSig: "",
    pill, nameEl, heading, subline,
    stepsSlot, steps: null, stepsNote: null,
    factsEl, factNodesMap: new Map(), factOrderRef: { order: [] },
    headSlot, headSig: null,
    detailsEl: null, detailsNeeded: false,
    timelineCol, timelineCard, timelineShown: true, depthSlot, upNextList, finishedList, timelineSig: null,
    attentionSlot, attentionCountSlot, attentionBody, attentionList, attentionCards: new Map(), attentionSig: null,
  };
}

function mountOrPatchOverview(data, transition, stale) {
  dom.content.setAttribute("aria-live", "off");
  const stateVal = liveDisplayState(data);
  const runKey = getLiveRunKey(data);
  let ov = state.overviewDom;
  const fresh = !ov || ov.factoryId !== state.selectedFactoryId;
  if (fresh) {
    abortOutputRequest();
    ov = createOverviewDom();
    ov.factoryId = state.selectedFactoryId;
    state.overviewDom = ov;
  }
  /* The "seen finished" and earliest-start memory belongs to one run of one factory: it survives an Uncertain blip (no run key)
     and a tab switch, and resets only when a different verified run appears. */
  const mem = state.overviewProgress;
  if (!mem || mem.factoryId !== state.selectedFactoryId || (runKey !== null && mem.runKey !== null && mem.runKey !== runKey)) {
    state.overviewProgress = { factoryId: state.selectedFactoryId, runKey, ids: new Set(), startMs: null, elapsedMs: null };
  } else if (mem.runKey === null && runKey !== null) {
    mem.runKey = runKey;
  }
  const progress = stateVal === "deleted" || stateVal === "uncertain" ? null : summarizeRunProgress(data, state.overviewProgress.ids, state.overviewProgress.startMs, state.overviewProgress.elapsedMs);
  if (progress) {
    state.overviewProgress.ids = progress.finishedIds;
    state.overviewProgress.startMs = progress.startMs;
    state.overviewProgress.elapsedMs = progress.elapsedMs;
  }

  ov.staleSig = syncStaleSlot(ov.staleSlot, stale, ov.staleSig);

  /* Uncertain and Deleted keep the banners the other views show; every other state reads from the status card alone. */
  const bannerSig = stateVal === "uncertain" ? JSON.stringify([stateVal, data?.reason]) : (stateVal === "deleted" ? JSON.stringify(["deleted", data?.deletion]) : "");
  if (bannerSig !== ov.bannerSig) {
    ov.bannerSig = bannerSig;
    if (stateVal === "uncertain") ov.bannerSlot.replaceChildren(banner(stateVal, undefined, liveBannerTitle(stateVal, false), data?.reason));
    else if (stateVal === "deleted") ov.bannerSlot.replaceChildren(renderDeletedBanner(data));
    else ov.bannerSlot.replaceChildren();
  }

  const meta = resolveStatusMeta(stateVal);
  setAttrIfChanged(ov.pill, "class", `chip ${toneClasses(meta.tone)}`);
  setTextIfChanged(ov.pill, `${meta.symbol} ${meta.label}`);
  const rec = selectedFactoryRecord();
  setTextIfChanged(ov.nameEl, rec?.name || state.selectedFactoryId);
  setTextIfChanged(ov.heading, overviewStatusText(data, stateVal, progress));

  const queueState = state.overviewQueue && state.overviewQueue.factoryId === state.selectedFactoryId ? state.overviewQueue : null;
  const model = stateVal === "deleted" ? null : overviewTimelineModel(queueState, data);
  const boundVersion = liveBoundVersion(data);
  const driftText = stateVal !== "deleted" && stateVal !== "uncertain" && boundVersion && data?.current_version && boundVersion !== data.current_version
    ? LABELS.values.runningVersionDiffers(boundVersion, data.current_version)
    : "";
  const sublineText = stateVal === "idle" && model?.lastFinishedAt && formatAge(model.lastFinishedAt, data?.checked_at)
    ? T.overview_last_result(formatAge(model.lastFinishedAt, data?.checked_at))
    : (stateVal === "deleted" ? T.overview_retired_note : driftText);
  setTextIfChanged(ov.subline, sublineText);
  ov.subline.hidden = !sublineText;

  patchOverviewSteps(ov, progress, stateVal, data?.restart_report);

  syncFactsGrid(ov.factsEl, ov.factNodesMap, ov.factOrderRef, data);
  ov.headSig = syncHeadSlot(ov.headSlot, stateVal === "deleted" ? null : data?.head_status, ov.headSig);
  const detailsNeeded = liveDetailsNeedOpen(data);
  if (!ov.detailsEl) {
    ov.detailsEl = detailsDisclosure(T.run_evidence, [ov.factsEl, ov.headSlot], detailsNeeded);
    ov.heading.parentNode.append(ov.detailsEl);
  } else if (detailsNeeded && !ov.detailsNeeded) {
    setDetailsOpen(ov.detailsEl, true);
  }
  ov.detailsNeeded = detailsNeeded;

  /* A retired factory has no queue head and nothing to run, so its timeline leaves the page altogether. */
  const showTimeline = stateVal !== "deleted";
  if (showTimeline !== ov.timelineShown) {
    ov.timelineShown = showTimeline;
    ov.timelineCol.replaceChildren(...(showTimeline ? [ov.timelineCard] : []));
  }
  if (showTimeline) patchOverviewTimeline(ov, model);
  patchAttention(ov, summarizeAttentionItems(data, stateVal === "deleted" ? null : (queueState ? queueState.data : null)), state.selectedFactoryId);

  if (fresh) {
    dom.content.replaceChildren(...ov.root);
    ov.lastAnnouncedState = stateVal;
    ov.hadStale = Boolean(stale);
    if (transition?.mode === "next-run") {
      const msg = T.switched_to_run(data.run?.run_id || T.unknown_3, stateVal);
      Promise.resolve().then(() => {
        if (state.overviewDom === ov) setTextIfChanged(ov.announcer, msg);
      });
    }
    return;
  }
  const hasStaleNow = Boolean(stale);
  if (hasStaleNow && !ov.hadStale) {
    setTextIfChanged(ov.announcer, T.live_graph_is_stale_last_check(stale.reason, stale.lastCheckedAt || T.unknown_3));
  } else if (!hasStaleNow && ov.hadStale) {
    setTextIfChanged(ov.announcer, T.live_connection_recovered_state(stateVal));
  } else if (stateVal !== ov.lastAnnouncedState) {
    setTextIfChanged(ov.announcer, T.factory_live_state_changed_to(stateVal));
  } else if (transition?.mode === "next-run") {
    setTextIfChanged(ov.announcer, T.switched_to_run(data.run?.run_id || T.unknown_3, stateVal));
  }
  ov.hadStale = hasStaleNow;
  ov.lastAnnouncedState = stateVal;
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
        wrap.append(el("p", node.decision.explanation || T.approve_reject(node.decision.field || T.unknown_4, node.decision.approve ?? T.unknown_mark, node.decision.reject ?? T.unknown_mark)));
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
        ? `${pol.dependency.policy || T.unknown_not_provided} — ${pol.dependency.explanation || ""}`
        : absenceNode({ absence: "evidence unavailable", explanation: T.dependency_policy_was_not_provided }))),
    factItem(T.intervention_policy, isAbsenceObject(pol.intervention)
      ? absenceNode(pol.intervention)
      : (pol.intervention && typeof pol.intervention === "object"
        ? T.choices_2(pol.intervention.explanation || "", (Array.isArray(pol.intervention.choices) ? pol.intervention.choices : []).map((c) => `${c.choice_id} (${c.label})`).join(", "))
        : absenceNode({ absence: "evidence unavailable", explanation: T.intervention_policy_was_not_provided }))),
    factItem(T.task_timeout, isAbsenceObject(node.limits?.task_timeout_ms)
      ? absenceNode(node.limits.task_timeout_ms)
      : (node.limits?.task_timeout_ms && typeof node.limits.task_timeout_ms === "object"
        ? T.ms_3(node.limits.task_timeout_ms.value ?? T.unknown_4, node.limits.task_timeout_ms.inherited ? T.inherited : T.node_3)
        : absenceNode({ absence: "evidence unavailable", explanation: T.task_timeout_was_not_provided }))),
    factItem(T.dependency_wait_timeout, isAbsenceObject(node.limits?.dependency_wait_timeout_ms)
      ? absenceNode(node.limits.dependency_wait_timeout_ms)
      : (node.limits?.dependency_wait_timeout_ms && typeof node.limits.dependency_wait_timeout_ms === "object"
        ? T.ms_3(node.limits.dependency_wait_timeout_ms.value ?? T.unknown_4, node.limits.dependency_wait_timeout_ms.inherited ? T.inherited : T.node_3)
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
    container.append(banner("unavailable", T.evidence_unavailable_5, T.factory_inspection_unavailable, data.explanation));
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
      factItem(labelOf("queueRoom"), isAbsenceObject(cap.queue) ? absenceNode(cap.queue) : T.of(cap.queue_used ?? T.unknown_4, cap.queue_limit ?? T.unknown_4), "queueRoom"),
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
        { asRowHeader: true, content: el("code", item?.scope ?? T.unknown_3) },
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
      navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "definition", version: select.value }), true);
    });
    verBody.append(form);

    inspectDetailNodes.push(buildTable(T.retained_definition_versions, [T.version, T.flags, T.restore_provenance, T.digest, T.created_at, T.evidence_2], data.versions.map((v) => {
      const flags = [];
      if (v.current) flags.push(T.current_2);
      if (v.inspected) flags.push(T.inspected);
      const restored = resolveRestoredFromDisplay(v.restored_from);
      return [
        { asRowHeader: true, content: buildLink(v.version, pageUrl({ factory: state.selectedFactoryId, view: "definition", version: v.version })) },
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
  defBody.append(el("h3", T.inspected_definition(data.inspected_version || T.unknown_3), { class: "card-title" }));
  const def = data.definition;
  if (!def || def.evidence === "unavailable" || isAbsenceObject(def)) {
    defBody.append(banner("unavailable", T.definition_unavailable, T.definition_is_unavailable(data.inspected_version || T.unknown_3), def?.explanation || T.the_selected_retained_definition_could));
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
        factItem(T.max_restarts, def.limits.max_restarts ? String(def.limits.max_restarts) : T.restarts_off),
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
    inspectDetailNodes.push(el("h4", T.operation_evidence_summary), buildTable(T.operation_and_evidence_summary_links, [T.evidence_area, T.summary, T.detail_view], rows));
  }

  inspectDetailsSlot.append(detailsDisclosure(T.inspection_evidence, inspectDetailNodes, inspectDetailsNeedOpen(data, curVer, cap), undefined, "h3"));

  if (focusAnchor) {
    const targetEl = document.getElementById(focusAnchor);
    if (targetEl) {
      targetEl.scrollIntoView({ block: "nearest" });
      targetEl.focus();
    }
  }
}

function renderWorkView(container, data) {
  appendDeletedBannerIfPresent(container, data, selectedFactoryRecord());
  const activeFilter = data?.filter === "all" ? "all" : state.queueFilter;
  const filterBar = el("div", undefined, { class: "section", role: "group", "aria-label": T.queue_filter_2 });
  const btnOpen = el("button", T.open_unfinished_uncertain, { type: "button", class: activeFilter === "open" ? "btn teal darken-3 white-text" : "btn-flat teal-text text-darken-3", "aria-pressed": activeFilter === "open" ? "true" : "false" });
  const btnAll = el("button", T.all_include_finished, { type: "button", class: activeFilter === "all" ? "btn teal darken-3 white-text" : "btn-flat teal-text text-darken-3", "aria-pressed": activeFilter === "all" ? "true" : "false" });
  btnOpen.addEventListener("click", () => navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "work", filter: "open" }), true));
  btnAll.addEventListener("click", () => navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "work", filter: "all" }), true));
  filterBar.append(btnOpen, document.createTextNode(" "), btnAll);
  container.append(filterBar);

  const ev = resolveSnapshotEvidence(data);
  container.append(banner(ev, undefined, T.queue_filter(activeFilter), data?.explanation));

  const headBlock = renderHeadStatusBlock(data?.head_status);
  if (headBlock) container.append(headBlock);

  const rows = Array.isArray(data?.entries) ? data.entries : [];
  const wanted = state.receiptReference;
  /* A receipt reference that is not in this list (for example a finished input under the open filter) opens on its own above the rows. */
  if (wanted && !rows.some((r) => r.reference === wanted)) container.append(requestedReceiptRow(wanted));

  if (!rows.length) {
    const emptyInfo = resolveEmptyCollectionBanner(data, ev, T.no_queue_entries);
    container.append(banner(emptyInfo.pillKey, undefined, T.queue_entries, emptyInfo.reason));
    const emptyFacts = el("dl", undefined, { class: "row" });
    emptyFacts.append(factItem(T.queue_total_admitted, data?.total_count ?? 0));
    container.append(detailsDisclosure(T.queue_evidence, [emptyFacts], isEvidenceTrouble(ev), undefined, "h3"));
    container.append(renderReceiptLookupForm());
    return;
  }

  const currentVersion = typeof selectedFactoryRecord()?.current_version === "string" ? selectedFactoryRecord().current_version : "";
  const lead = el("ul", undefined, { class: "collection" });
  lead.setAttribute("aria-label", T.queue_inputs_in_run_order);
  for (const r of rows) {
    const item = el("li", undefined, { class: "collection-item" });
    const summaryNodes = [
      el("strong", T.queue_position_mark(r.queue_position ?? T.unknown_mark)),
      el("code", r.reference || r.input_id),
      document.createTextNode(" "),
      r.bound_version
        ? document.createTextNode(`${currentVersion && r.bound_version !== currentVersion ? LABELS.values.needsVersionDiffers(r.bound_version, currentVersion) : LABELS.values.needsVersion(r.bound_version)} `)
        : unconfirmedNode(),
      document.createTextNode(" "),
      statusPill(r.disposition),
    ];
    if (r.is_head) summaryNodes.push(document.createTextNode(" "), statusPill("queued", T.queue_head));
    if (r.uncertain === true) summaryNodes.push(document.createTextNode(" "), statusPill("uncertain", T.uncertain));
    item.append(createReceiptRow(summaryNodes, r.reference, Boolean(wanted) && r.reference === wanted));
    lead.append(item);
  }
  container.append(el("p", T.queue_inputs_intro(hintText("queueEntry")), { class: "grey-text text-darken-3" }), lead);
  const queueBaseNeedsOpen = isEvidenceTrouble(ev)
    || rows.some((r) => r.uncertain === true || r.bound_version_evidence === "unavailable");
  const queueNeedsOpen = queueBaseNeedsOpen
    || rows.some((r) => Boolean(currentVersion && r.bound_version && r.bound_version !== currentVersion));
  const queueDetails = detailsDisclosure(T.queue_evidence, [queueEvidenceTable(rows, activeFilter, data)], queueNeedsOpen, undefined, "h3");
  const workState = {
    factoryId: state.selectedFactoryId,
    detailsEl: queueDetails,
    rows,
    baseNeedsOpen: queueBaseNeedsOpen,
    detailsNeeded: queueNeedsOpen,
    lastSetOpen: queueNeedsOpen,
    operatorToggled: false,
  };
  queueDetails.addEventListener("toggle", () => {
    const isOpen = Boolean(queueDetails.open || queueDetails.hasAttribute("open"));
    if (isOpen !== workState.lastSetOpen) workState.operatorToggled = true;
  });
  state.workDom = workState;
  container.append(queueDetails);
  container.append(renderReceiptLookupForm());
}

function requestedReceiptRow(reference) {
  const standalone = el("ul", undefined, { class: "collection" });
  standalone.setAttribute("aria-label", T.work_requested_receipt);
  const item = el("li", undefined, { class: "collection-item" });
  item.append(createReceiptRow([el("code", reference)], reference, true));
  standalone.append(item);
  return standalone;
}

/* One Work row: a native disclosure whose body is the input's receipt, read the first time the row opens. */
function createReceiptRow(summaryNodes, reference, open) {
  const disclosure = el("details", undefined, { class: "collapsible" });
  const summary = el("summary", undefined, { class: "collapsible-header" });
  summary.append(...summaryNodes);
  const body = el("div", undefined, { class: "collapsible-body" });
  const slot = el("div");
  body.append(slot);
  disclosure.append(summary, body);
  let requested = false;
  /* Read once per row; a failed read is tried again the next time the row is opened. */
  const loadOnce = () => {
    if (requested) return;
    if (!reference) {
      slot.replaceChildren(el("p", T.work_receipt_reference_missing, { class: "grey-text text-darken-3" }));
      return;
    }
    requested = true;
    void loadReceiptInto(slot, reference).then((ok) => { if (!ok) requested = false; });
  };
  disclosure.addEventListener("toggle", () => { if (disclosure.open || disclosure.hasAttribute("open")) loadOnce(); });
  if (open) {
    setDetailsOpen(disclosure, true);
    loadOnce();
  }
  return disclosure;
}

const receiptControllers = new Set();

/* Receipt reads belong to the page that started them: leaving it (or reloading it) cancels them. */
function abortReceiptRequests() {
  for (const controller of receiptControllers) controller.abort();
  receiptControllers.clear();
}

/* Returns true when the receipt was read and shown, false when the read failed (so the row may try again) or was cancelled. */
async function loadReceiptInto(slot, reference) {
  const factoryId = state.selectedFactoryId;
  const controller = new AbortController();
  receiptControllers.add(controller);
  slot.setAttribute("aria-busy", "true");
  slot.replaceChildren(el("p", T.work_receipt_loading));
  let data = null;
  let errorInfo = null;
  try {
    data = await fetchJsonStrict(`/api/factories/${encodeURIComponent(factoryId)}/receipts?${new URLSearchParams({ reference })}`, controller.signal);
    if (!matchesSelectedFactory(data, factoryId)) {
      errorInfo = {
        status: null,
        title: T.response_did_not_match_the_selected_fa,
        detail: T.expected_factory_but_received(factoryId, typeof data?.factory_id === "string" ? data.factory_id : T.missing_2),
      };
      data = null;
    }
  } catch (err) {
    if (err && err.name === "AbortError") return false;
    errorInfo = {
      status: err?.status || null,
      title: err?.message || T.snapshot_request_failed,
      detail: err?.detail || T.unable_to_fetch_snapshot_evidence_from,
    };
  } finally {
    receiptControllers.delete(controller);
  }
  slot.replaceChildren();
  renderReceiptBody(slot, data, errorInfo);
  slot.setAttribute("aria-busy", "false");
  return errorInfo === null;
}

function renderReceiptLookupForm() {
  const wrap = el("div", undefined, { class: "section" });
  wrap.append(el("h3", T.work_lookup_heading));
  const form = el("form", undefined, { class: "row" });
  const field = el("div", undefined, { class: "input-field col s12 m8" });
  const input = el("input", undefined, { id: "receipt-ref-input", name: "reference", type: "text", required: true, value: state.receiptReference || "" });
  const label = el("label", T.submission_reference, { for: "receipt-ref-input", class: "active grey-text text-darken-3" });
  field.append(input, label);
  const btnCol = el("div", undefined, { class: "input-field col s12 m4" });
  btnCol.append(el("button", T.look_up_receipt, { type: "submit", class: "btn teal darken-3 white-text" }));
  form.append(field, btnCol);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const ref = input.value.trim();
    if (!ref) return;
    navigateToUrl(pageUrl({ factory: state.selectedFactoryId, view: "work", filter: state.queueFilter, reference: ref }), true);
  });
  wrap.append(form);
  return wrap;
}

function queueEvidenceTable(rows, activeFilter, data) {
  return (buildTable(
    T.fifo_queue_entries_filter_total_admitt(activeFilter, data.total_count ?? rows.length),
    [T.position, T.submission_reference, T.bound_version_2, T.disposition, T.uncertainty, T.accepted_at, T.head, T.receipt],
    rows.map((r) => {
      const verNode = el("span");
      verNode.append(el("code", r.bound_version || T.unknown_mark));
      if (r.bound_version_evidence === "unavailable") {
        verNode.append(document.createTextNode(" "), statusPill("unavailable", T.version_damaged));
      }
      const dispNode = el("div");
      dispNode.append(statusPill(r.disposition), el("div", r.disposition_explanation, { class: "grey-text text-darken-3" }));
      if (r.has_pending_restart) {
        const pr = r.pending_restart;
        dispNode.append(el("div", T.pending_restart_badge(pr?.restart_seq, pr?.max_restarts, pr?.remaining_restarts), { class: "grey-text text-darken-4" }));
      } else if (r.restart_called_off) {
        dispNode.append(el("div", T.restart_called_off_badge, { class: "grey-text text-darken-4" }));
      }
      const verif = resolveBooleanVerification(r.uncertain);
      return [
        { asRowHeader: true, content: String(r.queue_position ?? T.unknown_mark) },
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

function renderReceiptBody(container, data, errorInfo) {
  const receiptNote = banner("info", T.read_only_receipt, T.receipt_evidence_is_not_a_run_report, T.receipts_document_input_admission_boun);
  if (errorInfo) {
    container.append(errorBanner(errorInfo.status, errorInfo.title, errorInfo.detail));
    return;
  }
  if (!data || data.type !== "receipt") {
    const unexpected = resolveUnexpectedReceiptBanner(data);
    container.append(banner(unexpected.pillKey, undefined, T.receipt_unavailable, unexpected.reason));
    return;
  }

  const currentOfRecord = isAbsenceObject(data.current_version) ? "" : data.current_version;
  const lead = el("dl", undefined, { class: "row" });
  lead.append(
    factItem(labelOf("receipt"), el("code", data.reference), "receipt"),
    factItem(labelOf("queueStatus"), statusPill(data.disposition), "queueStatus"),
    factItem(
      labelOf("boundVersion"),
      data.bound_version
        ? (currentOfRecord && data.bound_version !== currentOfRecord
          ? LABELS.values.needsVersionDiffers(data.bound_version, currentOfRecord)
          : LABELS.values.needsVersion(data.bound_version))
        : unconfirmedNode(),
      "boundVersion",
    ),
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
  if (data.pending_restart) {
    const pr = data.pending_restart;
    facts.append(factItem(T.receipt_remaining, T.pending_restart_badge(pr.restart_seq, pr.max_restarts, pr.remaining_restarts)));
  }
  const receiptDetailNodes = [receiptNote, facts];

  if (Array.isArray(data.runs) && data.runs.length > 0) {
    receiptDetailNodes.push(buildTable(
      T.receipt_runs,
      [T.receipt_run_number, T.task_id, T.attempt_id, T.status, T.outcome, T.receipt_restart_reason, T.receipt_failure],
      data.runs.map((run) => [
        String(run.run_number),
        el("code", run.task_id),
        el("code", run.attempt_id),
        statusPill(run.state),
        run.outcome ? statusPill(run.outcome) : "—",
        run.restart ? `${run.restart.restart_seq}/${run.restart.max_restarts} (${run.restart.trigger}): ${run.restart.reason}` : "—",
        (() => {
          const entries = (run.nodes || []).filter(node => node.failure);
          if (!entries.length) return run.error || run.evidence_error || "—";
          const list = el("ul");
          for (const node of entries) {
            const failure = node.failure;
            /* A last response that had to stand in as the headline keeps its label. */
            const headline = failure.summary === failure.last_response ? `${T.last_response}: ${failure.summary}` : failure.summary;
            const row = el("li", `${node.node_id}: ${headline}`);
            const printed = new Set([failure.summary]);
            for (const [label, value] of [[T.detail, failure.detail], [T.provider_error, failure.provider_error], [T.last_response, failure.last_response], [T.error_class, failure.error_class]]) {
              if (!value || printed.has(value)) continue;
              printed.add(value);
              row.append(el("div", `${label}: ${value}`, { class: "output-text" }));
            }
            list.append(row);
          }
          return list;
        })(),
      ]),
    ));
  }

  if (Array.isArray(data.restarts) && data.restarts.length > 0) {
    receiptDetailNodes.push(buildTable(
      T.receipt_restarts,
      [T.receipt_run_number, T.status, T.receipt_trigger, T.receipt_remaining, T.receipt_restart_reason],
      data.restarts.map((rst) => [
        `${rst.restart_seq}/${rst.max_restarts}`,
        statusPill(rst.state),
        rst.trigger,
        rst.remaining_restarts != null ? String(rst.remaining_restarts) : "—",
        rst.reason,
      ]),
    ));
  }

  const att = data.attempt;
  const attBody = el("div");
  attBody.append(el("h4", legacyLabelOf("receiptAttempt")));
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
  const receiptNeedsOpen = Boolean(att && !isAbsenceObject(att) && att.uncertain)
    || !att || att.absence === "evidence unavailable"
    || (isAbsenceObject(data.current_version) && data.current_version.absence === "evidence unavailable")
    || Boolean(data.bound_version && currentOfRecord && data.bound_version !== currentOfRecord);
  container.append(detailsDisclosure(T.receipt_evidence, receiptDetailNodes, receiptNeedsOpen, undefined, "h3"));
}

/* Needs you: Requests and Proposals as two sections of one read-only tab. `sections` holds each section's data or error. */
function renderNeedsYouView(container, sections) {
  const bannerSource = [sections.requests?.data, sections.proposals?.data].find((d) => d?.deleted);
  appendDeletedBannerIfPresent(container, bannerSource, selectedFactoryRecord());
  const parts = [
    [T.needs_you_requests, sections.requests, renderRequestsView],
    [T.needs_you_proposals, sections.proposals, renderProposalsView],
  ];
  for (const [heading, section, renderSection] of parts) {
    const box = el("section");
    box.append(el("h3", heading));
    if (section?.error) box.append(errorBanner(section.error.status, section.error.title, section.error.detail));
    else renderSection(box, section?.data);
    container.append(box);
  }
}

function renderRequestsView(container, data) {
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
    head.append(el("strong", r.request_id, { class: "mono" }), document.createTextNode(" "), statusPill(r.state), el("span", r.kind || T.unknown_3, { class: `chip ${toneClasses("muted")}` }));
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
          ? `${r.response_consumed ? T.yes : T.no} — ${r.consumption_explanation || r.consumption || ""}${r.consumed_at ? ` (${r.consumed_at})` : ""}`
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
    cardBody.append(detailsDisclosure(T.request_evidence_and_provenance, [facts, of], requestNeedsOpen, r.request_id));
    card.append(cardBody);
    container.append(card);
  }
}

function renderProposalsView(container, data) {
  const propEv = resolveSnapshotEvidence(data);
  const notActiveNote = banner("info", T.not_active_constraints, data?.note || T.proposals_are_not_the_active_constrain, T.reviewing_confirming_retiring_or_resol);
  container.append(el("h4", T.proposed_rules_not_active_yet));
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
  if (typeof ms !== "number" || !Number.isFinite(ms)) return T.evidence_unavailable_6;
  if (ms < 1000) return T.ms_2(Math.round(ms));
  if (ms < 60000) return T.duration_seconds((ms / 1000).toFixed(1));
  if (ms < 3600000) return T.duration_minutes((ms / 60000).toFixed(1));
  return T.duration_hours((ms / 3600000).toFixed(1));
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
      T.evidence_unavailable_6,
      "—",
      formatMetricsUnavailableReasons(metric?.unavailable_count, metric?.unavailable_by_reason),
    ];
  }
  const v = metric.value;
  return [
    { asRowHeader: true, content: label },
    T.mean(formatMetricsDurationMs(v.mean_ms)),
    T.min_max_total_n(formatMetricsDurationMs(v.min_ms), formatMetricsDurationMs(v.max_ms), formatMetricsDurationMs(v.total_ms), metric.sample_size, T.metric_unit(metric.sample_unit, metric.sample_size)),
    formatMetricsUnavailableReasons(metric.unavailable_count, metric.unavailable_by_reason),
  ];
}

function metricsRateRow(metric, extraDetail) {
  const label = metric?.label || metric?.id || T.rate;
  const coverage = metric?.outcome_coverage?.label || "—";
  if (!metric || !metric.available || typeof metric.value !== "number") {
    return [
      { asRowHeader: true, content: label },
      T.evidence_unavailable_6,
      extraDetail || "—",
      formatMetricsUnavailableReasons(metric?.unavailable_count, metric?.unavailable_by_reason),
      coverage,
    ];
  }
  const pct = `${(metric.value * 100).toFixed(1)}%`;
  const unit = T.metric_unit(metric.sample_unit, metric.denominator);
  const denom = `${metric.numerator}/${metric.denominator}${unit ? ` ${unit}` : ""}${extraDetail ? `, ${extraDetail}` : ""}`;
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
      T.evidence_unavailable_6,
      "—",
      formatMetricsUnavailableReasons(metric?.unavailable_count, metric?.unavailable_by_reason),
      coverage,
    ];
  }
  return [
    { asRowHeader: true, content: label },
    T.mean(metric.value.toFixed(2)),
    T.total_n(metric.total_rollbacks, metric.run_count, T.metric_unit(metric.sample_unit, metric.run_count)),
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

/* A metric with no usable sample yet is not damage: only counted unavailable evidence reads as "can't confirm". */
function metricMissingNode(metric) {
  return (metric?.unavailable_count ?? 0) > 0 || metric === undefined || metric === null
    ? unconfirmedNode()
    : document.createTextNode(LABELS.values.noDataYet);
}

/* ---------- Stats: tiles, charts and chart data ---------- */

/* Series colours are SVG presentation attributes (no style attribute, no new CSS): the dataviz categorical slot 1 and a neutral grey,
   validated for the white card surface; the labels and the Evidence data tables carry the identity of each mark as well. */
const STATS_COLOURS = Object.freeze({ one: "#257de0", neutral: "#757575", ring: "#ffffff", grid: "#e0e0e0", axis: "#757575" });
const STATS_TEXT_CLASS = "grey-text text-darken-3";
const STATS_VIEW_WIDTH = 320;
/* The page draws and lists only the latest points of the cycle-time series; the payload itself is unbounded. */
const STATS_CYCLE_POINT_LIMIT = 100;

function statsTile(label, valueNode, detailNode) {
  const col = el("div", undefined, { class: "col s12 m6 l3" });
  const card = el("section", undefined, { class: "card" });
  const content = el("div", undefined, { class: "card-content" });
  content.append(el("h3", label, { class: "card-title" }));
  const value = el("p");
  value.append(valueNode instanceof Node ? valueNode : document.createTextNode(String(valueNode)));
  content.append(value);
  if (detailNode) content.append(el("p", detailNode, { class: "grey-text text-darken-3" }));
  card.append(content);
  col.append(card);
  return col;
}

function statsHasCount(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function statsTiles(data, m, withheld) {
  const row = el("div", undefined, { class: "row" });
  const outcomes = data.outcomes || {};
  const noData = () => document.createTextNode(LABELS.values.noDataYet);

  // Inputs settled
  if (statsHasCount(outcomes.settled_count) && outcomes.settled_count > 0) {
    row.append(statsTile(T.stats_tile_inputs_settled, String(outcomes.settled_count), T.stats_cleared_of(outcomes.cleared_count ?? 0, outcomes.settled_count)));
  } else {
    row.append(statsTile(T.stats_tile_inputs_settled, noData()));
  }

  // First-pass approval
  const firstPass = m.first_pass_approval_rate;
  row.append(firstPass?.available && typeof firstPass.value === "number"
    ? statsTile(labelOf("metricFirstPass"), `${(firstPass.value * 100).toFixed(1)}%`, T.stats_of_runs(firstPass.numerator, firstPass.denominator))
    : statsTile(labelOf("metricFirstPass"), metricMissingNode(firstPass)));

  // Typical cycle time
  const cycle = m.cycle_time;
  if (withheld) row.append(statsTile(labelOf("metricCycle"), T.stats_withheld_value));
  else if (cycle?.available && cycle.value) row.append(statsTile(labelOf("metricCycle"), formatMetricsDurationMs(cycle.value.mean_ms), T.input_count(cycle.sample_size)));
  else row.append(statsTile(labelOf("metricCycle"), metricMissingNode(cycle)));

  // Outcomes recorded
  if (outcomes.available && statsHasCount(outcomes.settled_count) && outcomes.settled_count > 0) {
    row.append(statsTile(labelOf("metricOutcomes"), T.stats_with_outcome_of(outcomes.with_outcome_count ?? 0, outcomes.settled_count), outcomes.coverage_label || T.settled_with_outcome(outcomes.settled_count, outcomes.with_outcome_count ?? 0)));
  } else {
    row.append(statsTile(labelOf("metricOutcomes"), outcomes.available === false ? unconfirmedNode() : noData()));
  }
  return row;
}

function statsChartCard(title, body) {
  const col = el("div", undefined, { class: "col s12 m6 l4" });
  const card = el("section", undefined, { class: "card" });
  const content = el("div", undefined, { class: "card-content" });
  content.append(el("h3", title, { class: "card-title" }), ...body);
  card.append(content);
  col.append(card);
  return col;
}

function statsChartSvg(title, summary, height) {
  const svg = svgEl("svg", {
    viewBox: `0 0 ${STATS_VIEW_WIDTH} ${height}`,
    width: "100%",
    role: "img",
    focusable: "false",
    "aria-label": T.stats_chart_text_alternative(title, summary),
  });
  svg.append(svgEl("title", undefined, title), svgEl("desc", undefined, summary));
  return svg;
}

function statsText(x, y, text, anchor) {
  return svgEl("text", { x, y, "font-size": "12", "text-anchor": anchor || "start", fill: "currentColor" }, text);
}

function statsEmptyBody(withheld, unconfirmed) {
  if (withheld) return [el("p", T.speed_and_cost_figures_are_withheld_un)];
  if (unconfirmed) return [el("p", T.stats_chart_unconfirmed)];
  return [el("p", LABELS.values.noDataYet)];
}

function statsCycleSeries(data) {
  const series = Array.isArray(data.cycle_time_series) ? data.cycle_time_series : [];
  /* Oldest settlement first, ties by input id, so the latest-100 cut and the axis never depend on the payload's order. */
  const parsed = [];
  for (const point of series) {
    if (!point || typeof point.input_id !== "string" || typeof point.settled_at !== "string"
      || !statsHasCount(point.duration_ms) || point.duration_ms < 0) continue;
    const ms = Date.parse(point.settled_at);
    if (!Number.isFinite(ms)) continue;
    parsed.push({ point, ms });
  }
  parsed.sort((a, b) => a.ms - b.ms || (a.point.input_id < b.point.input_id ? -1 : a.point.input_id > b.point.input_id ? 1 : 0));
  return parsed.map((item) => item.point);
}

/* Compact on-chart numbers (12.3M); the exact figure stays in the text list and the Evidence table. */
function statsCompact(n) {
  if (n < 10000) return String(Math.round(n));
  const units = [T.stats_compact_k, T.stats_compact_m, T.stats_compact_b];
  let value = n;
  let unit = 0;
  do { value /= 1000; unit += 1; } while (unit < units.length && Number(value.toFixed(1)) >= 1000);
  return units[unit - 1](value.toFixed(1));
}

/* Same rule as metricMissingNode: counted or unknown unavailable evidence is unconfirmed; a clean absence is "No data yet". */
function statsMetricUnconfirmed(metric) {
  return (metric?.unavailable_count ?? 0) > 0 || metric === undefined || metric === null;
}

function statsLedgerUnconfirmed(ledger) {
  return !ledger || (ledger.usage_unavailable_count ?? 0) > 0 || (ledger.runs_without_evidence_count ?? 0) > 0;
}

function statsCycleDrawn(series) {
  return series.length > STATS_CYCLE_POINT_LIMIT ? series.slice(-STATS_CYCLE_POINT_LIMIT) : series;
}

function statsDay(iso) {
  return String(iso).slice(0, 10);
}

function statsCycleChart(data, withheld) {
  const title = T.stats_chart_cycle_title;
  const all = withheld ? [] : statsCycleSeries(data);
  if (!all.length) return statsChartCard(title, statsEmptyBody(withheld, statsMetricUnconfirmed(data.metrics?.cycle_time)));
  const series = statsCycleDrawn(all);
  const durations = series.map((p) => p.duration_ms);
  const latest = series[series.length - 1];
  const from = statsDay(series[0].settled_at);
  const to = statsDay(latest.settled_at);
  const summary = T.stats_cycle_summary(series.length, formatMetricsDurationMs(latest.duration_ms), formatMetricsDurationMs(durations.reduce((a, b) => Math.min(a, b))), formatMetricsDurationMs(durations.reduce((a, b) => Math.max(a, b))), from, to)
    + (all.length > series.length ? ` ${T.stats_cycle_truncated(series.length, all.length)}` : "");
  const height = 190;
  const left = 56;
  const right = STATS_VIEW_WIDTH - 14;
  const top = 18;
  const bottom = 150;
  const maxMs = durations.reduce((a, b) => Math.max(a, b), 1);
  const t0 = Date.parse(series[0].settled_at);
  const t1 = Date.parse(latest.settled_at);
  const xOf = (iso) => (t1 > t0 ? left + ((Date.parse(iso) - t0) / (t1 - t0)) * (right - left) : (left + right) / 2);
  const yOf = (ms) => bottom - (ms / maxMs) * (bottom - top);
  const svg = statsChartSvg(title, summary, height);
  const plot = svgEl("g", { class: STATS_TEXT_CLASS });
  for (const ms of [0, maxMs]) {
    plot.append(svgEl("line", { x1: left, y1: yOf(ms), x2: right, y2: yOf(ms), stroke: ms === 0 ? STATS_COLOURS.axis : STATS_COLOURS.grid, "stroke-width": "1" }));
    plot.append(statsText(left - 6, yOf(ms) + 4, formatMetricsDurationMs(ms), "end"));
  }
  if (series.length > 1) {
    plot.append(statsText(left, height - 8, from, "start"), statsText(right, height - 8, to, "end"));
  } else {
    plot.append(statsText(xOf(latest.settled_at), height - 8, from, "middle"));
  }
  svg.append(plot);
  if (series.length > 1) {
    svg.append(svgEl("path", { d: series.map((p, i) => `${i ? "L" : "M"}${xOf(p.settled_at).toFixed(1)} ${yOf(p.duration_ms).toFixed(1)}`).join(" "), fill: "none", stroke: STATS_COLOURS.one, "stroke-width": "2", "stroke-linejoin": "round", "stroke-linecap": "round" }));
  }
  for (const p of series) {
    svg.append(svgEl("circle", { cx: xOf(p.settled_at).toFixed(1), cy: yOf(p.duration_ms).toFixed(1), r: "5", fill: STATS_COLOURS.one, stroke: STATS_COLOURS.ring, "stroke-width": "2" }));
  }
  const labelled = svgEl("g", { class: STATS_TEXT_CLASS });
  labelled.append(statsText(xOf(latest.settled_at), Math.max(12, yOf(latest.duration_ms) - 10), formatMetricsDurationMs(latest.duration_ms), series.length > 1 ? "end" : "middle"));
  svg.append(labelled);
  return statsChartCard(title, [svg, el("p", summary, { class: "grey-text text-darken-3" })]);
}

function statsBarChart(title, summary, rows) {
  const rowHeight = 30;
  const labelWidth = 104;
  const barMax = STATS_VIEW_WIDTH - labelWidth - 68;
  const largest = Math.max(...rows.map((r) => r.value), 1);
  const svg = statsChartSvg(title, summary, rows.length * rowHeight + 8);
  const labels = svgEl("g", { class: STATS_TEXT_CLASS });
  rows.forEach((row, i) => {
    const y = 4 + i * rowHeight;
    const width = row.value > 0 ? Math.max(2, (row.value / largest) * barMax) : 0;
    labels.append(statsText(0, y + 18, row.name));
    if (width > 0) svg.append(svgEl("rect", { x: labelWidth, y: y + 4, width: width.toFixed(1), height: "18", rx: "2", fill: row.colour }));
    labels.append(statsText(labelWidth + width + 6, y + 18, statsCompact(row.value)));
  });
  svg.append(labels);
  const list = el("ul", undefined, { class: "grey-text text-darken-3" });
  for (const row of rows) list.append(el("li", T.stats_bar_value(row.name, row.value)));
  return [svg, el("p", summary, { class: "grey-text text-darken-3" }), list];
}

function statsOutcomeRows(outcomes) {
  const byKind = outcomes.by_kind && typeof outcomes.by_kind === "object" ? outcomes.by_kind : {};
  const count = (kind) => (statsHasCount(byKind[kind]) && byKind[kind] >= 0 ? byKind[kind] : 0);
  return [
    { name: T.stats_outcome_merged, value: count("merged"), colour: STATS_COLOURS.one },
    { name: T.stats_outcome_reverted, value: count("reverted"), colour: STATS_COLOURS.one },
    { name: T.stats_outcome_abandoned, value: count("abandoned"), colour: STATS_COLOURS.one },
    { name: T.stats_outcome_escaped_defect, value: count("escaped-defect"), colour: STATS_COLOURS.one },
    { name: T.stats_outcome_unrecorded, value: statsHasCount(outcomes.unrecorded_count) && outcomes.unrecorded_count >= 0 ? outcomes.unrecorded_count : 0, colour: STATS_COLOURS.neutral },
  ];
}

function statsTokenRows(ledger) {
  const t = ledger.totals;
  return [
    { name: T.stats_token_input, value: t.input, colour: STATS_COLOURS.one },
    { name: T.stats_token_cache, value: t.cache_read + t.cache_write, colour: STATS_COLOURS.one },
    { name: T.stats_token_output, value: t.output, colour: STATS_COLOURS.one },
  ];
}

function statsOutcomesAvailable(data) {
  const outcomes = data.outcomes || {};
  return outcomes.available === true && statsHasCount(outcomes.settled_count) && outcomes.settled_count > 0;
}

function statsTokensAvailable(data) {
  const ledger = data.token_ledger || {};
  const t = ledger.totals;
  return Boolean(ledger.available && t && [t.input, t.cache_read, t.cache_write, t.output].every((v) => statsHasCount(v) && v >= 0) && (ledger.recorded_attempts ?? 0) > 0);
}

function statsCharts(data, withheld) {
  const row = el("div", undefined, { class: "row" });
  row.append(statsCycleChart(data, withheld));
  const outcomes = data.outcomes || {};
  row.append(statsOutcomesAvailable(data)
    ? statsChartCard(T.stats_chart_outcomes_title, statsBarChart(T.stats_chart_outcomes_title, T.stats_outcomes_summary(outcomes.settled_count), statsOutcomeRows(outcomes)))
    : statsChartCard(T.stats_chart_outcomes_title, statsEmptyBody(false, outcomes.available === false)));
  const ledger = data.token_ledger || {};
  row.append(!withheld && statsTokensAvailable(data)
    ? statsChartCard(T.stats_chart_tokens_title, statsBarChart(T.stats_chart_tokens_title, T.stats_tokens_summary(ledger.recorded_attempts), statsTokenRows(ledger)))
    : statsChartCard(T.stats_chart_tokens_title, statsEmptyBody(withheld, statsLedgerUnconfirmed(data.token_ledger))));
  return row;
}

/* One data table per chart, for the Evidence section; a chart without data has no table. */
function statsChartDataTables(data, withheld) {
  const tables = [];
  const all = withheld ? [] : statsCycleSeries(data);
  const series = statsCycleDrawn(all);
  if (series.length) {
    if (all.length > series.length) tables.push(el("p", T.stats_cycle_truncated(series.length, all.length)));
    tables.push(buildTable(
      T.stats_data_cycle,
      [T.input, T.stats_col_settled_at, T.stats_col_cycle_time],
      series.map((p) => [{ asRowHeader: true, content: el("code", p.input_id) }, p.settled_at, formatMetricsDurationMs(p.duration_ms)]),
    ));
  }
  if (statsOutcomesAvailable(data)) {
    tables.push(buildTable(
      T.stats_data_outcomes,
      [T.outcome, T.stats_col_count],
      statsOutcomeRows(data.outcomes).map((r) => [{ asRowHeader: true, content: r.name }, String(r.value)]),
    ));
  }
  if (!withheld && statsTokensAvailable(data)) {
    tables.push(buildTable(
      T.stats_data_tokens,
      [T.field, T.stats_col_tokens],
      statsTokenRows(data.token_ledger).map((r) => [{ asRowHeader: true, content: r.name }, String(r.value)]),
    ));
  }
  return tables;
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

  container.append(statsTiles(data, m, withheld));
  if (withheld) {
    container.append(el("p", T.speed_and_cost_figures_are_withheld_un));
  }
  container.append(statsCharts(data, withheld));

  // Store-only metrics summary card
  const storeCard = el("section", undefined, { class: "card metrics-summary-card", "aria-label": T.factory_metrics_summary });
  const storeContent = el("div", undefined, { class: "card-content" });
  storeContent.append(el("h4", T.metrics_summary(data.factory_name || data.factory_id), { class: "card-title" }));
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
    const unavailText = formatTokenReasonsSummary(T.ledger_key_usage_unavailable, ledger.usage_unavailable_count, ledger.usage_unavailable_by_reason) || T.usage_unavailable_0;
    const runsUnavailText = formatTokenReasonsSummary(T.ledger_key_runs_without_evidence, ledger.runs_without_evidence_count, ledger.runs_without_evidence_by_reason);
    const ledgerDetails = el("div", undefined, { class: "metrics-token-ledger" });
    ledgerDetails.append(el("h5", T.token_and_cache_ledger));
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

  // Model ladder metrics (per-model finished, passed up, unavailable, and separate persona fallbacks)
  const ml = data.model_ladder || {};
  const mlSection = el("div", undefined, { class: "metrics-model-ladder" });
  mlSection.append(el("h5", T.model_ladder_metrics));
  const mlNodesUnavail = formatTokenReasonsSummary(T.model_ladder_key_unavailable_nodes, ml.unavailable_nodes_count, ml.unavailable_nodes_by_reason);
  const mlRunsUnavail = formatTokenReasonsSummary(T.model_ladder_key_runs_without_evidence, ml.runs_without_evidence_count, ml.runs_without_evidence_by_reason);
  if (!ml.available) {
    if (ml.status === "not_applicable") {
      mlSection.append(el("p", mlRunsUnavail ? T.model_ladder_none_used_with_unavail(mlRunsUnavail) : T.model_ladder_none_used));
    } else {
      const meta = [mlNodesUnavail, mlRunsUnavail].filter(Boolean).join(", ");
      mlSection.append(el("p", T.evidence_unavailable(meta)));
    }
  } else {
    const summaryParts = [
      T.model_ladder_summary_line(
        ml.total_nodes_finished ?? 0,
        ml.total_nodes_passed_up ?? 0,
        ml.total_times_unavailable ?? 0,
        ml.total_persona_fallbacks ?? 0,
      ),
      mlNodesUnavail,
      mlRunsUnavail,
    ].filter(Boolean);
    mlSection.append(el("p", summaryParts.join(", ")));
    const rows = Array.isArray(ml.by_model) ? ml.by_model : [];
    if (rows.length > 0) {
      mlSection.append(buildTable(
        T.model_ladder_metrics,
        [T.model_ladder_col_model, T.model_ladder_col_finished, T.model_ladder_col_passed_up, T.model_ladder_col_unavailable, T.model_ladder_col_fallbacks],
        rows.map((r) => [
          { asRowHeader: true, content: el("code", r?.model || "—") },
          String(r?.nodes_finished ?? 0),
          String(r?.nodes_passed_up ?? 0),
          String(r?.times_unavailable ?? 0),
          String(r?.persona_fallbacks ?? 0),
        ]),
      ));
    }
  }
  storeContent.append(mlSection);

  // Outcome coverage & records (separate from settlement)
  const outcomes = data.outcomes || {};
  const outcomeSection = el("div", undefined, { class: "metrics-outcomes" });
  outcomeSection.append(el("h5", T.outcome_records_separate_from_settleme));
  if (!outcomes.available) {
    const errText = outcomes.error ? ` (${outcomes.error})` : "";
    outcomeSection.append(el("p", T.evidence_unavailable_3(errText, outcomes.coverage_label || T.settled_outcome_evidence_unavailable(outcomes.settled_count ?? 0))));
  } else if ((outcomes.settled_count ?? 0) === 0 && (outcomes.with_outcome_count ?? 0) === 0) {
    outcomeSection.append(el("p", T.evidence_unavailable_4(outcomes.coverage_label || T.t_0_settled_0_with_outcome)));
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
          const seq = rec?.current?.seq ?? T.unknown_mark;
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
    || (!withheld && statsLedgerUnconfirmed(data.token_ledger))
    || (ml.unavailable_nodes_count ?? 0) > 0
    || (ml.status === "evidence_unavailable" && (ml.runs_without_evidence_count ?? 0) > 0)
    || metricList.some((metric) => metric.available === false && (metric.unavailable_count ?? 0) > 0);
  container.append(detailsDisclosure(T.metrics_evidence, [metricsNote, storeCard, ...statsChartDataTables(data, withheld)], metricsNeedOpen, undefined, "h3", T.metrics_evidence));
}

function render(view, data, errorInfo) {
  if (view !== "work" || errorInfo || !state.selectedFactoryId) {
    state.workDom = null;
  }
  if (!isLiveFamilyView(view) || errorInfo || !state.selectedFactoryId) {
    abortOutputRequest();
    state.liveDom = null;
    state.overviewDom = null;
    dom.content.setAttribute("aria-live", view === "factories" ? "off" : "polite");
    /* The Factories page patches itself in place; every other view starts clean. */
    if (view !== "factories" || errorInfo) dom.content.replaceChildren();
  }
  if (view === "factories") {
    renderFactoriesView(dom.content);
    return;
  }
  if (!state.selectedFactoryId) {
    dom.content.append(el("p", T.select_a_factory_from_the_factories_si));
    return;
  }
  if (errorInfo) {
    dom.content.append(errorBanner(errorInfo.status, errorInfo.title, errorInfo.detail));
    /* A failed queue read must not hide a deep-linked receipt or the lookup: both read the receipts route, not the queue. */
    if (view === "work") {
      if (state.receiptReference) dom.content.append(requestedReceiptRow(state.receiptReference));
      dom.content.append(renderReceiptLookupForm());
    }
    return;
  }
  if (view === "graph") renderLiveView(dom.content, data);
  else if (view === "overview") mountOrPatchOverview(data, null, null);
  else if (view === "definition") renderInspectView(dom.content, data);
  else if (view === "work") renderWorkView(dom.content, data);
  else if (view === "needs-you") renderNeedsYouView(dom.content, data);
  else if (view === "stats") renderMetricsView(dom.content, data);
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
      abortErr.name = "AbortError";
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

function applyFactoriesPayload(payload) {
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
}

/* One read of the factories list. The first read shows "loading"; a poll patches in place, and when it fails after a good read the
   last list stays on screen under the existing Stale banner. Reads never overlap: a poll is skipped while one is in flight. */
async function loadFactoriesList({ poll = false } = {}) {
  if (state.listInFlight) return;
  state.listInFlight = true;
  const hadGoodList = state.factoriesStatus === "loaded";
  if (!poll) {
    state.factoriesStatus = "loading";
    state.factoriesAbsence = null;
    state.factoriesError = null;
    state.factoriesStale = null;
    renderSidebarFactories();
  }
  try {
    const payload = await fetchJsonStrict("/api/factories");
    applyFactoriesPayload(payload);
    state.factoriesStatus = "loaded";
    state.factoriesError = null;
    state.factoriesStale = null;
    state.factoriesCheckedAt = new Date().toISOString();
  } catch (err) {
    if (poll && hadGoodList) {
      state.factoriesStatus = "loaded";
      state.factoriesStale = {
        lastCheckedAt: state.factoriesCheckedAt,
        reason: err?.message || T.refresh_failed,
        detail: err?.detail || "",
      };
    } else {
      state.factories = [];
      state.deletedFactories = [];
      state.damagedFactories = [];
      state.factoriesAbsence = null;
      state.factoriesStatus = "error";
      state.factoriesStale = null;
      state.factoriesError = {
        status: err?.status ?? null,
        timedOut: Boolean(err?.timedOut),
        message: err?.message || T.failed_to_load_factories_list,
        detail: err?.detail || "",
      };
    }
  } finally {
    state.listInFlight = false;
  }
  renderSidebarFactories();
  updateChrome();
  if (state.factoriesStatus === "loaded") {
    if (state.activeView === "overview" && state.overviewDom && state.overviewDom.factoryId === state.selectedFactoryId) {
      const rec = selectedFactoryRecord();
      setTextIfChanged(state.overviewDom.nameEl, rec?.name || state.selectedFactoryId);
    }
    if (state.activeView === "work" && state.workDom && state.workDom.factoryId === state.selectedFactoryId) {
      const ws = state.workDom;
      const currentVersion = typeof selectedFactoryRecord()?.current_version === "string" ? selectedFactoryRecord().current_version : "";
      const needed = ws.baseNeedsOpen || Boolean(currentVersion && ws.rows.some((r) => r.bound_version && r.bound_version !== currentVersion));
      if (needed && !ws.detailsNeeded && !ws.operatorToggled) {
        ws.lastSetOpen = true;
        setDetailsOpen(ws.detailsEl, true);
      }
      ws.detailsNeeded = needed;
    }
  }
  if (state.activeView === "factories") {
    dom.content.setAttribute("aria-busy", "false");
    render("factories", null, null);
  }
  scheduleListPoll();
}

function listPollSnapshot() {
  return { scope: "list", hidden: Boolean(document.hidden), inFlight: state.listInFlight, hasPendingTimer: state.listPollTimer !== null };
}

function clearListPollTimer() {
  if (state.listPollTimer !== null) {
    clearTimeout(state.listPollTimer);
    state.listPollTimer = null;
  }
}

/* The same planner the live poll uses, in its "list" scope: eligible whenever the page is visible, on every view. */
function applyListPollAction(action) {
  if (!action) return;
  if (action.cancelTimer || action.action === "cancel-timer") clearListPollTimer();
  if (action.action === "schedule-timer") {
    clearListPollTimer();
    state.listPollTimer = setTimeout(() => {
      state.listPollTimer = null;
      applyListPollAction(computeNextPollAction(listPollSnapshot(), { type: "timer-fired" }));
    }, action.delayMs);
  } else if (action.action === "fetch-now") {
    void loadFactoriesList({ poll: true });
  }
}

function scheduleListPoll() {
  applyListPollAction(computeNextPollAction(listPollSnapshot(), { type: "fetch-finished" }));
}

function buildApiUrlForCurrentState() {
  const f = encodeURIComponent(state.selectedFactoryId);
  if (isLiveFamilyView(state.activeView)) return `/api/factories/${f}/live`;
  if (state.activeView === "definition") {
    const sp = new URLSearchParams();
    if (state.inspectVersion) sp.set("version", state.inspectVersion);
    if (state.inspectNode) sp.set("node", state.inspectNode);
    const qs = sp.toString();
    return `/api/factories/${f}/inspect${qs ? `?${qs}` : ""}`;
  }
  if (state.activeView === "work") return `/api/factories/${f}/queue?filter=${encodeURIComponent(state.queueFilter)}`;
  if (state.activeView === "stats") return `/api/factories/${f}/metrics`;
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

/* The Overview's timeline reads the queue after each live snapshot; a failed queue read never makes the snapshot stale. */
async function fetchOverviewQueue(factoryId, data, signal) {
  if (liveDisplayState(data) === "deleted") {
    return { factoryId, data: null };
  }
  try {
    const queue = await fetchJsonStrict(`/api/factories/${encodeURIComponent(factoryId)}/queue?filter=all`, signal);
    return { factoryId, data: matchesSelectedFactory(queue, factoryId) ? queue : null };
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    return { factoryId, data: null };
  }
}

function mountLiveFamilyView(view, data, transition, stale) {
  if (view === "overview") mountOrPatchOverview(data, transition, stale);
  else mountOrPatchLiveView(data, transition, stale);
}

async function fetchLiveView({ isPoll }) {
  if (isPoll && state.liveInFlight) return;
  if (!isLiveFamilyView(state.activeView) || !state.selectedFactoryId) return;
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
    state.overviewDom = null;
    state.overviewQueue = null;
  }
  if (!isPoll && !state.liveSession.lastGood) {
    state.liveDom = null;
    state.overviewDom = null;
    dom.content.setAttribute("aria-live", "polite");
    dom.content.replaceChildren(el("p", reqView === "overview" ? T.loading(getViewLabel(reqView, reqView)) : T.loading_live_graph));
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
    if (reqView === "overview" && state.liveSession.lastGood && !state.liveSession.stale) {
      const nextQueue = await fetchOverviewQueue(reqFactory, state.liveSession.lastGood, controller.signal);
      if (seq !== state.requestSeq || reqFactory !== state.selectedFactoryId || reqView !== state.activeView) return;
      state.overviewQueue = nextQueue;
    }
    if (state.liveSession.lastGood) {
      mountLiveFamilyView(reqView, state.liveSession.lastGood, outcome.transition, state.liveSession.stale);
    } else if (state.liveSession.error) {
      render(reqView, null, state.liveSession.error);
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
      mountLiveFamilyView(reqView, state.liveSession.lastGood, outcome.transition, state.liveSession.stale);
    } else if (state.liveSession.error) {
      render(reqView, null, state.liveSession.error);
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

/* Requests and Proposals are read together; one failing section shows its own error and never hides the other. */
async function fetchNeedsYouSections(factoryId, signal) {
  const read = async (path) => {
    try {
      const data = await fetchJsonStrict(`/api/factories/${encodeURIComponent(factoryId)}/${path}`, signal);
      if (matchesSelectedFactory(data, factoryId)) return { data };
      return {
        error: {
          status: null,
          title: T.response_did_not_match_the_selected_fa,
          detail: T.expected_factory_but_received(factoryId, typeof data?.factory_id === "string" ? data.factory_id : T.missing_2),
        },
      };
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
      return {
        error: {
          status: err?.status || null,
          title: err?.message || T.snapshot_request_failed,
          detail: err?.detail || T.unable_to_fetch_snapshot_evidence_from,
        },
      };
    }
  };
  const [requests, proposals] = await Promise.all([read("requests"), read("proposals")]);
  return { requests, proposals };
}

async function loadCurrentView() {
  clearPollTimer();
  abortReceiptRequests();
  const reqFactory = state.selectedFactoryId;
  const reqView = state.activeView;
  if (reqView !== "graph" || !state.liveDom || state.liveDom.factoryId !== reqFactory) {
    abortOutputRequest();
  }
  if (state.controller) {
    state.controller.abort();
    state.controller = null;
  }
  state.liveInFlight = false;

  updateChrome();
  renderSidebarFactories();

  if (isLiveFamilyView(reqView) && reqFactory) {
    await fetchLiveView({ isPoll: false });
    return;
  }

  state.liveSession = createLiveSessionState("");
  state.liveDom = null;
  state.workDom = null;
  state.overviewDom = null;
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

  const url = reqView === "needs-you" ? "" : buildApiUrlForCurrentState();
  if (!url && reqView !== "needs-you") {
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
    if (reqView === "needs-you") {
      const sections = await fetchNeedsYouSections(reqFactory, controller.signal);
      if (seq !== state.requestSeq || reqFactory !== state.selectedFactoryId || reqView !== state.activeView) return;
      render(reqView, sections, null);
      return;
    }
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
  /* A retired ?view= value is replaced in place (not pushed), so Back never returns to it. */
  const redirected = redirectLegacySearch(search);
  if (redirected !== null) {
    search = redirected;
    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(null, "", `${window.location.pathname}${redirected}${window.location.hash || ""}`);
    }
  }
  const sp = new URLSearchParams(search);
  const facParam = sp.get("factory") || "";
  const prevFactory = state.selectedFactoryId;
  const prevView = state.activeView;
  state.selectedFactoryId = VALID_ID.test(facParam) ? facParam : "";

  const viewParam = sp.get("view") || "";
  if (VALID_VIEWS.has(viewParam)) {
    state.activeView = viewParam;
  } else {
    state.activeView = state.selectedFactoryId ? "overview" : "factories";
  }

  if (state.selectedFactoryId !== prevFactory || !isLiveFamilyView(state.activeView) || prevView !== state.activeView) {
    clearPollTimer();
    state.selectedGraphNodeId = state.selectedFactoryId !== prevFactory ? "" : state.selectedGraphNodeId;
    if (state.selectedFactoryId !== prevFactory || !isLiveFamilyView(state.activeView) || prevView !== state.activeView) {
      state.liveSession = createLiveSessionState(isLiveFamilyView(state.activeView) ? state.selectedFactoryId : "");
      state.liveDom = null;
      state.overviewDom = null;
      state.overviewQueue = null;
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
      if (dom.sidebar?.contains(tab) && isNarrowViewport()) setDrawerOpen(false, "main");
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
    applyListPollAction(computeNextPollAction(listPollSnapshot(), { type: "visibility-change", hidden: Boolean(document.hidden) }));
  });
}

initEventHandlers();
syncDrawerForViewport();
applyUrlParams(window.location.search);
loadFactoriesList();
loadCurrentView();
