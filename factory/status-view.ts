import { renderGraphWithLines } from "../bootstrap/graph-view.ts";
import type { DaemonAdvanceErrorPhase, DaemonStatusInfo } from "./daemon.ts";
import { formatQueueSection } from "./queue.ts";
import {
	advanceErrorPhasesByFactoryId,
	CLEAR_SAFETY_REMINDER,
	diagnosticContains,
	formatAdvanceErrorLines,
	formatAdvanceErrorMarker,
	formatDaemonStatusLine,
	formatFactoryEndedWord,
	formatFactoryStateLabel,
	formatLastRunLine,
	formatLastRunShortWord,
	formatNodeLine,
	formatTakeoverFailureLines,
	liveGraphToViewModel,
	type LiveGraphNode,
	type StatusAttentionItem,
	type StatusDamagedRow,
	type StatusDeletedRow,
	type StatusDetailResult,
	type StatusFactoryRow,
	type StatusListResult,
	type StatusNextAction,
	type StatusNodeDiagnostic,
	type StatusPendingRequest,
	stripTerminalControl as clean,
	takeoverRefusedFactoryIds,
} from "./status.ts";
import { ANSI_THEME, cellWidth, fitLine, fits, paintRow, type Row, type Tone, wrapText } from "./terminal-text.ts";

/** The one layout behind `pi-factory status` and `pi-factory monitor`. Pure: it turns status results into rows. */

export interface ViewOptions {
	/** Cells available. `Infinity` for piped `status`, which never wraps. */
	width?: number;
	color?: boolean;
	/** Full IDs, every node and the whole queue table. */
	verbose?: boolean;
	daemonStartAdvice?: string;
}

/** Rows that stay together when a monitor pane is too short for everything. Lower priority is admitted first. */
interface Block {
	rows: Row[];
	priority: number;
	minimum: number;
	/** A cut inside this block is marked on its last visible row. */
	prose: boolean;
	/** Never emit only part of this block (used for `clear` + its adjacent safety reminder). */
	atomic?: boolean;
}

type ListRow = Row & { keepWithNext?: boolean };

function cancelRequestedLine(action: StatusNextAction): string | undefined {
	if (!action.cancel_requested) return undefined;
	return action.cancel_requested.at
		? `Cancel requested at ${clean(action.cancel_requested.at)} (run has not settled)`
		: "Cancel requested (run has not settled)";
}

function actionCommandLabel(kind: StatusNextAction["kind"]): string {
	switch (kind) {
		case "respond": return "Respond";
		case "retry": return "Retry";
		case "cancel": return "Cancel";
		case "clear": return "Clear";
		default: return "Action";
	}
}

