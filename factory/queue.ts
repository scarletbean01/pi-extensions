import { isInputFinal, type InputDisposition } from "../bootstrap/factory-records.ts";
import { heldReleasedAttempt } from "./settlement.ts";
import type { AttemptSummary, FactoryDeletionInfo, HeadStatus, Inspection, PendingRestartView } from "./storage.ts";

const BRIEF_PREVIEW_MAX = 60;
const SHORT_TASK_ID_MAX = 16;

const fullBriefsByQueueView = new WeakMap<QueueView, Map<string, string>>();

function stripControlSequences(text: string): string {
	return text
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function stripControlToSingleLine(text: string): string {
	return stripControlSequences(text)
		.replace(/[\r\n\t\u2028\u2029]+/g, " ")
		.replace(/[\x00-\x1f\x7f-\x9f]/g, "")
		.replace(/[\u202a-\u202e\u2066-\u2069\p{Cf}]/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

function stripMarkdownForPreview(text: string): string {
	return text
		// Strip fenced code block delimiters (keeping inner code text).
		.replace(/```[^\r\n]*/g, " ")
		// Strip ATX heading markers and blockquote markers at line starts.
		.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?)+/gm, "")
		// Strip inline code backticks (keeping inner text).
		.replace(/`([^`]*)`/g, "$1")
		// Strip strong emphasis (**text** and __text__) without eating identifiers.
		.replace(/\*\*([^*\r\n]+?)\*\*/g, "$1")
		.replace(/(^|[\s([{"'])__(?=\S)([^_\r\n]*?\S)__(?=$|[\s.,;:!?)}\]"'])/gm, "$1$2")
		// Strip italic emphasis (*text* and _text_) without eating snake_case.
		.replace(/(^|[\s([{"'])\*(?=\S)([^\r\n]*?\S)\*(?=$|[\s.,;:!?)}\]"'])/gm, "$1$2")
		.replace(/(^|[\s([{"'])_(?=\S)([^\r\n]*?\S)_(?=$|[\s.,;:!?)}\]"'])/gm, "$1$2");
}

function truncateText(text: string, maxLen: number): string {
	const codePoints = Array.from(text);
	if (codePoints.length <= maxLen) return text;
	return `${codePoints.slice(0, Math.max(1, maxLen - 1)).join("")}…`;
}

export function sanitizeBriefPreview(brief: string, maxLen = BRIEF_PREVIEW_MAX): string {
	const cleaned = stripControlToSingleLine(stripMarkdownForPreview(stripControlSequences(brief)));
	return truncateText(cleaned, maxLen);
}

export interface InputMatchCandidate {
	input_id: string;
	reference: string;
	queue_position: number;
	disposition: InputDisposition;
	brief?: string;
}

export type InputMatchKind =
	| "exact_id"
	| "exact_reference"
	| "queue_number"
	| "id_prefix"
	| "reference_prefix";

export type ResolveInputResult<T extends InputMatchCandidate> =
	| { ok: true; match: T; matchKind: InputMatchKind }
	| { ok: false; error: string; candidates?: T[] };

const INPUT_FORMS_HELP = "Accepted forms: queue number (1–7 digits), full submission reference, full input ID, or a unique prefix of either.";

function formatInputCandidate(item: InputMatchCandidate): string {
	const ref = stripControlToSingleLine(item.reference);
	const id = stripControlToSingleLine(item.input_id);
	return `#${item.queue_position} ${ref} (${id}) [${item.disposition}]`;
}

/**
 * Resolve an operator-typed Factory input token to a single input record.
 * Match order: exact input ID, exact reference, <8-digit queue number, then unique prefix of input ID or reference.
 * In `exact` mode (`--yes`), only exact input ID or exact reference is accepted.
 */
export function resolveInputTarget<T extends InputMatchCandidate>(
	inputs: readonly T[],
	rawToken: string,
	options: { exact?: boolean; verb?: string } = {},
): ResolveInputResult<T> {
	const token = rawToken.trim();
	const verb = options.verb ?? "select";
	if (!token) {
		return { ok: false, error: `Empty input token for ${verb}. ${INPUT_FORMS_HELP}` };
	}

	const exactId = inputs.find(item => item.input_id === token);
	if (exactId) return { ok: true, match: exactId, matchKind: "exact_id" };

	const exactRefs = inputs.filter(item => item.reference === token);
	if (exactRefs.length === 1) return { ok: true, match: exactRefs[0]!, matchKind: "exact_reference" };
	if (exactRefs.length > 1) {
		return {
			ok: false,
			error: `Multiple inputs share reference "${stripControlToSingleLine(token)}":\n${exactRefs.map(item => `  ${formatInputCandidate(item)}`).join("\n")}`,
			candidates: exactRefs,
		};
	}

	if (options.exact) {
		return {
			ok: false,
			error: `With --yes, ${verb} requires a full input ID or full submission reference; "${stripControlToSingleLine(token)}" did not match either exactly.`,
		};
	}

	if (/^\d{1,7}$/.test(token)) {
		const num = Number(token);
		const byNumber = inputs.filter(item => item.queue_position === num);
		if (byNumber.length === 1) return { ok: true, match: byNumber[0]!, matchKind: "queue_number" };
		return {
			ok: false,
			error: `No input with queue number ${num}. ${INPUT_FORMS_HELP}`,
		};
	}

	const seen = new Set<string>();
	const prefixMatches: T[] = [];
	for (const item of inputs) {
		if (item.input_id.startsWith(token) || item.reference.startsWith(token)) {
			if (!seen.has(item.input_id)) {
				seen.add(item.input_id);
				prefixMatches.push(item);
			}
		}
	}
	if (prefixMatches.length === 1) {
		const match = prefixMatches[0]!;
		return {
			ok: true,
			match,
			matchKind: match.input_id.startsWith(token) ? "id_prefix" : "reference_prefix",
		};
	}
	if (prefixMatches.length > 1) {
		return {
			ok: false,
			error: `Input "${stripControlToSingleLine(token)}" matches multiple inputs (nothing changed):\n${prefixMatches.map(item => `  ${formatInputCandidate(item)}`).join("\n")}`,
			candidates: prefixMatches,
		};
	}
	return {
		ok: false,
		error: `No input matched "${stripControlToSingleLine(token)}". ${INPUT_FORMS_HELP}`,
	};
}

export function shortTaskId(taskId: string | undefined, maxLen = SHORT_TASK_ID_MAX): string | null {
	if (!taskId) return null;
	return truncateText(taskId, maxLen);
}

function hasHeldCommandOwnership(attempt: AttemptSummary): boolean {
	if (attempt.state === "cleared" || attempt.settlement?.outcome !== "needs_attention") return false;
	const risk = attempt.settlement.resume_risk ?? [];
	for (const entry of risk) {
		const match = entry.match(/^(.+?) still holds write ownership \((admitted|held_uncertain)\)$/);
		if (!match) continue;
		const nodeId = match[1]!;
		if (attempt.node_policies?.[nodeId]?.kind === "command") return true;
	}
	return false;
}

export function deriveRunOutcome(attempt: AttemptSummary | undefined): string | null {
	if (!attempt) return null;
	if (attempt.uncertainty?.length) return "uncertain";
	if (attempt.settlement) {
		if (attempt.settlement.evidence_unreadable) return "uncertain";
		if (hasHeldCommandOwnership(attempt)) {
			return "needs_attention";
		}
		if (attempt.settlement.execution_settlement.state === "unknown") {
			return "uncertain";
		}
		if (attempt.settlement.outcome === "incomplete" && attempt.state === "released" && attempt.run?.status === "applied") {
			return "running";
		}
		return attempt.settlement.outcome;
	}
	if (attempt.run) {
		const outcomeState = (attempt.run.outcome as { state?: string } | undefined)?.state;
		if (outcomeState === "incomplete" && attempt.state === "released" && attempt.run.status === "applied") {
			return "running";
		}
		if (outcomeState) return outcomeState;
		if (attempt.run.status === "error") return "error";
	}
	return null;
}

export interface QueueRowView {
	queue_position: number;
	input_id: string;
	reference: string;
	disposition: InputDisposition;
	bound_version: string;
	is_head: boolean;
	attempt_count: number;
	earlier_attempts: number;
	attempt_state: string | null;
	run_outcome: string | null;
	task_id: string | null;
	short_task_id: string | null;
	accepted_at: string;
	brief_preview: string;
	uncertainty: string[] | null;
	has_pending_restart?: boolean;
	pending_restart?: PendingRestartView;
	restart_called_off?: boolean;
}

export interface QueueView {
	factory: {
		factory_id: string;
		name: string;
		current_version: string;
		management: Inspection["factory"]["management"];
		deleted: boolean;
		deletion: FactoryDeletionInfo | null;
		stopped: boolean | null;
		control_error: string | null;
		current_error: string | null;
	};
	filter: "all" | "open";
	total_inputs: number;
	shown_inputs: number;
	uncertainty: string[];
	inputs: QueueRowView[];
	head_status: {
		eligible: boolean;
		input_id: string | null;
		reference: string | null;
		blocking_kind: HeadStatus["blocking_kind"] | null;
		reason: string | null;
		without_control_fence: {
			eligible: boolean;
			blocking_kind: HeadStatus["blocking_kind"] | null;
			reason: string | null;
		} | null;
	};
	capacity: {
		queue_used: number;
		queue_limit: number;
		factory_slot: Inspection["capacity"]["factory_slot"];
		checkout_slot: Inspection["capacity"]["checkout_slot"];
		blocking_hold: {
			scope: "factory" | "checkout" | "both";
			factory_id: string;
			input_id: string;
			attempt_id: string;
			task_id: string;
			state: string;
		} | null;
	};
}

function isOpenQueueRow(row: QueueRowView): boolean {
	if (row.uncertainty?.length || row.run_outcome === "uncertain") return true;
	return !isInputFinal(row);
}

export function buildQueueView(view: Inspection, openOnly = false): QueueView {
	const attemptCounts = new Map<string, number>();
	for (const attempt of view.attempts) {
		attemptCounts.set(attempt.input_id, (attemptCounts.get(attempt.input_id) ?? 0) + 1);
	}
	const sortedInputs = [...view.queue].sort((a, b) => a.queue_position - b.queue_position);
	const fullBriefs = new Map<string, string>();
	const allRows: QueueRowView[] = sortedInputs.map(item => {
		const attempt = item.attempt;
		const attemptCount = attemptCounts.get(item.input_id) ?? (attempt ? 1 : 0);
		fullBriefs.set(item.input_id, sanitizeBriefPreview(item.brief, 512));
		return {
			queue_position: item.queue_position,
			input_id: item.input_id,
			reference: item.reference,
			disposition: item.disposition,
			bound_version: item.bound_version,
			is_head: view.head_status.input_id === item.input_id,
			attempt_count: attemptCount,
			earlier_attempts: Math.max(0, attemptCount - 1),
			attempt_state: attempt?.state ?? null,
			run_outcome: deriveRunOutcome(attempt),
			task_id: attempt?.task_id ?? null,
			short_task_id: shortTaskId(attempt?.task_id),
			accepted_at: item.accepted_at,
			brief_preview: sanitizeBriefPreview(item.brief),
			uncertainty: attempt?.uncertainty?.length ? [...attempt.uncertainty] : null,
			...(item.has_pending_restart ? { has_pending_restart: true } : {}),
			...(item.pending_restart ? { pending_restart: item.pending_restart } : {}),
			...(item.restart_called_off ? { restart_called_off: true } : {}),
		};
	});
	const rows = openOnly ? allRows.filter(isOpenQueueRow) : allRows;
	const uncertainty = [...new Set([
		...view.uncertainty,
		...allRows.filter(row => row.run_outcome === "uncertain" && !row.uncertainty?.length).map(row => `${row.reference} (${row.disposition}): uncertain execution outcome`),
		...(view.current_error ? [view.current_error] : []),
		...(view.inspected_error ? [view.inspected_error] : []),
		...(view.control_error ? [view.control_error] : []),
		...(view.request_evidence_error ? [view.request_evidence_error] : []),
		...(view.proposal_evidence_error ? [view.proposal_evidence_error] : []),
	])];

	const result: QueueView = {
		factory: {
			factory_id: view.factory.factory_id,
			name: view.factory.name,
			current_version: view.factory.current_version,
			management: view.factory.management,
			deleted: Boolean(view.deleted),
			deletion: view.deletion ?? null,
			stopped: view.stopped ?? null,
			control_error: view.control_error ?? null,
			current_error: view.current_error ?? null,
		},
		filter: openOnly ? "open" : "all",
		total_inputs: allRows.length,
		shown_inputs: rows.length,
		uncertainty,
		inputs: rows,
		head_status: {
			eligible: view.head_status.eligible,
			input_id: view.head_status.input_id ?? null,
			reference: view.head_status.reference ?? null,
			blocking_kind: view.head_status.blocking_kind ?? null,
			reason: view.head_status.reason ?? null,
			without_control_fence: view.head_status.without_control_fence ? {
				eligible: view.head_status.without_control_fence.eligible,
				blocking_kind: view.head_status.without_control_fence.blocking_kind ?? null,
				reason: view.head_status.without_control_fence.reason ?? null,
			} : null,
		},
		capacity: {
			queue_used: view.capacity.queue_used,
			queue_limit: view.capacity.queue_limit,
			factory_slot: view.capacity.factory_slot,
			checkout_slot: view.capacity.checkout_slot,
			blocking_hold: view.capacity.blocking_hold ? {
				scope: view.capacity.blocking_hold.scope,
				factory_id: view.capacity.blocking_hold.factory_id,
				input_id: view.capacity.blocking_hold.input_id,
				attempt_id: view.capacity.blocking_hold.attempt_id,
				task_id: view.capacity.blocking_hold.task_id,
				state: view.capacity.blocking_hold.state,
			} : null,
		},
	};
	fullBriefsByQueueView.set(result, fullBriefs);
	return result;
}

const SHORT_RUN_SUFFIX_LEN = 8;
const SHORT_ATTEMPT_RE = /^((?:att|sub)-)?([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function shortRunSuffix(taskId: string | null | undefined): string {
	if (!taskId) return "";
	const clean = stripControlToSingleLine(taskId);
	if (clean.length <= SHORT_RUN_SUFFIX_LEN + 1) return clean;
	return `…${clean.slice(-SHORT_RUN_SUFFIX_LEN)}`;
}

function shortAttemptLabel(attemptId: string | null | undefined): string {
	if (!attemptId) return "";
	const clean = stripControlToSingleLine(attemptId);
	const match = SHORT_ATTEMPT_RE.exec(clean);
	return match ? `${match[1] ?? ""}${match[2]}` : truncateText(clean, 16);
}

function formatQueueTime(iso: string): string {
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return "";
	const d = new Date(parsed);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function queueRowStateLabel(row: QueueRowView): string {
	if (row.disposition === "discarded") return "discarded";
	if (row.has_pending_restart) {
		return row.pending_restart
			? `restart ${row.pending_restart.restart_seq}/${row.pending_restart.max_restarts}`
			: "restart pending";
	}
	if (row.restart_called_off) return `${row.disposition} (restart off)`;
	if (row.attempt_state === "proven_not_released" || row.attempt_state === "failed_before_release") {
		return "failed launch";
	}
	if (row.disposition === "cleared") {
		return row.run_outcome === "uncertain" ? "cleared (uncertain)" : "cleared";
	}
	if (row.run_outcome === "uncertain" || row.uncertainty?.length) return "uncertain";
	if (row.run_outcome === "needs_attention") return "needs attention";
	if (row.disposition === "running") return "running";
	if (row.disposition === "launching") return "launching";
	if (row.disposition === "queued") return "queued";
	if (row.disposition === "settled") {
		return row.run_outcome && row.run_outcome !== "settled" ? `settled (${row.run_outcome})` : "settled";
	}
	return row.disposition;
}

export function formatSlotsLine(q: QueueView): string {
	const hold = q.capacity.blocking_hold;
	if (hold) {
		const otherFactory = hold.factory_id !== q.factory.factory_id;
		const run = shortRunSuffix(hold.task_id);
		const att = shortAttemptLabel(hold.attempt_id);
		const holder = att ? `${run} (${att})` : run;
		const stoppedSuffix = q.factory.stopped ? " · stopped" : "";
		if (otherFactory) return `Slots: checkout held by another factory — ${holder}${stoppedSuffix}`;
		if (hold.scope === "both") return `Slots: factory + checkout held by ${holder}${stoppedSuffix}`;
		if (hold.scope === "factory") return `Slots: factory held by ${holder}${stoppedSuffix}`;
		return `Slots: checkout held by ${holder}${stoppedSuffix}`;
	}
	if (q.factory.stopped) {
		return q.capacity.checkout_slot !== "free"
			? "Slots: stopped · checkout held by another factory"
			: "Slots: stopped";
	}
	if (q.head_status.blocking_kind === "checkout_held" || q.capacity.checkout_slot !== "free") {
		return "Slots: checkout held by another factory";
	}
	if (q.capacity.factory_slot !== "free") return "Slots: factory held";
	return "Slots: open";
}

export interface QueueSectionFormatOptions {
	width?: number;
	maxWaiting?: number;
	includeClosed?: boolean;
	showFactoryHeader?: boolean;
	shortRef?: (ref: string) => string;
}

export interface FormattedQueueSection {
	factoryHeader?: string;
	uncertaintyLine?: string;
	heading: string;
	tableLines: string[];
	moreLine?: string;
	slotsLine: string;
}

export function formatQueueSection(q: QueueView, options: QueueSectionFormatOptions = {}): FormattedQueueSection {
	const width = options.width ?? Infinity;
	const includeClosed = options.includeClosed ?? false;
	const maxWaiting = options.maxWaiting ?? Infinity;
	const formatRef = (ref: string) => stripControlToSingleLine(options.shortRef ? options.shortRef(ref) : ref);

	const openRows = q.inputs.filter(isOpenQueueRow);
	const closedCount = Math.max(0, (includeClosed ? q.inputs.length : q.total_inputs) - openRows.length);
	const activeRows = openRows.filter(row => row.disposition === "running" || row.disposition === "launching");
	const waitingRows = openRows.filter(row => row.disposition !== "running" && row.disposition !== "launching");
	const activeCount = activeRows.length;
	const shownWaiting = Number.isFinite(maxWaiting) ? waitingRows.slice(0, maxWaiting) : waitingRows;
	const hiddenWaiting = waitingRows.length - shownWaiting.length;

	const visibleRows = includeClosed
		? q.inputs
		: [...openRows.filter(row => activeRows.includes(row) || shownWaiting.includes(row))];

	const countParts = [
		`${activeCount} active`,
		`${q.capacity.queue_used}/${q.capacity.queue_limit} queued`,
		...(closedCount > 0 ? [`${closedCount} closed omitted`] : []),
	];
	const headingBase = `Queue (${countParts.join(" · ")})`;

	let factoryHeader: string | undefined;
	if (options.showFactoryHeader) {
		const mgmt = q.factory.control_error
			? "control uncertain"
			: q.factory.deleted
				? (q.factory.deletion ? `deleted at ${q.factory.deletion.deleted_at}` : "deleted")
				: q.factory.stopped
					? "stopped"
					: q.factory.management;
		const ver = q.factory.current_error ? "version uncertain" : q.factory.current_version;
		const countLabel = q.filter === "open" ? `open ${q.shown_inputs}/${q.total_inputs}` : `${q.total_inputs} input(s)`;
		factoryHeader = `Factory ${q.factory.name} (${q.factory.factory_id}) · ${mgmt} · ${ver} · ${countLabel}`;
	}
	const uncertaintyLine = q.uncertainty.length > 0
		? `UNCERTAIN EVIDENCE: ${q.uncertainty.map(stripControlToSingleLine).join("; ")}`
		: undefined;
	const slotsLine = formatSlotsLine(q);

	if (visibleRows.length === 0) {
		return {
			...(factoryHeader ? { factoryHeader } : {}),
			...(uncertaintyLine ? { uncertaintyLine } : {}),
			heading: `${headingBase} — empty`,
			tableLines: [],
			slotsLine,
		};
	}

	const fullBriefs = fullBriefsByQueueView.get(q);
	const rawData = visibleRows.map(row => ({
		num: String(row.queue_position),
		ref: formatRef(row.reference),
		state: queueRowStateLabel(row),
		run: shortRunSuffix(row.task_id),
		time: formatQueueTime(row.accepted_at),
		brief: sanitizeBriefPreview(fullBriefs?.get(row.input_id) ?? row.brief_preview, 512),
	}));

	const indent = "  ";
	const gap = "  ";
	type ColKey = "num" | "ref" | "state" | "run" | "time" | "brief";
	const allCols: Array<{ key: ColKey; header: string }> = [
		{ key: "num", header: "#" },
		{ key: "ref", header: "REFERENCE" },
		{ key: "state", header: "STATE" },
		{ key: "run", header: "RUN" },
		{ key: "time", header: "TIME" },
		{ key: "brief", header: "BRIEF" },
	];

	const colWidth = (col: { key: ColKey; header: string }) =>
		Math.max(col.header.length, ...rawData.map(row => row[col.key].length));

	let activeCols = [...allCols];
	const minBriefWidth = 14;
	const fixedWidth = (cols: typeof allCols) => {
		const nonBrief = cols.filter(c => c.key !== "brief");
		const w = nonBrief.reduce((sum, c) => sum + colWidth(c), 0);
		return indent.length + w + gap.length * Math.max(0, cols.length - 1);
	};

	if (Number.isFinite(width)) {
		if (fixedWidth(activeCols) + minBriefWidth > width) {
			activeCols = activeCols.filter(c => c.key !== "time");
		}
		if (fixedWidth(activeCols) + minBriefWidth > width) {
			activeCols = activeCols.filter(c => c.key !== "run");
		}
	}

	const widths = new Map<ColKey, number>();
	for (const col of activeCols) {
		if (col.key !== "brief") widths.set(col.key, colWidth(col));
	}
	const briefBudget = Number.isFinite(width)
		? Math.max(1, width - fixedWidth(activeCols))
		: Infinity;

	const renderRow = (cells: Record<ColKey, string>) => {
		const parts = activeCols.map(col => {
			const val = cells[col.key];
			if (col.key === "brief") return Number.isFinite(briefBudget) ? truncateText(val, briefBudget) : val;
			return val.padEnd(widths.get(col.key)!);
		});
		const line = `${indent}${parts.join(gap)}`.trimEnd();
		return Number.isFinite(width) ? truncateText(line, width) : line;
	};

	const headerCells: Record<ColKey, string> = {
		num: "#", ref: "REFERENCE", state: "STATE", run: "RUN", time: "TIME", brief: "BRIEF",
	};
	const tableLines = [renderRow(headerCells), ...rawData.map(renderRow)];
	const moreLine = hiddenWaiting > 0 ? `${indent}+${hiddenWaiting} more waiting` : undefined;

	return {
		...(factoryHeader ? { factoryHeader } : {}),
		...(uncertaintyLine ? { uncertaintyLine } : {}),
		heading: headingBase,
		tableLines,
		...(moreLine ? { moreLine } : {}),
		slotsLine,
	};
}

export function formatQueueTable(q: QueueView, options: QueueSectionFormatOptions = {}): string {
	const section = formatQueueSection(q, {
		showFactoryHeader: true,
		includeClosed: q.filter === "all",
		...options,
	});
	const lines: string[] = [];
	if (section.factoryHeader) lines.push(section.factoryHeader);
	if (section.uncertaintyLine) lines.push(section.uncertaintyLine);
	lines.push(section.heading);
	lines.push(...section.tableLines);
	if (section.moreLine) lines.push(section.moreLine);
	lines.push(`  ${section.slotsLine}`);
	return lines.join("\n");
}

export type RemovableEntryKind =
	| "queued_input"
	| "pending_restart"
	| "failed_launch"
	| "running_input";

export interface RemovableInputEntry {
	kind: RemovableEntryKind;
	input_id: string;
	reference: string;
	queue_position: number;
	brief_preview: string;
	state_label: string;
	/** True when accepted by `action: "discard"`; false for `running_input` (routed to `cancel_run`). */
	discardable: boolean;
	attempt_id?: string;
	task_id?: string;
}

export type RunningSettlementStatus =
	| { kind: "normal" }
	| { kind: "needs_clearance" }
	| { kind: "uncertain_not_clearable"; reason: string };

/**
 * Classify a held released attempt for operator messaging without treating
 * transient or live-process `execution_settlement.state === "unknown"` as
 * clearance-eligible (for example, `cancel_inferred` or a live command node).
 */
export function classifyHeldSettlement(attempt: AttemptSummary): RunningSettlementStatus {
	if (attempt.clearance_eligibility?.eligible) {
		return { kind: "needs_clearance" };
	}
	if (attempt.settlement?.evidence_unreadable || attempt.uncertainty?.length) {
		const reason = attempt.clearance_eligibility?.reason
			?? attempt.uncertainty?.join("; ")
			?? attempt.settlement?.execution_settlement.reason
			?? "run evidence is damaged or unreadable";
		return { kind: "uncertain_not_clearable", reason };
	}
	return { kind: "normal" };
}

/**
 * List entries in a factory inspection that can be removed via `/factory discard`,
 * matching the durable eligibility rules in `factory/admission.ts` (discard) and
 * `factory/settlement.ts` (running input cancellation). Ordered by queue position.
 */
export function listRemovableInputs(view: Inspection): RemovableInputEntry[] {
	const held = heldReleasedAttempt(view);
	const attemptsById = new Map(view.attempts.map(a => [a.attempt_id, a]));
	const sorted = [...view.queue].sort((a, b) => a.queue_position - b.queue_position);
	const entries: RemovableInputEntry[] = [];
	for (const item of sorted) {
		const reference = stripControlToSingleLine(item.reference);
		const brief_preview = sanitizeBriefPreview(item.brief);
		if (item.disposition === "queued") {
			entries.push({
				kind: "queued_input",
				input_id: item.input_id,
				reference,
				queue_position: item.queue_position,
				brief_preview,
				state_label: "queued",
				discardable: true,
			});
			continue;
		}
		if (item.disposition === "settled" && item.has_pending_restart && item.pending_restart) {
			const r = item.pending_restart;
			entries.push({
				kind: "pending_restart",
				input_id: item.input_id,
				reference,
				queue_position: item.queue_position,
				brief_preview,
				state_label: `pending restart ${r.restart_seq}/${r.max_restarts}`,
				discardable: true,
			});
			continue;
		}
		if (held && held.input_id === item.input_id) {
			const status = classifyHeldSettlement(held);
			const stateLabel = status.kind === "needs_clearance"
				? "running — cannot settle; needs operator clearance"
				: status.kind === "uncertain_not_clearable"
					? "running — evidence uncertain; clearance not eligible"
					: "running — cancels run";
			entries.push({
				kind: "running_input",
				input_id: item.input_id,
				reference,
				queue_position: item.queue_position,
				brief_preview,
				state_label: stateLabel,
				discardable: false,
				attempt_id: held.attempt_id,
				task_id: held.task_id,
			});
			continue;
		}
		if (item.disposition === "launching") {
			if (item.has_pending_restart && item.pending_restart) {
				const r = item.pending_restart;
				if (r.trigger === "launch_not_released") {
					const prior = attemptsById.get(r.from_attempt_id) ?? item.attempt;
					if (
						prior
						&& prior.attempt_id === r.from_attempt_id
						&& prior.state === "proven_not_released"
						&& !prior.release_authorized
						&& prior.factory_id === view.factory.factory_id
						&& prior.input_id === item.input_id
					) {
						entries.push({
							kind: "pending_restart",
							input_id: item.input_id,
							reference,
							queue_position: item.queue_position,
							brief_preview,
							state_label: `pending restart ${r.restart_seq}/${r.max_restarts}, launch not released`,
							discardable: true,
							attempt_id: prior.attempt_id,
							task_id: prior.task_id,
						});
					}
				}
				continue;
			}
			const att = item.attempt;
			if (
				att
				&& att.state === "proven_not_released"
				&& !att.release_authorized
				&& !att.historical
				&& att.factory_id === view.factory.factory_id
				&& att.input_id === item.input_id
				&& att.bound_version === item.bound_version
				&& !att.uncertainty?.length
				&& att.non_release_proof?.status !== "not_proven"
			) {
				entries.push({
					kind: "failed_launch",
					input_id: item.input_id,
					reference,
					queue_position: item.queue_position,
					brief_preview,
					state_label: "failed launch, not released",
					discardable: true,
					attempt_id: att.attempt_id,
					task_id: att.task_id,
				});
			}
		}
	}
	return entries;
}

export function formatRemovableInputChoice(entry: RemovableInputEntry): string {
	const brief = entry.brief_preview || "(empty brief)";
	return `#${entry.queue_position} ${entry.reference} — ${brief} [${entry.state_label}]`;
}

/** What `pi-factory discard` picks from: the daemon builds it and the CLI shows it. */
export interface DiscardFactoryChoice {
	factory_id: string;
	factory_name: string;
	entries: RemovableInputEntry[];
}

export interface DiscardChoices {
	factories: DiscardFactoryChoice[];
	/** Shown when there is nothing to pick. */
	empty_message: string;
}

export function formatDiscardFactoryChoice(choice: DiscardFactoryChoice): string {
	const discardable = choice.entries.filter(entry => entry.discardable).length;
	const running = choice.entries.length - discardable;
	const parts = [
		discardable > 0 ? `${discardable} discardable` : undefined,
		running > 0 ? `${running} running` : undefined,
	].filter(Boolean);
	return `${choice.factory_name} (${choice.factory_id}) — ${parts.join(", ")}`;
}

export function isDiscardChoices(value: unknown): value is DiscardChoices {
	const isText = (item: unknown): item is string => typeof item === "string";
	const isEntry = (item: unknown): boolean => Boolean(
		item
		&& typeof item === "object"
		&& "input_id" in item && isText(item.input_id)
		&& "reference" in item && isText(item.reference)
		&& "queue_position" in item && typeof item.queue_position === "number"
		&& "brief_preview" in item && isText(item.brief_preview)
		&& "state_label" in item && isText(item.state_label)
		&& "discardable" in item && typeof item.discardable === "boolean",
	);
	return Boolean(
		value
		&& typeof value === "object"
		&& "empty_message" in value && isText(value.empty_message)
		&& "factories" in value && Array.isArray(value.factories)
		&& value.factories.every((factory: unknown) => Boolean(
			factory
			&& typeof factory === "object"
			&& "factory_id" in factory && isText(factory.factory_id)
			&& "factory_name" in factory && isText(factory.factory_name)
			&& "entries" in factory && Array.isArray(factory.entries)
			&& factory.entries.length > 0
			&& factory.entries.every(isEntry),
		)),
	);
}

/** What `pi-factory retry` picks from when factory or input is omitted. */
export interface RetryChoiceEntry {
	input_id: string;
	reference: string;
	queue_position: number;
	brief_preview: string;
	attempt_id: string;
	task_id: string;
	state_label: string;
}

export interface RetryFactoryChoice {
	factory_id: string;
	factory_name: string;
	entries: RetryChoiceEntry[];
}

export interface RetryChoices {
	factories: RetryFactoryChoice[];
	empty_message: string;
}

export function formatRetryFactoryChoice(choice: RetryFactoryChoice): string {
	return `${choice.factory_name} (${choice.factory_id}) — ${choice.entries.length} retryable`;
}

export function formatRetryChoiceEntry(entry: RetryChoiceEntry): string {
	const brief = entry.brief_preview || "(empty brief)";
	const shortAttempt = shortAttemptLabel(entry.attempt_id) || entry.attempt_id;
	return `#${entry.queue_position} ${entry.reference} — ${brief} [${entry.state_label}, attempt ${shortAttempt}]`;
}

export function isRetryChoices(value: unknown): value is RetryChoices {
	const isText = (item: unknown): item is string => typeof item === "string";
	const isEntry = (item: unknown): boolean => Boolean(
		item
		&& typeof item === "object"
		&& "input_id" in item && isText(item.input_id)
		&& "reference" in item && isText(item.reference)
		&& "queue_position" in item && typeof item.queue_position === "number"
		&& "brief_preview" in item && isText(item.brief_preview)
		&& "attempt_id" in item && isText(item.attempt_id)
		&& "task_id" in item && isText(item.task_id)
		&& "state_label" in item && isText(item.state_label),
	);
	return Boolean(
		value
		&& typeof value === "object"
		&& "empty_message" in value && isText(value.empty_message)
		&& "factories" in value && Array.isArray(value.factories)
		&& value.factories.every((factory: unknown) => Boolean(
			factory
			&& typeof factory === "object"
			&& "factory_id" in factory && isText(factory.factory_id)
			&& "factory_name" in factory && isText(factory.factory_name)
			&& "entries" in factory && Array.isArray(factory.entries)
			&& factory.entries.length > 0
			&& factory.entries.every(isEntry),
		)),
	);
}

/** What `pi-factory respond` picks from when factory, request, or choice is omitted. */
export interface RespondChoiceOption {
	choice_id: string;
	label: string;
	route?: string;
}

export interface RespondRequestChoice {
	factory_id: string;
	factory_name: string;
	request_id: string;
	node_id: string;
	question: string;
	reason: string;
	choices: RespondChoiceOption[];
	recommendation?: { choice_id: string; rationale?: string };
	exhaustion: boolean;
	can_decline: boolean;
}

export interface RespondChoices {
	requests: RespondRequestChoice[];
	empty_message: string;
}

export function formatRespondRequestChoice(item: RespondRequestChoice): string {
	return `${item.factory_name} · ${item.node_id} — ${stripControlToSingleLine(item.question)} (${item.request_id})`;
}

export function isRespondChoices(value: unknown): value is RespondChoices {
	const isText = (item: unknown): item is string => typeof item === "string";
	const isOpt = (item: unknown): boolean => Boolean(
		item && typeof item === "object"
		&& "choice_id" in item && isText(item.choice_id)
		&& "label" in item && isText(item.label),
	);
	return Boolean(
		value
		&& typeof value === "object"
		&& "empty_message" in value && isText(value.empty_message)
		&& "requests" in value && Array.isArray(value.requests)
		&& value.requests.every((req: unknown) => Boolean(
			req && typeof req === "object"
			&& "factory_id" in req && isText(req.factory_id)
			&& "factory_name" in req && isText(req.factory_name)
			&& "request_id" in req && isText(req.request_id)
			&& "node_id" in req && isText(req.node_id)
			&& "question" in req && isText(req.question)
			&& "exhaustion" in req && typeof req.exhaustion === "boolean"
			&& "can_decline" in req && typeof req.can_decline === "boolean"
			&& "choices" in req && Array.isArray(req.choices) && req.choices.every(isOpt),
		)),
	);
}

/** What `cancel`, `stop`, `resume`, `add`, and `remove` pick from when factory is omitted. */
export interface FactoryChoiceItem {
	factory_id: string;
	factory_name: string;
	detail: string;
}

export interface FactoryChoices {
	factories: FactoryChoiceItem[];
	empty_message: string;
}

export function formatFactoryChoiceItem(item: FactoryChoiceItem): string {
	const detail = stripControlToSingleLine(item.detail);
	return detail ? `${item.factory_name} (${item.factory_id}) — ${detail}` : `${item.factory_name} (${item.factory_id})`;
}

export function isFactoryChoices(value: unknown): value is FactoryChoices {
	const isText = (item: unknown): item is string => typeof item === "string";
	return Boolean(
		value
		&& typeof value === "object"
		&& "empty_message" in value && isText(value.empty_message)
		&& "factories" in value && Array.isArray(value.factories)
		&& value.factories.every((f: unknown) => Boolean(
			f && typeof f === "object"
			&& "factory_id" in f && isText(f.factory_id)
			&& "factory_name" in f && isText(f.factory_name)
			&& "detail" in f && isText(f.detail),
		)),
	);
}

/** What bare `pi-factory clear` returns: eligible holds plus reasons for ineligible holds. */
export interface ClearIneligibleHold {
	factory_id: string;
	factory_name: string;
	reason: string;
}

export interface ClearChoices extends FactoryChoices {
	ineligible: ClearIneligibleHold[];
}

export function isClearChoices(value: unknown): value is ClearChoices {
	const isText = (item: unknown): item is string => typeof item === "string";
	return isFactoryChoices(value) && "ineligible" in value && Array.isArray(value.ineligible)
		&& value.ineligible.every((item: unknown) => Boolean(
			item && typeof item === "object"
			&& "factory_id" in item && isText(item.factory_id)
			&& "factory_name" in item && isText(item.factory_name)
			&& "reason" in item && isText(item.reason),
		));
}