const COLLAPSED_ROWS = 3;
const DEFAULT_GRAPH_WIDTH = 100;
const GENERATED_ID = /^((?:sub|att)-)?([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Generated IDs are shortened for reading only. References people chose, and IDs inside commands, stay whole. */
export function shortId(value: string): string {
	const match = GENERATED_ID.exec(value);
	return match ? `${match[1] ?? ""}${match[2]}` : value;
}

const NODE_TONE: Record<string, Tone> = {
	pending: "dim", waiting: "dim", running: "accent", succeeded: "success", partial: "warning", failed: "error",
	blocked: "warning", skipped: "dim", cancelled: "dim", needs_attention: "error", parked: "warning",
};
const BAR_WIDTH = 10;

function stateMark(state: string, outcome: string | undefined): [string, Tone] {
	if (state === "running") return ["●", "accent"];
	if (state === "ended") {
		if (outcome === "succeeded") return ["✓", "success"];
		if (outcome === "failed") return ["✗", "error"];
		return ["◐", "warning"];
	}
	if (state === "blocked") return ["⊘", "warning"];
	if (state === "uncertain") return ["!", "error"];
	if (state === "deleted") return ["⊗", "dim"];
	return ["◌", "dim"];
}

function outcomeTone(outcome: string): Tone {
	return outcome === "FAILED" ? "error" : outcome === "SUCCEEDED" ? "success" : "warning";
}

function daemonRow(daemon: DaemonStatusInfo): Row {
	return { text: formatDaemonStatusLine(daemon), ...(daemon.running ? { tone: "dim" } : { tone: "warning" }) };
}

function lastRunRow(detail: StatusDetailResult, verbose: boolean): Row {
	const value = detail.last_run;
	if (!value && detail.state === "running") {
		return { text: "Last run: none finished yet", tone: "dim" };
	}
	const text = formatLastRunLine(value && value.state !== "unknown" && !verbose ? { ...value, reference: shortId(value.reference) } : value);
	const word = /^Last run: ([A-Z_]+)/u.exec(text)?.[1];
	return word ? { text, marks: [[word, outcomeTone(word)]] } : { text, tone: "dim" };
}

function headerRow(detail: StatusDetailResult): Row {
	const f = detail.factory;
	const state = clean(detail.state);
	const liveOutcome = detail.live && "outcome" in detail.live && typeof detail.live.outcome === "string" ? detail.live.outcome : undefined;
	const lastOutcome = detail.last_run && detail.last_run.state !== "unknown"
		? detail.last_run.state === "cleared" ? "cleared" : detail.last_run.outcome ?? undefined
		: undefined;
	const outcome = state === "ended" ? clean(liveOutcome ?? lastOutcome ?? "") || undefined : undefined;
	const [glyph, tone]: [string, Tone] = detail.uncertain ? ["!", "error"] : detail.needs_you ? ["!", "warning"] : stateMark(state, outcome);
	const badge = `${state.toUpperCase()}${outcome ? ` (${outcome})` : ""}`;
	const tags: Array<[string, Tone]> = [];
	if (detail.needs_you) tags.push(["NEEDS YOU", "warning"]);
	if (detail.uncertain && detail.state !== "uncertain") tags.push(["UNCERTAIN", "error"]);
	if (f.stopped === true) tags.push(["STOPPED", "warning"]);
	if (f.control_error) tags.push(["CONTROL UNCERTAIN", "error"]);
	else if (f.deleted) tags.push([f.deletion?.deleted_at ? `deleted at ${clean(f.deletion.deleted_at)}` : "deleted", "dim"]);
	else if (f.management !== "managed") tags.push([f.management === "unmanaged" ? "UNMANAGED" : "management unknown", "warning"]);
	// What a person has to do reads before what the run is doing.
	const words: Array<[string, Tone]> = detail.needs_you ? [tags[0]!, [badge, tone], ...tags.slice(1)] : [[badge, tone], ...tags];
	return {
		text: `${glyph} ${clean(f.name)} ${clean(f.current_version)}  ${words.map(([word]) => word).join(" · ")}`,
		marks: [[glyph, tone], [clean(f.name), "bold"], ...words],
	};
}

/** Blocks that the operator chose, or that end on their own, ask nothing of anyone. */
const PASSIVE_BLOCKERS = new Set(["stopped", "checkout_held", "factory_held"]);

/** What a person has to act on or distrust goes above the run; the rest goes below it. */
function isActNow(item: StatusAttentionItem): boolean {
	if (item.source === "blocked") return !PASSIVE_BLOCKERS.has(item.blockingKind ?? "");
	return item.source !== "failed_run" && item.source !== "result" && item.source !== "pending_restart" && item.source !== "uncertain";
}

interface AttentionText {
	glyph: string;
	tone: Tone;
	text: string;
	/** Printed on its own row so it is never cut off. */
	command?: string;
	/** Printed after a retry command, so that a long cause cannot push the command out of sight. */
	cause?: string;
	priority: number;
	commandPriority: number;
}

function attentionText(item: StatusAttentionItem, verbose: boolean): AttentionText {
	const refs: string[] = [];
	if (verbose) {
		if (item.requestId) refs.push(`request=${clean(item.requestId)}`);
		if (item.proposalId) refs.push(`proposal=${clean(item.proposalId)}`);
		if (item.inputId) refs.push(`input=${clean(item.inputId)}`);
		if (item.attemptId) refs.push(`attempt=${clean(item.attemptId)}`);
	}
	const suffix = refs.length > 0 ? ` [${refs.join(", ")}]` : "";
	const rawRef = item.reference ?? item.linkReference;
	const ref = rawRef ? clean(verbose ? rawRef : shortId(rawRef)) : "";
	const reason = item.reason ? clean(item.reason) : "";
	const where = item.whereToLook ? `. Look in ${clean(item.whereToLook)}` : "";
	const row = (glyph: string, tone: Tone, text: string, extra: Partial<AttentionText> = {}): AttentionText =>
		({ glyph, tone, text: `${text}${suffix}`, priority: 19, commandPriority: 8, ...extra });
	/** `text` followed by its cause, or by the retry command and then the cause. */
	const caused = (glyph: string, tone: Tone, text: string, separator: string): AttentionText => item.retryCommand
		? row(glyph, tone, text, { command: `Retry: ${clean(item.retryCommand)}`, ...(reason ? { cause: reason } : {}) })
		: row(glyph, tone, reason ? `${text}${separator}${reason}` : text);
	switch (item.source) {
		case "blocked":
			return row("⊘", "warning", `Blocked head: ${ref ? `${ref} ` : ""}(${clean(item.blockingKind ?? "blocked")}${reason ? `: ${reason}` : ""})`);
		case "request": {
			if (item.requestState === "awaiting_answer" && item.nodeId && item.question) {
				const text = `${clean(item.nodeId)} needs you: ${clean(item.question)}`;
				if (item.respondCommand) return row("!", "warning", text, { command: `Respond: ${clean(item.respondCommand)}`, commandPriority: 15 });
				// Where to look already says why this cannot be answered from here.
				if (item.whereToLook) return row("!", "warning", text, { command: `Respond: ${clean(item.whereToLook)}`, commandPriority: 15 });
				return row("!", "warning", item.reason ? `${text} — ${reason}` : text);
			}
			if (item.requestState === "awaiting_consumption") {
				const who = item.nodeId ? `${clean(item.nodeId)}: ` : "";
				return row("!", "warning", `Direction request (awaiting_consumption) — ${who}${reason || "answer recorded, not yet consumed"}${where}`, { priority: 15 });
			}
			return row("!", "warning", `Direction request (${clean(item.requestState ?? "awaiting_answer")})`);
		}
		case "needs_you": {
			const who = item.nodeId ? `${clean(item.nodeId)} needs you` : "Needs you";
			return row("!", "warning", `${who}${reason ? `: ${reason}` : ""} (no pending request)${where}`, { priority: 8 });
		}
		case "proposal":
			return row("!", "warning", "Constraint proposal awaiting review");
		case "failed_run":
			return caused("✗", "error", `Failed run${ref ? `: ${ref}` : ""}`, " — ");
		case "result":
			return row(item.outcome === "failed" ? "✗" : "◐", item.outcome === "failed" ? "error" : "warning", `Recent ${clean(item.outcome ?? "result")}${ref ? `: ${ref}` : ""}`);
		case "pending_restart": {
			const seq = item.restartSeq != null && item.maxRestarts != null ? ` ${item.restartSeq}/${item.maxRestarts}` : "";
			const left = item.remainingRestarts != null ? ` (${item.remainingRestarts} left)` : "";
			return caused("↻", "warning", `Pending restart${seq}${left}${item.stopped ? " [stopped]" : ""}`, ": ");
		}
		case "restart_skipped":
			return caused("↷", "warning", "Restart skipped", ": ");
		case "restart_exhausted": {
			const used = item.usedRestarts != null && item.maxRestarts != null ? ` (${item.usedRestarts}/${item.maxRestarts})` : "";
			return caused("✗", "error", `Restart limit exhausted${used}`, ": ");
		}
		case "previous_report_unavailable":
			return caused("!", "warning", "Previous run report unavailable", ": ");
		case "uncertain":
			return { glyph: "!", tone: "error", text: "Unconfirmed evidence", priority: 19, commandPriority: 8 };
		default:
			return row("!", "warning", `${clean(item.source)}${reason ? `: ${reason}` : ""}`);
	}
}

/** A settled failed run has no retry: say where its record can be read. */
function failureHint(detail: StatusDetailResult, items: StatusAttentionItem[]): string | undefined {
	// Newest last: the run a person is most likely to be asking about.
	const item = items.findLast(entry => (entry.source === "failed_run" || entry.source === "result") && !entry.retryCommand);
	if (!item) return undefined;
	const ref = item.reference ?? item.linkReference;
	if (!ref || !/^[A-Za-z0-9._:-]{1,128}$/u.test(ref)) return `More: pi-factory receipt ${detail.factory.factory_id}`;
	const endOptions = ref.startsWith("-") ? "-- " : "";
	return `More: pi-factory receipt ${endOptions}${detail.factory.factory_id} ${ref}`;
}

function queueRows(detail: StatusDetailResult, verbose: boolean, width: number): Array<{ row: Row; priority: number }> {
	const queue = detail.queue;
	if (!queue) return [{ row: { text: "Queue: unavailable", tone: "warning" }, priority: 5 }];
	const section = formatQueueSection(queue, {
		width,
		maxWaiting: verbose ? Infinity : 3,
		includeClosed: false,
		showFactoryHeader: false,
		shortRef: verbose ? undefined : shortId,
	});
	const out: Array<{ row: Row; priority: number }> = [
		{ row: { text: section.heading, marks: [["Queue", "bold"]] }, priority: 5 },
	];
	for (const [idx, line] of section.tableLines.entries()) {
		out.push({
			row: { text: line, ...(idx === 0 ? { tone: "dim" as Tone } : {}), raw: true },
			priority: 12,
		});
	}
	if (section.moreLine) out.push({ row: { text: section.moreLine, tone: "dim" }, priority: 12 });
	// Keep the Slots: holder line alongside the queue heading when monitor height is short.
	out.push({ row: { text: `  ${section.slotsLine}`, tone: "dim" }, priority: 5 });
	return out;
}

function graphBlock(detail: StatusDetailResult, options: Required<Pick<ViewOptions, "width" | "color" | "verbose">>): Row[] {
	if (!options.verbose && detail.state === "ended" && detail.live && "outcome" in detail.live && detail.live.outcome === "succeeded" && detail.live.settlement === "settled") return [];
	if (detail.graph.evidence !== "available") {
		const label = detail.graph.evidence === "unavailable" ? "evidence unavailable" : "not applicable";
		// "Not applicable" is the normal state between runs and says nothing the badge does not.
		if (detail.graph.evidence !== "unavailable" && !options.verbose) return [];
		return [{ text: `Run graph: ${label} — ${clean(detail.graph.explanation)}`, tone: "dim" }];
	}
	const model = detail.live && liveGraphToViewModel(detail.live);
	if (!model) return [{ text: "Run graph: unavailable", tone: "warning" }];
	const width = Number.isFinite(options.width) ? options.width : DEFAULT_GRAPH_WIDTH;
	const body = renderGraphWithLines({ ...model, maxHeight: Infinity }, width, options.color ? ANSI_THEME : undefined).keptBody;
	const runId = model.runId ? clean(model.runId) : "";
	const id = runId ? options.verbose ? runId : `…${runId.slice(-8)}` : "";
	// A running Run counts finished nodes the way the Factory Viewer does. Afterwards only success is claimed.
	const running = detail.summary?.evidence === "available" ? detail.summary.progress : undefined;
	const total = running?.total ?? detail.nodes.length;
	const done = running?.finished ?? detail.nodes.filter(node => node.status === "succeeded").length;
	const filled = total ? Math.round((done / total) * BAR_WIDTH) : 0;
	const bar = `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`;
	const word = running ? "finished" : "succeeded";
	const head = ["Run", id].filter(Boolean).join("  ");
	// The title stays on one row, so a short pane still has room for the graph under it.
	const progress = !total ? "" : [`${bar} ${done}/${total} nodes ${word}`, `${done}/${total} nodes ${word}`, `${done}/${total} ${word}`]
		.find(text => fits(`${head}  ${text}`, options.width)) ?? `${done}/${total}`;
	const title: Row = {
		text: [head, progress].filter(Boolean).join("  "),
		marks: [["Run", "bold"], [id, "dim"], [bar.slice(0, filled), "success"], [bar.slice(filled), "dim"]],
	};
	return [title, ...body.map((line): Row => ({ text: line.text, raw: true }))];
}

function nodeState(node: LiveGraphNode, needsYou: ReadonlySet<string>): string {
	if (node.parked) return "parked";
	return needsYou.has(node.id) && (node.status === "needs_attention" || node.status === "waiting") ? "needs you" : node.status;
}

function nodePriority(node: LiveGraphNode): number {
	const status = node.parked ? "parked" : node.status;
	if (status === "failed" || status === "needs_attention") return 0;
	if (status === "running") return 1;
	if (status === "parked") return 2;
	return 3;
}

function hasNodeRowDiag(diag: StatusNodeDiagnostic | undefined): boolean {
	return Boolean(diag?.failure || diag?.recorded_error || diag?.disposition_reason || (diag?.evidence_damage && diag.evidence_damage.scope !== "shared"));
}

function nodeRowPrintsReason(
	node: LiveGraphNode,
	verbose: boolean,
	explained: ReadonlySet<string>,
	diag: StatusNodeDiagnostic | undefined,
): boolean {
	if (hasNodeRowDiag(diag)) return false;
	if (diag?.evidence_damage?.scope === "shared") return false;
	if (!node.reason) return false;
	return verbose || (node.status !== "running" && !node.parked && !explained.has(node.id));
}

/** The graph already shows every node, so only those with something to say get a line. */
function nodeRow(node: LiveGraphNode, needsYou: ReadonlySet<string>, verbose: boolean, explained: ReadonlySet<string>, diag?: StatusNodeDiagnostic): Row {
	const state = nodeState(node, needsYou);
	const tone: Tone = state === "needs you" ? "warning" : NODE_TONE[node.parked ? "parked" : node.status] ?? "error";
	const name = clean(node.id);
	const diagParts: string[] = [];
	if (diag?.recorded_error) {
		const errText = clean(diag.recorded_error.message);
		const dispText = diag.disposition_reason ? clean(diag.disposition_reason) : "";
		if (dispText) {
			if (diagnosticContains(dispText, errText)) {
				diagParts.push(`${dispText} (recorded error, unconfirmed)`);
			} else if (diagnosticContains(errText, dispText)) {
				diagParts.push(`${errText} (recorded error, unconfirmed)`);
			} else {
				diagParts.push(dispText, `${errText} (recorded error, unconfirmed)`);
			}
		} else {
			diagParts.push(`${errText} (recorded error, unconfirmed)`);
		}
	} else if (diag?.disposition_reason) {
		diagParts.push(clean(diag.disposition_reason));
	}
	if (diag?.evidence_damage && diag.evidence_damage.scope !== "shared") {
		diagParts.push(`Damaged evidence: ${clean(diag.evidence_damage.detail)}`);
	}
	const excerpt = (value: string) => clean(verbose || Array.from(value).length <= 160 ? value : `${Array.from(value).slice(0, 160).join("")}…`);
	const failure = diag?.failure;
	const providerError = diag?.provider_error ?? failure?.provider_error;
	const lastResponse = diag?.last_response ?? failure?.last_response;
	// Say the headline once. A last response only stands for it when it is the headline, not when it merely quotes it.
	const said = (headline: string) => [diag?.recorded_error?.message, diag?.disposition_reason, providerError]
		.some(value => value && (diagnosticContains(value, headline) || diagnosticContains(headline, value)))
		|| Boolean(lastResponse && (lastResponse === headline || (headline.endsWith("…") && lastResponse.startsWith(headline.slice(0, -1)))));
	if (failure?.summary && !said(failure.summary)) {
		diagParts.push(excerpt(failure.summary));
	}
	for (const [label, value] of [["Detail", failure?.detail], ["Delegate error", failure?.error_class], ["Provider error", providerError], ["Last response", lastResponse]] as const) {
		if (value) diagParts.push(`${label}: ${excerpt(value)}`);
	}
	const diagText = diagParts.join("; ");
	const sharedDamageOnly = !diagText && diag?.evidence_damage?.scope === "shared";
	let detail: string;
	if (verbose) {
		const rawLine = formatNodeLine(node, needsYou).trim().slice(name.length).trim().slice(state.length);
		if (diagText) {
			const reasonSuffix = node.reason ? ` — ${clean(node.reason)}` : "";
			const metaOnly = reasonSuffix && rawLine.endsWith(reasonSuffix) ? rawLine.slice(0, -reasonSuffix.length) : rawLine;
			detail = `${metaOnly} — ${diagText}`;
		} else if (sharedDamageOnly) {
			const reasonSuffix = node.reason ? ` — ${clean(node.reason)}` : "";
			detail = reasonSuffix && rawLine.endsWith(reasonSuffix) ? rawLine.slice(0, -reasonSuffix.length) : rawLine;
		} else {
			detail = rawLine;
		}
	} else {
		const loop = node.current_attempt.loop;
		const ladder = node.ladder;
		const facts = [
			...(loop ? [`loop ${loop.attempt}/${loop.max_attempts}${loop.last_verdict ? ` (${clean(loop.last_verdict)})` : ""}`] : []),
			...(ladder ? [`rung ${ladder.rung}/${ladder.total_rungs}, try ${ladder.try_in_rung}/${ladder.rung_tries}`] : []),
		];
		// A cause already given under "Action needed" is not repeated.
		const why = diagText
			? ` — ${diagText}`
			: sharedDamageOnly
				? ""
				: node.status !== "running" && !node.parked && node.reason && !explained.has(node.id) ? ` — ${clean(node.reason)}` : "";
		detail = `${facts.length ? ` · ${facts.join(" · ")}` : ""}${why}`;
	}
	return { text: `  ↳ ${state}: ${name}${detail}`, marks: [[`${state}:`, tone]] };
}

/** Nodes blocked only because an earlier one stopped share one line naming where the stop began. */
function blockedRow(detail: StatusDetailResult, needsYou: ReadonlySet<string>): { row?: Row; ids: Set<string> } {
	const edges = detail.graph.evidence === "available" ? detail.graph.edges : [];
	const status = new Map(detail.nodes.map(node => [node.id, node.status]));
	const stopped = new Set(["partial", "failed", "blocked", "cancelled"]);
	const held = detail.nodes.filter(node => node.status === "blocked" && !node.parked && !needsYou.has(node.id) && !hasNodeRowDiag(detail.node_diagnostics?.[node.id])
		&& edges.some(edge => edge.to === node.id && stopped.has(status.get(edge.from) ?? "")));
	const ids = new Set<string>(held.map(node => node.id));
	if (held.length === 0) return { ids };
	const causes = [...new Set(edges.filter(edge => ids.has(edge.to) && !ids.has(edge.from) && stopped.has(status.get(edge.from) ?? "")).map(edge => clean(edge.from)))];
	const text = `  ↳ blocked: ${held.map(node => clean(node.id)).join(", ")}${causes.length ? ` (held up by ${causes.join(", ")})` : ""}`;
	return { ids, row: { text, marks: [["blocked:", "warning"]] } };
}

type Add = (rows: Row[], priority: number, minimum?: number, prose?: boolean) => void;

/** One pending Direction request: the question, why it was asked, what can be answered and how. */
function addRequest(detail: StatusDetailResult, request: StatusPendingRequest, item: StatusAttentionItem | undefined, verbose: boolean, add: Add): void {
	const question = clean(request.question);
	const view = item ? attentionText(item, verbose) : undefined;
	const headline = view?.text ?? `${clean(request.node_id)} needs you: ${question}`;
	add([{ text: `  ! ${headline}`, marks: [["!", "warning"]] }], 8);
	if (!headline.includes(question)) add([{ text: `    Question: ${question}` }], 11);
	// A used-up ladder or loop reports every try. The node's own cause is the part to act on.
	const nodeReason = request.exhaustion ? detail.nodes.find(node => node.id === request.node_id)?.reason : undefined;
	const why = nodeReason || request.reason;
	if (why) add([{ text: `    Why: ${clean(why)}`, marks: [["Why:", "dim"]] }], 17);
	if (!request.exhaustion) {
		for (const evidence of request.evidence) add([{ text: `    Evidence: ${clean(evidence)}`, marks: [["Evidence:", "dim"]] }], 22);
	}
	const width = Math.max(0, ...request.choices.map(choice => clean(choice.choice_id).length));
	for (const choice of request.choices) {
		const id = clean(choice.choice_id);
		const route = choice.route ? ` → ${choice.route}` : "";
		const brief = request.exhaustion && id === "retry" ? " (add --file <brief>)" : "";
		add([{ text: `      ${id.padEnd(width)}  ${clean(choice.label)}${route}${brief}`, marks: [[id, "accent"]] }], 16);
	}
	if (request.recommendation) {
		const because = request.recommendation.rationale ? ` — ${clean(request.recommendation.rationale)}` : "";
		add([{ text: `    Recommended: ${clean(request.recommendation.choice_id)}${because}` }], 17);
	}
	// Read after the choices it takes; admitted ahead of them when a pane is short.
	if (view?.command) add([{ text: `    ${view.command}${item!.respondCommand ? " <choice>" : ""}`, tone: "accent" }], view.commandPriority, 1, false);
	if (!verbose) return;
	add([{ text: `    Request: ${clean(request.node_id)} · ${clean(request.request_id)}`, tone: "dim" }], 22);
	if (request.exhaustion) {
		if (request.reason && request.reason !== why) add([{ text: `    Request reason: ${clean(request.reason)}` }], 22);
		for (const evidence of request.evidence) {
			// The ladder summary reads as one line per rung.
			const rungs = /^Rungs: (.*)$/su.exec(evidence)?.[1];
			if (rungs) add([{ text: "    Model ladder:" }, ...rungs.split("; ").map(rung => ({ text: `      ${clean(rung)}`, tone: "dim" as Tone }))], 22);
			else add([{ text: `    Evidence: ${clean(evidence)}` }], 22);
		}
		add([{ text: `    Exhaustion: ${request.exhaustion.on_exhausted} · ${JSON.stringify(request.exhaustion.blocked_by)}`, tone: "dim" }], 22);
	}
}

/** Sections in reading order; a section's blocks are separated from the previous section by a blank line. */
function detailSections(detail: StatusDetailResult, options: Required<Pick<ViewOptions, "width" | "color" | "verbose">> & ViewOptions): Block[][] {
	const f = detail.factory;
	const sections: Block[][] = [];
	let blocks: Block[] = [];
	const add = (rows: Row[], priority: number, minimum = 1, prose = rows.length === 1) => {
		if (rows.length) blocks.push({ rows, priority, minimum, prose });
	};
	const section = () => {
		if (blocks.length) sections.push(blocks);
		blocks = [];
	};
	const { verbose } = options;

	// The header wraps on a narrow pane, and its state must not be lost.
	const header = wrapRows([headerRow(detail)], options.width);
	add(header, 1, header.length, false);
	if (verbose) add([{ text: `Factory ID: ${f.factory_id}`, tone: "dim" }], 30);
	const nextAction = detail.next_action;
	const cancelLine = nextAction ? cancelRequestedLine(nextAction) : undefined;
	const unknownInHeader = Boolean(nextAction && nextAction.kind === "unknown");
	if (detail.daemon) {
		add([daemonRow(detail.daemon)], 0);
		if (unknownInHeader && nextAction) {
			if (cancelLine) {
				add([{ text: cancelLine, tone: "warning" }], 10, 0, false);
			}
			add([{ text: clean(nextAction.reason), tone: "warning" }], 10, 0, false);
		}
		if (!detail.daemon.running && !f.managed_by_run && options.daemonStartAdvice) {
			add(options.daemonStartAdvice.split("\n").map(text => ({ text })), 25);
		} else if (unknownInHeader && nextAction?.daemon_state === "down" && !f.managed_by_run) {
			add([{ text: "To start it: pi-factory serve" }], 25, 0, false);
		}
	} else if (unknownInHeader && nextAction) {
		if (cancelLine) add([{ text: cancelLine, tone: "warning" }], 10, 0, false);
		add([{ text: clean(nextAction.reason), tone: "warning" }], 10, 0, false);
	}
	for (const text of [...formatTakeoverFailureLines(detail.daemon, f.factory_id), ...formatAdvanceErrorLines(detail.daemon, f.factory_id)]) {
		add([{ text: text.trim(), tone: "error" }], 7);
	}
	add([lastRunRow(detail, verbose)], 3);
	// The reason only repeats the badge of a running run, and gives way to a question waiting for an answer.
	const asking = detail.needs_you && detail.pending_requests.length > 0;
	if (verbose || (detail.state !== "running" && !asking)) add([{ text: `Reason: ${clean(detail.reason)}`, tone: "dim" }], 18);
	section();

	const needsYou = new Set(detail.needs_you_items.flatMap(item => item.node_id ? [item.node_id] : []));
	const held = verbose ? { ids: new Set<string>(), row: undefined } : blockedRow(detail, needsYou);
	const nodeDiagnostics = detail.node_diagnostics;
	const nodes = detail.nodes
		.filter(node => !held.ids.has(node.id))
		.filter(node => verbose || node.parked || !["succeeded", "pending", "waiting", "skipped"].includes(node.status) || needsYou.has(node.id) || hasNodeRowDiag(nodeDiagnostics?.[node.id]))
		.sort((left, right) => {
			const leftDiag = hasNodeRowDiag(nodeDiagnostics?.[left.id]) ? 0 : 1;
			const rightDiag = hasNodeRowDiag(nodeDiagnostics?.[right.id]) ? 0 : 1;
			return leftDiag - rightDiag || nodePriority(left) - nodePriority(right);
		});
	const shownNodeIds = new Set(nodes.map(node => node.id));
	const explained = new Set(detail.pending_requests.filter(request => request.exhaustion).map(request => request.node_id));
	const nodeErrorsSet = new Set(detail.node_errors);
	const suppressedUncertainty = new Set<string>();
	const sharedDamageDetails: string[] = [];
	const seenSharedDamage = new Set<string>();
	if (nodeDiagnostics) {
		for (const [nodeId, diag] of Object.entries(nodeDiagnostics)) {
			if (diag.evidence_damage?.scope === "shared") {
				const detailText = clean(diag.evidence_damage.detail);
				if (detailText && !seenSharedDamage.has(detailText)) {
					seenSharedDamage.add(detailText);
					sharedDamageDetails.push(detailText);
				}
				if (diag.uncertainty_entry !== undefined && !diag.recorded_error && !diag.disposition_reason) {
					suppressedUncertainty.add(diag.uncertainty_entry);
				}
			}
			if (shownNodeIds.has(nodeId) && hasNodeRowDiag(diag) && diag.uncertainty_entry !== undefined) {
				suppressedUncertainty.add(diag.uncertainty_entry);
			}
		}
	}
	for (const node of nodes) {
		const diag = nodeDiagnostics?.[node.id];
		if (nodeRowPrintsReason(node, verbose, explained, diag)) {
			const entry = `Node ${node.id}: ${node.reason}`;
			if (nodeErrorsSet.has(entry)) suppressedUncertainty.add(entry);
		}
	}

	const damaged = detail.damaged || detail.evidence === "unavailable" || detail.uncertain || detail.uncertainty.length > 0;
	if (damaged) add([{ text: detail.damaged ? "Evidence: damaged/uncertain" : "Evidence: uncertain", tone: "error" }], 9);
	for (const shared of sharedDamageDetails) add([{ text: `  Damaged evidence: ${shared}` }], 9);
	for (const reason of detail.uncertainty) {
		if (suppressedUncertainty.has(reason)) continue;
		add([{ text: `  Uncertainty: ${clean(reason)}` }], 21);
	}
	section();

	const attention = detail.attention && detail.attention.readable && !detail.attention.deleted ? detail.attention : undefined;
	const items = attention?.items ?? [];
	const suppressedRetryCommand = nextAction?.kind === "retry" ? nextAction.command : undefined;
	const addItem = (item: StatusAttentionItem) => {
		const view = attentionText(item, verbose);
		const suppressCommand = Boolean(suppressedRetryCommand && item.retryCommand === suppressedRetryCommand);
		add([{ text: `  ${view.glyph} ${view.text}`, marks: [[view.glyph, view.tone]] }], view.priority);
		if (view.command && !suppressCommand) add([{ text: `      ${view.command}`, tone: "accent" }], view.commandPriority, 1, false);
		if (view.cause) add([{ text: `      ${view.cause}` }], view.priority);
	};

	const asked = new Set(detail.pending_requests.map(request => request.request_id));
	const act = items.filter(item => isActNow(item) && !(item.requestId && asked.has(item.requestId)));
	const retryAlreadyInAct = Boolean(suppressedRetryCommand && act.some(item => item.retryCommand === suppressedRetryCommand));
	const hasSeparateNextAction = Boolean(nextAction && nextAction.kind !== "respond" && nextAction.kind !== "unknown" && !retryAlreadyInAct);
	const actions = detail.pending_requests.length + act.length + (hasSeparateNextAction ? 1 : 0);
	if (actions > 0) {
		add([{ text: `Action needed (${actions})`, marks: [[`Action needed (${actions})`, "warning"]] }], 6);
		// Always show a known cancel request and its time before any recommendation.
		if (cancelLine && !unknownInHeader) {
			add([{ text: `  ! ${cancelLine}`, marks: [["!", "warning"]] }], 6, 1, false);
		}
		if (nextAction && nextAction.kind !== "respond" && nextAction.kind !== "unknown") {
			if (nextAction.kind === "clear" && nextAction.command) {
				const reminder = clean(nextAction.safety_reminder ?? CLEAR_SAFETY_REMINDER);
				if (nextAction.reason) add([{ text: `  ! ${clean(nextAction.reason)}`, marks: [["!", "warning"]] }], 8);
				const clearRows = wrapRows([
					{ text: `      Clear: ${clean(nextAction.command)}`, tone: "accent" },
					{ text: `      ${reminder}`, tone: "warning" },
				], options.width);
				blocks.push({ rows: clearRows, priority: 6, minimum: clearRows.length, prose: false, atomic: true });
			} else if (nextAction.command) {
				const label = actionCommandLabel(nextAction.kind);
				const reasonRows: Row[] = nextAction.reason ? [{ text: `  ! ${clean(nextAction.reason)}`, marks: [["!", "warning"]] }] : [];
				if (nextAction.kind !== "retry") add(reasonRows, 8);
				const cmdRows = wrapRows([{ text: `      ${label}: ${clean(nextAction.command)}`, tone: "accent" }], options.width);
				add(cmdRows, 6, cmdRows.length, false);
				if (nextAction.kind === "retry") add(reasonRows, 8);
			} else {
				add([{ text: `  ! Waiting: ${clean(nextAction.reason)}`, marks: [["!", "warning"]] }], 8);
			}
		}
		for (const request of detail.pending_requests) {
			addRequest(detail, request, items.find(item => item.source === "request" && item.requestId === request.request_id), verbose, add);
		}
		for (const item of act) addItem(item);
	}
	section();

	const graph = graphBlock(detail, options);
	add(graph, 13, Math.min(3, graph.length), graph.length === 1);
	for (const [index, node] of nodes.entries()) {
		const diag = nodeDiagnostics?.[node.id];
		add([nodeRow(node, needsYou, verbose, explained, diag)], index === 0 || hasNodeRowDiag(diag) ? 4 : 14);
	}
	if (held.row) add([held.row], 14);
	section();

	for (const entry of queueRows(detail, verbose, options.width)) {
		if (entry.priority === 5) add([entry.row], 5, 1, false);
		else add([entry.row], entry.priority, 0, false);
	}
	section();

	const later = items.filter(item => !isActNow(item));
	const hidden = attention ? Math.max(0, attention.total - items.length) : 0;
	if (later.length + hidden > 0) {
		add([{ text: `Attention (${later.length + hidden})`, marks: [[`Attention (${later.length + hidden})`, "error"]] }], 8);
		for (const item of later) addItem(item);
		if (hidden > 0) add([{ text: `  …and ${hidden} more item(s)`, tone: "dim" }], 19);
	}
	const hint = failureHint(detail, later);
	if (hint) add([{ text: `  ${hint}`, tone: "dim" }], 20);
	if (!attention && !detail.attention?.deleted) add([{ text: "Attention: unknown", tone: "warning" }], 8);
	// Say all is well only when the evidence can support it.
	else if (attention && attention.total === 0 && !damaged && !detail.needs_you && !detail.next_action) add([{ text: "✓ Nothing needs attention", marks: [["✓", "success"]] }], 23);
	section();
	return sections;
}

function wrapRows(rows: Row[], width: number): Row[] {
	return rows.flatMap(row => row.raw || !Number.isFinite(width) ? [row] : wrapText(row.text, width).map(text => ({ ...row, text })));
}

function paintRows(rows: Row[], color: boolean): string {
	return rows.map(row => paintRow(row, color)).join("\n");
}

function resolved(options: ViewOptions): Required<Pick<ViewOptions, "width" | "color" | "verbose">> & ViewOptions {
	return { ...options, width: options.width ?? Infinity, color: options.color ?? false, verbose: options.verbose ?? false };
}

export function formatStatusDetail(detail: StatusDetailResult, options: ViewOptions = {}): string {
	const view = resolved(options);
	const rows = detailSections(detail, view).flatMap((blocks, index) => [
		...(index > 0 ? [{ text: "" }] : []),
		// The queue table keeps its columns: wrapping would break them.
		...blocks.flatMap(block => block.rows[0]?.text === "Queue:" || view.verbose && block.priority === 12 ? block.rows : wrapRows(block.rows, view.width)),
	]);
	return paintRows(rows, view.color);
}

/** The detail view for a pane: everything if it fits, otherwise the most important blocks that do. */
export function monitorDetail(detail: StatusDetailResult, options: ViewOptions & { width: number }, height: number): string[] {
	const view = resolved({ ...options, verbose: false });
	const { width, color } = view;
	const sections = detailSections(detail, view).map(blocks => blocks.map(block => ({ ...block, rows: wrapRows(block.rows, width), shown: 0 })));
	const blocks = sections.flat();
	const full = sections.flatMap((section, index) => [...(index > 0 ? [{ text: "" }] : []), ...section.flatMap(block => block.rows)]);
	// In a collapsed pane, liveness comes first; never slice an atomic block (clear + safety reminder).
	if (height <= COLLAPSED_ROWS) {
		const picked: Row[] = [];
		for (const block of [...blocks].sort((a, b) => a.priority - b.priority)) {
			if (picked.length >= height) break;
			if (block.atomic) {
				if (block.rows.length <= height - picked.length) picked.push(...block.rows);
				continue;
			}
			const take = Math.min(block.rows.length, height - picked.length);
			picked.push(...block.rows.slice(0, take));
			if (picked.length >= height) break;
		}
		return picked.map(row => paintRow({ ...row, text: fitLine(row.text, width) }, color));
	}
	// One row of the pane belongs to the monitor banner.
	const budget = height - 1;
	if (full.length <= budget) return full.map(row => paintRow(row, color));
	const compact = blocks.flatMap(block => block.rows);
	if (compact.length <= budget) return compact.map(row => paintRow(row, color));
	let remaining = Math.max(0, budget - 1);
	const ordered = [...blocks].sort((a, b) => a.priority - b.priority);
	for (const block of ordered) {
		if (block.minimum > remaining) continue;
		block.shown = block.minimum;
		remaining -= block.minimum;
	}
	for (const block of ordered) {
		if (!block.shown) continue;
		const extra = Math.min(remaining, block.rows.length - block.shown);
		block.shown += extra;
		remaining -= extra;
	}
	for (const block of ordered) {
		if (block.minimum !== 0 || block.shown || block.rows.length > remaining) continue;
		block.shown = block.rows.length;
		remaining -= block.rows.length;
	}
	const visible = blocks.flatMap(({ rows, shown, prose }) => {
		const selected = rows.slice(0, shown);
		const last = selected.at(-1);
		if (prose && last && shown < rows.length) selected[shown - 1] = { ...last, text: fitLine(`${last.text} …`, width) };
		return selected;
	});
	return [...visible.map(row => paintRow(row, color)), fitLine("… output truncated; use status …", width)];
}

interface ListEntry {
	glyph: string;
	tone: Tone;
	name: string;
	id: string;
	version: string;
	/** Short state for the identity line of a narrow pane. */
	state: string;
	/** Facts after the name, in reading order. */
	facts: string[];
	note: string;
	nextAction?: StatusNextAction;
	priority: number;
}

function damagedEntry(row: StatusDamagedRow): ListEntry {
	return { glyph: "!", tone: "error", name: clean(row.name), id: row.factory_id, version: clean(row.current_version), state: "damaged", facts: ["damaged/uncertain"], note: clean(row.explanation), priority: 0 };
}

function deletedEntry(row: StatusDeletedRow): ListEntry {
	const when = row.deletion?.deleted_at ? ` at ${clean(row.deletion.deleted_at)}` : "";
	return { glyph: "⊗", tone: "dim", name: clean(row.name), id: row.factory_id, version: clean(row.current_version), state: "deleted", facts: [`deleted${when}`], note: "", priority: 3 };
}

function factoryEntry(row: StatusFactoryRow, refused: boolean, advancePhase: DaemonAdvanceErrorPhase | undefined): ListEntry {
	const summary = row.summary.evidence === "available" ? row.summary : undefined;
	const uncertain = row.uncertain || Boolean(row.control_error) || !summary;
	const failed = summary?.state === "ended" && summary.outcome === "failed";
	const attention = summary?.attention_count ?? 0;
	const action = row.next_action;
	const problem = uncertain || refused || Boolean(advancePhase) || row.needs_you || Boolean(action) || attention > 0 || failed;
	const label = formatFactoryStateLabel({ ...row, needs_you: false, uncertain: false });
	const marker = refused ? "[takeover refused]" : advancePhase ? formatAdvanceErrorMarker(advancePhase) : "";
	const [glyph, tone]: [string, Tone] = uncertain ? ["!", "error"]
		: row.needs_you || marker || action ? ["!", "warning"]
			: stateMark(summary.state, summary.state === "ended" ? summary.outcome : undefined);
	const facts = [
		label,
		...(row.needs_you ? ["needs you"] : []),
		...(uncertain && label !== "uncertain" ? ["uncertain"] : []),
		...(marker ? [marker] : []),
		...(row.stopped === true ? ["stopped"] : []),
		...(row.control_error ? ["control uncertain"] : row.management !== "managed" ? [row.management ?? "management unknown"] : []),
		...(summary && summary.state !== "ended" && row.last_run ? [`last ${formatLastRunShortWord(row.last_run)}`] : []),
		...(!summary ? ["queue ?", "attention ?"] : [
			...(summary.queue_depth > 0 ? [`${summary.queue_depth} queued`] : []),
			...(attention > 0 ? [`${attention} attention`] : []),
		]),
	];
	const reason = row.uncertainty.length > 0 ? row.uncertainty.join("; ")
		: !summary && row.summary.evidence === "unavailable" ? row.summary.explanation
			: row.needs_you_reason ?? summary?.reason ?? "";
	const target = /^[A-Za-z0-9._:-]{1,128}$/u.test(row.name) ? row.name : row.factory_id;
	const next = attention > 0 ? `see pi-factory status ${target}` : "";
	const note = row.failure_cause ? clean(row.failure_cause) : action ? "" : (problem ? clean(reason || next) : "");
	// A narrow pane keeps as much of the name as it can, so the state there is the shortest form.
	const ended = summary?.state === "ended" ? formatFactoryEndedWord(row) : null;
	const state = marker || (uncertain ? "uncertain" : row.needs_you ? "needs you" : ended ? `ended/${ended}` : label);
	return {
		glyph, tone, name: clean(row.name), id: row.factory_id, version: clean(row.current_version), state, facts, note,
		...(action ? { nextAction: action } : {}),
		priority: uncertain || (action?.command) ? 0 : problem ? 1 : 2,
	};
}

function actionListRows(action: StatusNextAction, width: number, hasHeaderStartAdvice: boolean): ListRow[] {
	const rows: ListRow[] = [];
	const cancelLine = cancelRequestedLine(action);
	if (cancelLine) {
		rows.push(...wrapRows([{ text: `    ${cancelLine}`, tone: "warning" }], width));
	}
	if (action.kind === "clear" && action.command) {
		const reminder = clean(action.safety_reminder ?? CLEAR_SAFETY_REMINDER);
		const pair = wrapRows([
			{ text: `    Clear: ${clean(action.command)}`, tone: "accent" },
			{ text: `    ${reminder}`, tone: "warning" },
		], width);
		for (let i = 0; i < pair.length; i++) {
			rows.push({ ...pair[i]!, ...(i < pair.length - 1 ? { keepWithNext: true } : {}) });
		}
	} else if (action.command) {
		const label = actionCommandLabel(action.kind);
		const extra = action.kind === "respond" ? " <choice>" : "";
		rows.push(...wrapRows([{ text: `    ${label}: ${clean(action.command)}${extra}`, tone: "accent" }], width));
	} else if (action.kind === "wait") {
		rows.push(...wrapRows([{ text: `    Waiting: ${clean(action.reason)}`, tone: "dim" }], width));
	} else {
		const suffix = action.daemon_state === "down" && !hasHeaderStartAdvice ? " (start it with pi-factory serve)" : "";
		rows.push(...wrapRows([{ text: `    ${clean(action.reason)}${suffix}`, tone: "dim" }], width));
	}
	return rows;
}

/** One line for a healthy factory, a second one only when it has a problem or next action to explain. */
function entryRows(entry: ListEntry, width: number, showId: boolean, hasHeaderStartAdvice: boolean): ListRow[] {
	const id = showId ? ` (${entry.id})` : "";
	const marks: Array<[string, Tone]> = [[entry.glyph, entry.tone], [entry.name, "bold"]];
	const oneLine = `${entry.glyph} ${entry.name}${id} ${entry.version}  ${entry.facts.join(" · ")}`;
	const appendExtras = (rows: ListRow[]): ListRow[] => {
		if (entry.nextAction) rows = [...rows, ...actionListRows(entry.nextAction, width, hasHeaderStartAdvice)];
		return entry.note
			? [...rows, { text: fitLine(`    ${entry.note}`, width), tone: "dim" as Tone }]
			: rows;
	};
	if (fits(oneLine, width)) return appendExtras([{ text: oneLine, marks }]);
	const suffix = ` · ${entry.state}`;
	const nameWidth = width - 2 - cellWidth(suffix);
	const identity = nameWidth < Math.min(8, Math.floor(width / 3))
		? fitLine(`${entry.glyph} ${entry.state} · ${entry.name}`, width)
		: `${entry.glyph} ${fitLine(entry.name, nameWidth)}${suffix}`;
	const packed: string[] = [];
	// "ended/failed" on the identity line has already said "ended (failed)".
	const said = [entry.state, entry.state.replace(/^ended\/(.+)$/u, "ended ($1)")];
	for (const fact of [entry.version, ...entry.facts.filter(fact => !said.includes(fact)), ...(showId ? [entry.id] : [])]) {
		const last = packed.at(-1);
		if (last && fits(`${last} · ${fact}`, width)) packed[packed.length - 1] = `${last} · ${fact}`;
		else packed.push(fitLine(`    ${fact}`, width));
	}
	return appendExtras([{ text: identity, marks: [[entry.glyph, entry.tone]] }, ...packed.map(text => ({ text, tone: "dim" as Tone }))]);
}

function listParts(result: StatusListResult, options: ViewOptions & { all?: boolean }) {
	const view = resolved(options);
	const refused = takeoverRefusedFactoryIds(result.daemon);
	const phases = advanceErrorPhasesByFactoryId(result.daemon);
	const hasHeaderStartAdvice = Boolean(result.daemon && !result.daemon.running && options.daemonStartAdvice);
	const entries = [
		...result.damaged.map(damagedEntry),
		...result.factories.map(row => factoryEntry(row, refused.has(row.factory_id), phases.get(row.factory_id))),
		...(options.all ? result.deleted.map(deletedEntry) : []),
	].sort((left, right) => left.priority - right.priority);
	const names = entries.map(entry => entry.name);
	const isDuplicate = (entry: ListEntry) => view.verbose || names.indexOf(entry.name) !== names.lastIndexOf(entry.name);
	const actionEntries = entries.filter(entry => Boolean(entry.nextAction && entry.nextAction.kind !== "unknown"));
	const otherEntries = entries.filter(entry => !entry.nextAction || entry.nextAction.kind === "unknown");
	const actionGroups = actionEntries.map(entry => entryRows(entry, view.width, isDuplicate(entry), hasHeaderStartAdvice));
	const otherGroups = otherEntries.map(entry => entryRows(entry, view.width, isDuplicate(entry), hasHeaderStartAdvice));
	const groups = [...actionGroups, ...otherGroups];
	const notices: Row[] = [...formatTakeoverFailureLines(result.daemon), ...formatAdvanceErrorLines(result.daemon)]
		.map(text => ({ text: text.trim(), tone: "error" }));
	const empty = result.deleted.length > 0
		? `No active factories published (${result.deleted.length} deleted; pass --all to show).`
		: "No factories published.";
	return { view, groups, actionGroups, otherGroups, notices, empty };
}

export function formatStatusList(result: StatusListResult, options: ViewOptions & { all?: boolean } = {}): string {
	const { view, actionGroups, otherGroups, notices, empty } = listParts(result, options);
	// A run needs no daemon. Keep the advice only while some other managed factory could still use one.
	const daemonUnneeded = result.factories.some(row => row.managed_by_run)
		&& result.factories.every(row => row.managed_by_run || row.management !== "managed");
	const header: Row[] = result.daemon
		? [
			daemonRow(result.daemon),
			...(!result.daemon.running && !daemonUnneeded && options.daemonStartAdvice ? options.daemonStartAdvice.split("\n").map(text => ({ text })) : []),
			...notices,
		]
		: [];
	const body: Row[] = actionGroups.length + otherGroups.length > 0
		? [
			...(actionGroups.length > 0
				? [
					{ text: `Action needed (${actionGroups.length})`, marks: [[`Action needed (${actionGroups.length})`, "warning"]] } satisfies Row,
					...actionGroups.flat(),
					...(otherGroups.length > 0 ? [{ text: "" }] : []),
				]
				: []),
			...otherGroups.flat(),
		]
		: [{ text: empty }];
	return paintRows([...wrapRows(header, view.width), ...(header.length ? [{ text: "" }] : []), ...body], view.color);
}

export function monitorDaemonLine(daemon: DaemonStatusInfo | undefined, width: number): string {
	if (!daemon) return "Daemon: unknown";
	const core = daemon.running ? "Daemon: running" : "Daemon: down";
	const fitted = fitLine(formatDaemonStatusLine(daemon), width);
	if (fitted.startsWith(core)) return fitted;
	if (core.length <= width) return core;
	return daemon.running ? "Running" : "Down";
}

function takeSafeListRows(group: readonly ListRow[], maxRows: number): ListRow[] {
	const out: ListRow[] = [];
	for (let i = 0; i < group.length; i++) {
		const row = group[i]!;
		if (row.keepWithNext) {
			let spanEnd = i + 1;
			while (spanEnd < group.length && group[spanEnd - 1]!.keepWithNext) spanEnd++;
			if (spanEnd - i > maxRows - out.length) break;
			out.push(...group.slice(i, spanEnd));
			i = spanEnd - 1;
		} else {
			if (out.length >= maxRows) break;
			out.push(row);
		}
	}
	return out;
}

export function monitorList(result: StatusListResult, options: ViewOptions & { width: number; all?: boolean }, height: number): string[] {
	const { view, groups, actionGroups, otherGroups, notices, empty } = listParts(result, { ...options, verbose: false });
	const { width, color } = view;
	const daemon: Row = { text: monitorDaemonLine(result.daemon, width), tone: result.daemon?.running ? "dim" : "warning" };
	const paintAll = (rows: Row[]) => rows.map(row => paintRow({ ...row, text: row.raw ? row.text : fitLine(row.text, width) }, color));
	const wrapped = wrapRows(notices, width);
	if (height <= COLLAPSED_ROWS) {
		const summary = groups.length > 1 ? { text: `${groups.length} factories; use status` } : groups[0]?.[0] ?? { text: empty };
		const extraCandidates = groups.length > 1 ? (groups[0]?.[0] ? [groups[0][0]] : []) : [...wrapped.slice(0, 1), ...(groups[0] ? takeSafeListRows(groups[0].slice(1), 1) : [])];
		return paintAll([daemon, summary, ...extraCandidates].slice(0, height));
	}
	if (!groups.length) return paintAll([daemon, ...wrapped, { text: empty }]);
	const budget = height - 2;
	const actionHeader: Row[] = actionGroups.length > 0
		? [{ text: `Action needed (${actionGroups.length})`, marks: [[`Action needed (${actionGroups.length})`, "warning"]] }]
		: [];
	const factoryRows: ListRow[] = [
		...actionHeader,
		...actionGroups.flat(),
		...(actionGroups.length > 0 && otherGroups.length > 0 ? [{ text: "" }] : []),
		...otherGroups.flat(),
	];
	if (wrapped.length + factoryRows.length <= budget) {
		const spacer = wrapped.length + factoryRows.length < budget ? [{ text: "" }] : [];
		return paintAll([daemon, ...wrapped, ...spacer, ...factoryRows]);
	}
	// Keep at least one factory identity visible; give notice details space before other fields.
	const room = budget - 1; // Reserve the truncation notice.
	const noticeMinimum = wrapped.length && room > 1 ? 1 : 0;
	const headerRoom = actionGroups.length > 0 && room > noticeMinimum + 1 ? 1 : 0;
	const shown = groups.slice(0, Math.max(0, room - noticeMinimum - headerRoom));
	const noticeCount = Math.min(wrapped.length, Math.max(0, room - shown.length - headerRoom));
	const rows: Row[] = [daemon, ...wrapped.slice(0, noticeCount)];
	let extra = Math.max(0, room - shown.length - noticeCount - headerRoom);
	let emittedActionHeader = false;
	for (let idx = 0; idx < shown.length; idx++) {
		if (headerRoom && !emittedActionHeader && idx < actionGroups.length) {
			rows.push(...actionHeader);
			emittedActionHeader = true;
		}
		const group = shown[idx]!;
		const tail = takeSafeListRows(group.slice(1), extra);
		rows.push(group[0]!, ...tail);
		extra -= tail.length;
	}
	rows.push({ text: shown.length < groups.length ? `+${groups.length - shown.length} more factories; use status` : "… more details in status …", tone: "dim" });
	return paintAll(rows);
}
