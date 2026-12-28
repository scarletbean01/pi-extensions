/**
 * Pure, deterministic graph layout and box-drawing renderer for bootstrap plans and live runs.
 *
 * No filesystem, process, or Pi runtime dependencies: used both by `formatPlan` (dry-run preview
 * without status colours) and by the live orchestrator widget.
 */

export type GraphNodeState =
	| "pending"
	| "waiting"
	| "running"
	| "succeeded"
	| "partial"
	| "failed"
	| "blocked"
	| "skipped"
	| "cancelled"
	| "needs_attention"
	| "parked";

export type GraphEdgeState = "pending" | "fired" | "dead";

export interface GraphLoopInfo {
	attempt: number;
	/** Includes the initial attempt and all allowed revisions for this loop. */
	maxAttempts: number;
	lastVerdict?: string;
}

export interface GraphLadderInfo {
	model: string;
	try: number;
	rungTries: number;
	rung: number;
	totalRungs: number;
	waitingForNextAgent?: boolean;
}

export interface GraphViewNode {
	id: string;
	label?: string;
	inboundEdges: string[];
	state?: GraphNodeState;
	/** Number of currently pending human steering notes for this node. */
	pendingSteering?: number;
	/** Number of durably consumed human steering notes for this node. */
	consumedSteering?: number;
	elapsedMs?: number;
	loop?: GraphLoopInfo;
	ladder?: GraphLadderInfo;
	edgeStates?: Record<string, GraphEdgeState>;
}

export interface GraphViewModel {
	mode?: "plan" | "live";
	runId?: string;
	topology: "chain" | "team" | "graph";
	outcome?: string;
	cleaned?: boolean;
	elapsedMs?: number;
	pendingCount?: number;
	errorCount?: number;
	maxHeight?: number;
	/** Optional compact fallback persona/ladder summary shown in the graph footer (never crowds node names). */
	fallbackSummary?: string;
	nodes: GraphViewNode[];
}

export interface GraphTheme {
	fg(color: string, text: string): string;
}

const DEFAULT_MAX_HEIGHT = 24;
const MIN_HORIZONTAL_LABEL_WIDTH = 8;
const MIN_TRUNCATE_ELIGIBLE_LABEL_WIDTH = 10;
const MIN_WIDTH_FOR_GAP_LABEL_COMPACTION = 28;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

const STATE_GLYPH: Record<GraphNodeState, string> = {
	pending: "◌",
	waiting: "◌",
	running: "●",
	succeeded: "✓",
	partial: "◐",
	failed: "✗",
	blocked: "⊘",
	skipped: "↷",
	cancelled: "⊗",
	needs_attention: "!",
	parked: "⏸",
};

const STATE_COLOR: Record<GraphNodeState, string> = {
	pending: "dim",
	waiting: "dim",
	running: "accent",
	succeeded: "success",
	partial: "warning",
	failed: "error",
	blocked: "warning",
	skipped: "dim",
	cancelled: "dim",
	needs_attention: "error",
	parked: "warning",
};

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const emojiPresentation = /[\p{Emoji_Presentation}\uFE0F\u20E3]/u;

function graphemeWidth(cluster: string): number {
	if (emojiPresentation.test(cluster)) return 2;
	const base = cluster.match(/[^\p{Mark}\p{Default_Ignorable_Code_Point}\p{Control}]/u)?.[0];
	if (!base) return 0;
	const code = base.codePointAt(0)!;
	// East Asian wide and fullwidth ranges. Ambiguous characters (including box drawing) use one cell.
	return code >= 0x1100 && (
		code <= 0x115f || code === 0x2329 || code === 0x232a ||
		(code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
		(code >= 0xa960 && code <= 0xa97c) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe19) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff01 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x16fe0 && code <= 0x18dff) ||
		(code >= 0x1aff0 && code <= 0x1b2ff) ||
		(code >= 0x1f200 && code <= 0x1f251) ||
		(code >= 0x20000 && code <= 0x3fffd)
	) ? 2 : 1;
}

function visibleLength(text: string): number {
	const plain = stripAnsi(text);
	let width = 0;
	for (const { segment } of graphemes.segment(plain)) width += graphemeWidth(segment);
	return width;
}

function truncatePlain(text: string, maxWidth: number, ellipsis = "…"): string {
	if (maxWidth <= 0) return "";
	if (visibleLength(text) <= maxWidth) return text;
	let width = 0;
	const budget = maxWidth - visibleLength(ellipsis);
	let prefix = "";
	for (const { segment } of graphemes.segment(text)) {
		width += graphemeWidth(segment);
		if (width > budget) break;
		prefix += segment;
	}
	return prefix + ellipsis;
}

function truncateVisible(text: string, maxWidth: number, ellipsis = "…"): string {
	if (maxWidth <= 0) return "";
	if (visibleLength(text) <= maxWidth) return text;
	const ellipsisWidth = visibleLength(ellipsis);
	if (maxWidth < ellipsisWidth) return "";
	const budget = maxWidth - ellipsisWidth;
	let out = "";
	let width = 0;
	let activeSgr = false;
	let idx = 0;
	let done = false;
	const re = /\x1b\[[0-9;]*m/g;
	const appendPlain = (chunk: string) => {
		for (const { segment } of graphemes.segment(chunk)) {
			const w = graphemeWidth(segment);
			if (width + w > budget) {
				done = true;
				return;
			}
			width += w;
			out += segment;
		}
	};
	while (!done && idx < text.length) {
		re.lastIndex = idx;
		const match = re.exec(text);
		if (!match) {
			appendPlain(text.slice(idx));
			break;
		}
		if (match.index > idx) {
			appendPlain(text.slice(idx, match.index));
			if (done) break;
		}
		const seq = match[0];
		out += seq;
		activeSgr = seq !== "\x1b[0m" && seq !== "\x1b[m";
		idx = match.index + seq.length;
	}
	out += ellipsis;
	if (activeSgr) out += "\x1b[0m";
	return out;
}

/** Clip plain widget notices to fit without breaking graphemes. */
export const clipGraphText = (text: string, width: number): string => truncatePlain(text, width, "");

function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function colorize(theme: GraphTheme | undefined, useColors: boolean, color: string, text: string): string {
	if (!useColors || !theme) return text;
	return theme.fg(color, text);
}

function nodeGlyph(node: GraphViewNode, useColors: boolean, theme?: GraphTheme): string {
	const state = node.state ?? "pending";
	const glyph = STATE_GLYPH[state] ?? "◌";
	return colorize(theme, useColors, STATE_COLOR[state] ?? "dim", glyph);
}

function outcomeGlyph(outcome: string | undefined, useColors: boolean, theme?: GraphTheme): string {
	const normalized = outcome?.toLowerCase() ?? "running";
	const state: GraphNodeState =
		normalized === "succeeded" || normalized === "cleaned" ? "succeeded"
		: normalized === "partial" ? "partial"
		: normalized === "failed" || normalized === "error" ? "failed"
		: normalized === "blocked" ? "blocked"
		: normalized === "cancelled" ? "cancelled"
		: normalized === "needs_attention" ? "needs_attention"
		: "running";
	return colorize(theme, useColors, STATE_COLOR[state], STATE_GLYPH[state]);
}

function steeringBadge(node: GraphViewNode): string {
	const pending = Math.max(0, Math.floor(node.pendingSteering ?? 0));
	const consumed = Math.max(0, Math.floor(node.consumedSteering ?? 0));
	return pending || consumed ? ` ${pending ? `↥${pending}` : ""}${consumed ? `✓${consumed}` : ""}` : "";
}

function formatNodeParts(node: GraphViewNode, useColors: boolean, theme?: GraphTheme): { glyph: string; text: string; full: string } {
	const glyph = nodeGlyph(node, useColors, theme);
	const label = node.label ?? node.id;
	const elapsed = node.state === "running" && node.elapsedMs !== undefined ? ` ${formatDuration(node.elapsedMs)}` : "";
	const text = `${label}${elapsed}`;
	return { glyph, text, full: `${glyph} ${text}${steeringBadge(node)}` };
}

function formatNodeText(node: GraphViewNode, useColors: boolean, theme?: GraphTheme, maxWidth?: number): string {
	const { glyph, text, full } = formatNodeParts(node, useColors, theme);
	if (maxWidth === undefined || visibleLength(full) <= maxWidth) return full;
	const label = node.label ?? node.id;
	const elapsed = node.state === "running" && node.elapsedMs !== undefined ? ` ${formatDuration(node.elapsedMs)}` : "";
	const badge = steeringBadge(node);
	const fixedSuffix = `${elapsed}${badge}`;
	const availLabel = maxWidth - visibleLength(glyph) - 1 - visibleLength(fixedSuffix);
	if (availLabel >= 1) {
		const clipped = visibleLength(label) <= availLabel ? label : truncateVisible(label, availLabel);
		return `${glyph} ${clipped}${fixedSuffix}`;
	}
	if (badge && maxWidth >= visibleLength(glyph) + visibleLength(badge)) return `${glyph}${badge}`;
	return truncateVisible(full, maxWidth);
}

function minHorizontalNodeWidth(node: GraphViewNode, useColors: boolean, theme?: GraphTheme): number {
	const glyph = nodeGlyph(node, useColors, theme);
	const label = node.label ?? node.id;
	const elapsed = node.state === "running" && node.elapsedMs !== undefined ? ` ${formatDuration(node.elapsedMs)}` : "";
	const badge = steeringBadge(node);
	const labelLen = visibleLength(label);
	// Never truncate labels of <= 9 cols just to save 1-2 cols; otherwise floor at MIN_HORIZONTAL_LABEL_WIDTH (8 = 7 stem cols + "…").
	const minLabel = labelLen < MIN_TRUNCATE_ELIGIBLE_LABEL_WIDTH ? labelLen : MIN_HORIZONTAL_LABEL_WIDTH;
	return visibleLength(glyph) + 1 + minLabel + visibleLength(elapsed) + visibleLength(badge);
}

function isAmbiguousTruncatedLabel(rawLabel: string, clipped: string, allLabels: string[]): boolean {
	if (!clipped.endsWith("…")) return false;
	const prefix = clipped.slice(0, -1);
	return allLabels.some(other => other !== rawLabel && (other.startsWith(prefix) || other === clipped));
}

/**
 * Compute the smallest column width >= minHorizontalNodeWidth that keeps every truncated label
 * in `col` distinguishable from every other label in the entire graph.
 */
function disambiguatedColFloor(col: GraphViewNode[], allLabels: string[], useColors: boolean, theme?: GraphTheme): number {
	if (col.length === 0) return 0;
	const floor = Math.max(0, ...col.map(n => minHorizontalNodeWidth(n, useColors, theme)));
	const full = Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme))));
	if (allLabels.length <= 1 || floor >= full) return floor;

	const meta = col.map(n => {
		const rawLabel = n.label ?? n.id;
		const elapsed = n.state === "running" && n.elapsedMs !== undefined ? ` ${formatDuration(n.elapsedMs)}` : "";
		const prefixWidth = visibleLength(nodeGlyph(n, useColors, theme)) + 1 + visibleLength(elapsed) + visibleLength(steeringBadge(n));
		return { rawLabel, prefixWidth, rawLen: visibleLength(rawLabel) };
	});

	for (let w = floor; w < full; w++) {
		let ambiguous = false;
		for (const { rawLabel, prefixWidth, rawLen } of meta) {
			const availLabel = w - prefixWidth;
			if (availLabel >= rawLen) continue;
			if (isAmbiguousTruncatedLabel(rawLabel, truncatePlain(rawLabel, availLabel), allLabels)) {
				ambiguous = true;
				break;
			}
		}
		if (!ambiguous) return w;
	}
	return full;
}

function formatLadderText(node: GraphViewNode): string | undefined {
	if (!node.ladder) return undefined;
	return `${node.ladder.model} ${node.ladder.try}/${node.ladder.rungTries} · rung ${node.ladder.rung}/${node.ladder.totalRungs}`;
}

function formatLoopAnnotation(
	node: GraphViewNode,
	useColors: boolean,
	theme?: GraphTheme,
	includeVerdict = true,
	includeLadder = true,
): string | undefined {
	const loopText = node.loop
		? `↺ ${node.loop.attempt}/${node.loop.maxAttempts}${includeVerdict && node.loop.lastVerdict ? ` (${node.loop.lastVerdict})` : ""}`
		: undefined;
	const ladderText = includeLadder ? formatLadderText(node) : undefined;
	if (!loopText && !ladderText) return undefined;
	if (loopText && ladderText) {
		return colorize(theme, useColors, "dim", `${loopText}  [${ladderText}]`);
	}
	return colorize(theme, useColors, "dim", loopText ?? ladderText!);
}

function sortByBarycenter<N extends { id: string }>(
	col: N[], positions: Map<string, number>, neighbors: (node: N) => string[], order: (node: N) => number,
): void {
	const scores = new Map<string, number>();
	for (const node of col) {
		const linked = neighbors(node).filter(id => positions.has(id));
		const score = linked.length === 0
			? positions.get(node.id)!
			: linked.reduce((sum, id) => sum + positions.get(id)!, 0) / linked.length;
		scores.set(node.id, score);
	}
	col.sort((a, b) => {
		const diff = scores.get(a.id)! - scores.get(b.id)!;
		return diff !== 0 ? diff : order(a) - order(b);
	});
}

interface LayoutData {
	levels: GraphViewNode[][];
	levelOf: Map<string, number>;
	rowOf: Map<string, number>;
	outbound: Map<string, string[]>;
	cycleEdges: Array<{ source: string; destination: string }>;
}

/**
 * Assign dependency levels by longest path from roots, then order rows within each level
 * using forward/backward barycenter passes with deterministic input-order tie-breaking.
 */
function computeLayout(nodes: GraphViewNode[]): LayoutData {
	const byId = new Map(nodes.map(n => [n.id, n]));
	const orderIndex = new Map(nodes.map((n, i) => [n.id, i]));
	const outbound = new Map<string, string[]>(nodes.map(n => [n.id, []]));

	const rawOutbound = new Map<string, string[]>(nodes.map(n => [n.id, []]));
	const validInDegree = new Map<string, number>(nodes.map(n => [n.id, 0]));
	for (const node of nodes) {
		for (const src of node.inboundEdges) {
			if (!byId.has(src)) continue;
			rawOutbound.get(src)!.push(node.id);
			validInDegree.set(node.id, (validInDegree.get(node.id) ?? 0) + 1);
		}
	}

	const levelOf = new Map<string, number>();
	const visiting = new Set<string>();
	const cycleEdges: LayoutData["cycleEdges"] = [];
	const cyclicParents = new Map<string, Set<string>>();

	const recordCycleEdge = (source: string, destination: string) => {
		const parents = cyclicParents.get(destination) ?? new Set();
		if (!parents.has(source)) cycleEdges.push({ source, destination });
		parents.add(source);
		cyclicParents.set(destination, parents);
	};

	// Cut feedback back-edges in forward reachability order from roots first, so
	// cycles through a loop keep forward loop order (e.g. build before review).
	const forwardVisited = new Set<string>();
	const forwardVisiting = new Set<string>();
	function forwardVisit(id: string): void {
		forwardVisited.add(id);
		forwardVisiting.add(id);
		for (const dst of rawOutbound.get(id) ?? []) {
			if (forwardVisiting.has(dst)) {
				recordCycleEdge(id, dst);
				continue;
			}
			if (!forwardVisited.has(dst)) forwardVisit(dst);
		}
		forwardVisiting.delete(id);
	}
	for (const node of nodes) {
		if ((validInDegree.get(node.id) ?? 0) === 0 && !forwardVisited.has(node.id)) {
			forwardVisit(node.id);
		}
	}

	function computeLevel(id: string): number {
		const cached = levelOf.get(id);
		if (cached !== undefined) return cached;
		visiting.add(id);
		const node = byId.get(id)!;
		let maxParent = -1;
		for (const src of node.inboundEdges) {
			if (!byId.has(src)) continue;
			if (cyclicParents.get(id)?.has(src)) continue;
			if (visiting.has(src)) {
				recordCycleEdge(src, id);
				continue;
			}
			maxParent = Math.max(maxParent, computeLevel(src));
		}
		visiting.delete(id);
		const lvl = maxParent + 1;
		levelOf.set(id, lvl);
		return lvl;
	}

	let maxLevel = 0;
	for (const node of nodes) {
		maxLevel = Math.max(maxLevel, computeLevel(node.id));
	}

	const levels: GraphViewNode[][] = Array.from({ length: maxLevel + 1 }, () => []);
	for (const node of nodes) {
		const removed = cyclicParents.get(node.id);
		const inboundEdges = removed ? node.inboundEdges.filter(src => !removed.has(src)) : node.inboundEdges;
		for (const src of inboundEdges) outbound.get(src)?.push(node.id);
		levels[levelOf.get(node.id)!].push(removed ? { ...node, inboundEdges } : node);
	}

	const rowOf = new Map<string, number>();
	const syncRows = () => {
		rowOf.clear();
		for (const col of levels) {
			col.forEach((node, row) => rowOf.set(node.id, row));
		}
	};
	syncRows();

	const originalIndex = (node: GraphViewNode) => orderIndex.get(node.id)!;
	for (let pass = 0; pass < 2; pass++) {
		for (let l = 1; l <= maxLevel; l++) {
			sortByBarycenter(levels[l], rowOf, n => n.inboundEdges, originalIndex);
			syncRows();
		}
		for (let l = maxLevel - 1; l >= 0; l--) {
			sortByBarycenter(levels[l], rowOf, n => outbound.get(n.id) ?? [], originalIndex);
			syncRows();
		}
	}

	return { levels, levelOf, rowOf, outbound, cycleEdges };
}

function edgeColor(state: GraphEdgeState | undefined): string {
	return state === "fired" ? "success" : state === "dead" ? "error" : "dim";
}

function horizontalEdgeGlyph(state: GraphEdgeState | undefined, isLive: boolean, markCut = false): string {
	if (!isLive) return "─";
	if (state === "dead") return markCut ? "✗" : "─";
	return state === "fired" ? "─" : "╌";
}

function edgeSegment(
	state: GraphEdgeState | undefined,
	length: number,
	arrow: boolean,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
): string {
	const markCut = isLive && state === "dead" && length > 0;
	const bar = horizontalEdgeGlyph(state, isLive).repeat(markCut ? length - 1 : length)
		+ (markCut ? horizontalEdgeGlyph(state, isLive, true) : "");
	const glyph = `${bar}${arrow ? "▶" : ""}`;
	return isLive ? colorize(theme, useColors, edgeColor(state), glyph) : glyph;
}

function combineOutEdgeStates(states: Array<GraphEdgeState | undefined>): GraphEdgeState | undefined {
	const defined = states.filter((s): s is GraphEdgeState => s !== undefined);
	if (defined.length === 0) return undefined;
	if (defined.includes("fired")) return "fired";
	if (defined.includes("dead") && !defined.includes("pending")) return "dead";
	return "pending";
}

function combineInEdgeStates(states: Array<GraphEdgeState | undefined>): GraphEdgeState | undefined {
	const defined = states.filter((s): s is GraphEdgeState => s !== undefined);
	if (defined.length === 0) return undefined;
	if (defined.includes("dead")) return "dead";
	if (defined.every(s => s === "fired")) return "fired";
	return "pending";
}

function padVisible(text: string, targetWidth: number): string {
	const len = visibleLength(text);
	return len >= targetWidth ? text : `${text}${" ".repeat(targetWidth - len)}`;
}

/** Badges may use empty gap space, but must not overwrite trunks or the next column. */
function widenForLoopAnnotations(
	colWidths: number[], gapWidths: number[], row: number,
	annotationAt: (col: number, row: number) => string | undefined,
	gapHasTrunk: (col: number, row: number) => boolean,
	hasCell?: (col: number, row: number) => boolean,
): void {
	let hasRightContent = false;
	for (let l = colWidths.length - 1; l >= 0; l--) {
		const hasGapConn = l < gapWidths.length && gapHasTrunk(l, row);
		if (hasGapConn) hasRightContent = true;
		const annotation = annotationAt(l, row);
		if (!annotation) {
			if (hasCell?.(l, row)) hasRightContent = true;
			continue;
		}
		if (hasGapConn) {
			colWidths[l] = Math.max(colWidths[l], visibleLength(annotation));
		} else if (hasRightContent) {
			colWidths[l] = Math.max(colWidths[l], visibleLength(annotation) + 1 - gapWidths[l]);
		}
		hasRightContent = true;
	}
}

function padLoopAnnotation(text: string | undefined, colWidth: number, gapWidth: number, trunk: string | undefined): string {
	return trunk ? `${padVisible(text ?? "", colWidth)}${trunk}` : padVisible(text ?? "", colWidth + gapWidth);
}

interface BodyLine {
	text: string;
	nodeIds: string[];
	/** True when the immediately following line is this row's loop annotation (`↺ ...`). */
	keepWithNext?: boolean;
}

interface GapEdge {
	srcId: string;
	dstId: string;
	sr: number;
	dr: number;
	state?: GraphEdgeState;
}

interface GapComponent {
	edges: GapEdge[];
	srcs: number[];
	dsts: number[];
	minR: number;
	maxR: number;
	kind: "straight" | "star" | "up_skew" | "down_skew" | "complex";
}

function classifyGapComponents(edges: GapEdge[]): GapComponent[] {
	if (edges.length === 0) return [];
	const parent = edges.map((_, i) => i);
	const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
	const union = (a: number, b: number) => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent[ra] = rb;
	};
	for (let i = 0; i < edges.length; i++) {
		for (let j = i + 1; j < edges.length; j++) {
			if (edges[i].sr === edges[j].sr || edges[i].dr === edges[j].dr) {
				union(i, j);
			}
		}
	}
	const groups = new Map<number, GapEdge[]>();
	for (let i = 0; i < edges.length; i++) {
		const root = find(i);
		const list = groups.get(root) ?? [];
		list.push(edges[i]);
		groups.set(root, list);
	}
	const components: GapComponent[] = [];
	for (const group of groups.values()) {
		const srcs = [...new Set(group.map(e => e.sr))].sort((a, b) => a - b);
		const dsts = [...new Set(group.map(e => e.dr))].sort((a, b) => a - b);
		const minR = Math.min(...srcs, ...dsts);
		const maxR = Math.max(...srcs, ...dsts);
		let kind: GapComponent["kind"] = "complex";
		if (srcs.length === 1 && dsts.length === 1 && srcs[0] === dsts[0]) {
			kind = "straight";
		} else if (srcs.length === 1 || dsts.length === 1) {
			kind = "star";
		} else if (srcs.length === 2 && dsts.length === 2 && maxR - minR === 1 && group.length === 3) {
			const r = minR;
			const hasTopLeft = group.some(e => e.sr === r && e.dr === r);
			const hasBotRight = group.some(e => e.sr === r + 1 && e.dr === r + 1);
			const hasDownDiag = group.some(e => e.sr === r && e.dr === r + 1);
			const hasUpDiag = group.some(e => e.sr === r + 1 && e.dr === r);
			if (hasTopLeft && hasBotRight && hasDownDiag && !hasUpDiag) {
				kind = "down_skew";
			} else if (hasTopLeft && hasBotRight && hasUpDiag && !hasDownDiag) {
				kind = "up_skew";
			}
		}
		components.push({ edges: group, srcs, dsts, minR, maxR, kind });
	}
	components.sort((a, b) => a.minR - b.minR || a.maxR - b.maxR);
	return components;
}

interface HorizontalCompactOptions {
	droppedVerdicts?: Set<string>;
	droppedLadders?: boolean;
	compactGaps?: boolean;
	colMaxWidths?: number[];
}

/**
 * Order nodes carrying `lastVerdict` from least to most important to drop when width is tight:
 * non-decision-adjacent first, then decision-adjacent, then decision nodes; longest verdict first.
 */
function orderVerdictNodesForDrop(layout: LayoutData): string[] {
	const { levels, outbound, cycleEdges } = layout;
	const allNodes = levels.flat();
	const hasLoopById = new Set(allNodes.filter(n => n.loop !== undefined).map(n => n.id));
	const cycleSources = new Set(cycleEdges.map(e => e.source));
	const isDecisionRole = new Set<string>();
	for (const node of allNodes) {
		if (!node.loop?.lastVerdict) continue;
		const outs = outbound.get(node.id) ?? [];
		if (cycleSources.has(node.id) || !outs.some(tid => hasLoopById.has(tid))) {
			isDecisionRole.add(node.id);
		}
	}
	const candidates: Array<{ id: string; roleRank: number; verdictLen: number; col: number; row: number }> = [];
	for (let l = 0; l < levels.length; l++) {
		for (let r = 0; r < levels[l].length; r++) {
			const node = levels[l][r];
			const verdict = node.loop?.lastVerdict;
			if (!verdict) continue;
			let roleRank = 0;
			if (isDecisionRole.has(node.id)) {
				roleRank = 2;
			} else if ((outbound.get(node.id) ?? []).some(tid => isDecisionRole.has(tid))) {
				roleRank = 1;
			}
			candidates.push({ id: node.id, roleRank, verdictLen: visibleLength(verdict), col: l, row: r });
		}
	}
	candidates.sort((a, b) =>
		a.roleRank - b.roleRank ||
		b.verdictLen - a.verdictLen ||
		a.col - b.col ||
		a.row - b.row,
	);
	return candidates.map(c => c.id);
}

/**
 * Binary-search proportional column truncation between `fullColWidths` and `floorColWidths`.
 */
function fitHorizontalProportionally(
	fullColWidths: number[],
	floorColWidths: number[],
	attempt: (colMaxWidths: number[]) => BodyLine[] | null,
): BodyLine[] | null {
	const floorFit = attempt(floorColWidths);
	if (!floorFit) return null;
	const reducible = fullColWidths.map((full, l) => Math.max(0, full - floorColWidths[l]));
	if (reducible.every(r => r === 0)) return floorFit;

	const steps = 1024;
	let lo = 1;
	let hi = steps;
	let best = floorFit;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const budgets = floorColWidths.map((floor, l) => floor + Math.floor((reducible[l] * (steps - mid)) / steps));
		const res = attempt(budgets);
		if (res) {
			best = res;
			hi = mid - 1;
		} else {
			lo = mid + 1;
		}
	}
	return best;
}

/**
 * Render the left-to-right box-drawing graph. Returns null if the layout does not fit in `width`.
 * Uses the dense fast-path whenever the graph has no multi-row/multi-skip edges, overlapping
 * gap components, or complex m x n bundles (keeping clean legacy graphs byte-identical).
 */
function renderHorizontalDense(
	layout: LayoutData,
	width: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
	options: HorizontalCompactOptions = {},
): BodyLine[] | null | "unsupported" {
	const { levels, levelOf, outbound } = layout;
	if (levels.length === 0) return [];

	const compactGaps = options.compactGaps === true;
	const droppedVerdicts = options.droppedVerdicts;
	const droppedLadders = options.droppedLadders === true;
	const colMaxWidths = options.colMaxWidths;
	const annotationAt = (l: number, r: number) => {
		const node = levels[l][r];
		return node && formatLoopAnnotation(node, useColors, theme, !droppedVerdicts?.has(node.id), !droppedLadders);
	};

	const numCols = levels.length;
	const numRows = Math.max(...levels.map(col => col.length));
	const colWidths = levels.map((col, l) =>
		Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme, colMaxWidths?.[l])))),
	);

	// Detect skip-level edges (levelOf(dst) - levelOf(src) > 1).
	const skipEdges: Array<{ src: GraphViewNode; dst: GraphViewNode; l1: number; l2: number; state?: GraphEdgeState }> = [];
	for (let l = 0; l < numCols; l++) {
		for (const node of levels[l]) {
			for (const tid of outbound.get(node.id) ?? []) {
				const l2 = levelOf.get(tid);
				if (l2 !== undefined && l2 - l > 1) {
					const dst = levels[l2].find(n => n.id === tid)!;
					skipEdges.push({ src: node, dst, l1: l, l2, state: dst.edgeStates?.[node.id] });
				}
			}
		}
	}

	if (skipEdges.length > 0 && (numRows > 1 || skipEdges.length > 1)) {
		return "unsupported";
	}

	// Analyze each column gap independently.
	const gapComponents: GapComponent[][] = [];
	const gapWidths: number[] = [];
	const spacerAfterRow = Array.from({ length: Math.max(0, numRows - 1) }, () => false);
	const straightWidth = compactGaps ? 4 : 5;
	const starWidth = compactGaps ? 6 : 8;
	const skewWidth = compactGaps ? 8 : 12;
	const trunkOffset = compactGaps ? 2 : 3;

	for (let l = 0; l < numCols - 1; l++) {
		const col = levels[l];
		const nextCol = levels[l + 1];
		const edges: GapEdge[] = [];
		for (let sr = 0; sr < col.length; sr++) {
			const src = col[sr];
			for (const tid of outbound.get(src.id) ?? []) {
				const dr = nextCol.findIndex(n => n.id === tid);
				if (dr >= 0) {
					const dst = nextCol[dr];
					edges.push({ srcId: src.id, dstId: tid, sr, dr, state: dst.edgeStates?.[src.id] });
				}
			}
		}
		const comps = classifyGapComponents(edges);
		for (let i = 0; i < comps.length; i++) {
			if (comps[i].kind === "complex") return "unsupported";
			if (i > 0 && comps[i].minR <= comps[i - 1].maxR) return "unsupported";
			if (comps[i].kind === "down_skew" || comps[i].kind === "up_skew") {
				if (compactGaps) return "unsupported";
				spacerAfterRow[comps[i].minR] = true;
			}
		}
		if (compactGaps) {
			const hasStraightByRow = new Set<number>(edges.filter(e => e.sr === e.dr).map(e => e.sr));
			const hasFourWayHub = comps.some(c => {
				if (c.kind !== "star") return false;
				const hub = c.srcs.length === 1 ? c.srcs[0] : c.dsts[0];
				return hasStraightByRow.has(hub) && c.minR < hub && c.maxR > hub;
			});
			if (hasFourWayHub) return "unsupported";
		}
		gapComponents.push(comps);

		const hasSkew = comps.some(c => c.kind === "down_skew" || c.kind === "up_skew");
		const hasStar = comps.some(c => c.kind === "star");
		const hasSkipTap = skipEdges.some(se => se.l1 === l || se.l2 === l + 1);
		gapWidths.push(hasSkew ? skewWidth : hasStar || hasSkipTap ? starWidth : straightWidth);
	}

	const skipEdge = skipEdges[0];
	const gapConnectorOnAnnotationRow = (l: number, r: number): string | undefined => {
		const gWidth = gapWidths[l];
		const comp = gapComponents[l].find(c => r >= c.minR && r < c.maxR);
		const hasSkipTap = r === 0 && skipEdge !== undefined && (skipEdge.l1 === l || skipEdge.l2 - 1 === l);
		if ((comp && (comp.kind === "star" || comp.kind === "down_skew" || comp.kind === "up_skew")) || hasSkipTap) {
			return `${" ".repeat(trunkOffset)}│${" ".repeat(gWidth - trunkOffset - 1)}`;
		}
		return undefined;
	};

	const gapHasTrunk = (l: number, r: number) => gapConnectorOnAnnotationRow(l, r) !== undefined;
	for (let r = 0; r < numRows; r++) {
		widenForLoopAnnotations(colWidths, gapWidths, r, annotationAt, gapHasTrunk);
	}

	const lines: BodyLine[] = [];
	const armShort = compactGaps ? 1 : 2;
	const skewLong = compactGaps ? 3 : 6;

	for (let r = 0; r < numRows; r++) {
		let line = "";
		let annotationLine = "";
		let hasAnnotation = false;
		const rowNodeIds: string[] = [];

		for (let l = 0; l < numCols; l++) {
			const col = levels[l];
			const node = col[r];
			if (node) rowNodeIds.push(node.id);
			const nodeText = node ? formatNodeText(node, useColors, theme, colMaxWidths?.[l]) : "";
			const hasMoreRight = levels.slice(l + 1).some(c => c[r] !== undefined);

			if (l < numCols - 1) {
				const comps = gapComponents[l];
				const comp = comps.find(c => r >= c.minR && r <= c.maxR);
				const gWidth = gapWidths[l];
				const padNode = node ? padVisible(nodeText, colWidths[l]) : " ".repeat(colWidths[l]);

				const hasSkipOut = skipEdge && skipEdge.l1 === l && r === 0;
				const hasSkipIn = skipEdge && skipEdge.l2 === l + 1 && r === 0;

				let connector = " ".repeat(gWidth);
				let hasActiveConnector = false;

				if (gWidth === straightWidth) {
					if (comp && comp.kind === "straight") {
						connector = ` ${edgeSegment(comp.edges[0].state, armShort, true, isLive, useColors, theme)} `;
						hasActiveConnector = true;
					}
				} else if (gWidth === starWidth) {
					if (comp && comp.kind === "straight" && !hasSkipOut && !hasSkipIn) {
						const eState = comp.edges[0].state;
						connector = ` ${edgeSegment(eState, gWidth - 3, true, isLive, useColors, theme)} `;
						hasActiveConnector = true;
					} else if (comp && (comp.kind === "star" || hasSkipOut || hasSkipIn)) {
						const edgesFromRow = comp.edges.filter(e => e.sr === r);
						const edgesToRow = comp.edges.filter(e => e.dr === r);
						const hasSrc = edgesFromRow.length > 0 || Boolean(hasSkipOut);
						const hasDst = edgesToRow.length > 0 || Boolean(hasSkipIn);
						const outStates = edgesFromRow.map(e => e.state);
						if (hasSkipOut && skipEdge) outStates.push(skipEdge.state);
						const inStates = edgesToRow.map(e => e.state);
						if (hasSkipIn && skipEdge) inStates.push(skipEdge.state);
						const outState = combineOutEdgeStates(outStates);
						const inState = combineInEdgeStates(inStates);
						const rightSegLen = gWidth - trunkOffset - 3;
						const leftArm = hasSrc ? ` ${edgeSegment(outState, armShort, false, isLive, useColors, theme)}` : " ".repeat(trunkOffset);
						const rightArm = hasDst ? `${edgeSegment(inState, rightSegLen, true, isLive, useColors, theme)} ` : " ".repeat(gWidth - trunkOffset - 1);

						const effectiveMaxR = hasSkipOut || hasSkipIn ? Math.max(comp.maxR, 1) : comp.maxR;
						let mid = " ";
						if (hasSrc && hasDst) {
							if (hasSkipOut || hasSkipIn) {
								mid = "┬";
							} else {
								mid = r === comp.minR && r === comp.maxR ? "─" : r === comp.minR ? "┬" : r === comp.maxR ? "┴" : "┼";
							}
						} else if (hasSrc) {
							mid = r === comp.minR ? "┐" : r === effectiveMaxR ? "┘" : "┤";
						} else if (hasDst) {
							mid = r === comp.minR ? "┌" : r === comp.maxR ? "└" : "├";
						} else {
							mid = "│";
						}
						connector = `${leftArm}${mid}${rightArm}`;
						hasActiveConnector = true;
					}
				} else if (gWidth === skewWidth && comp) {
					if (comp.kind === "straight") {
						connector = ` ${edgeSegment(comp.edges[0].state, gWidth - 3, true, isLive, useColors, theme)} `;
						hasActiveConnector = true;
					} else if (comp.kind === "star") {
						const edgesFromRow = comp.edges.filter(e => e.sr === r);
						const edgesToRow = comp.edges.filter(e => e.dr === r);
						const hasSrc = edgesFromRow.length > 0;
						const hasDst = edgesToRow.length > 0;
						const outState = combineOutEdgeStates(edgesFromRow.map(e => e.state));
						const inState = combineInEdgeStates(edgesToRow.map(e => e.state));
						const leftArm = hasSrc ? ` ${edgeSegment(outState, armShort, false, isLive, useColors, theme)}` : " ".repeat(trunkOffset);
						const rightArm = hasDst ? `${edgeSegment(inState, skewLong, true, isLive, useColors, theme)} ` : " ".repeat(gWidth - trunkOffset - 1);
						let mid = "│";
						if (hasSrc && hasDst) {
							mid = r === comp.minR ? "┬" : r === comp.maxR ? "┴" : "┼";
						} else if (hasSrc) {
							mid = r === comp.minR ? "┐" : r === comp.maxR ? "┘" : "┤";
						} else if (hasDst) {
							mid = r === comp.minR ? "┌" : r === comp.maxR ? "└" : "├";
						}
						connector = `${leftArm}${mid}${rightArm}`;
						hasActiveConnector = true;
					} else if (comp.kind === "down_skew") {
						const diag = comp.edges.find(e => e.sr === comp.minR && e.dr === comp.minR + 1)!;
						if (r === comp.minR) {
							const topEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const outState = combineOutEdgeStates([topEdge.state, diag.state]);
							connector = ` ${edgeSegment(outState, armShort, false, isLive, useColors, theme)}┬${edgeSegment(topEdge.state, skewLong, true, isLive, useColors, theme)} `;
						} else {
							const botEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const inState = combineInEdgeStates([botEdge.state, diag.state]);
							connector = ` ${edgeSegment(botEdge.state, skewLong, false, isLive, useColors, theme)}┴${edgeSegment(inState, armShort, true, isLive, useColors, theme)} `;
						}
						hasActiveConnector = true;
					} else if (comp.kind === "up_skew") {
						const diag = comp.edges.find(e => e.sr === comp.minR + 1 && e.dr === comp.minR)!;
						if (r === comp.minR) {
							const topEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const inState = combineInEdgeStates([topEdge.state, diag.state]);
							connector = ` ${edgeSegment(topEdge.state, armShort, false, isLive, useColors, theme)}┬${edgeSegment(inState, skewLong, true, isLive, useColors, theme)} `;
						} else {
							const botEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const outState = combineOutEdgeStates([botEdge.state, diag.state]);
							connector = ` ${edgeSegment(outState, skewLong, false, isLive, useColors, theme)}┴${edgeSegment(botEdge.state, armShort, true, isLive, useColors, theme)} `;
						}
						hasActiveConnector = true;
					}
				}

				const isRowEmptyAfter = !hasMoreRight && !hasActiveConnector;
				line += isRowEmptyAfter ? nodeText : `${padNode}${connector}`;

				const loopText = annotationAt(l, r);
				if (loopText) hasAnnotation = true;
				annotationLine += padLoopAnnotation(loopText, colWidths[l], gWidth, gapConnectorOnAnnotationRow(l, r));
			} else {
				if (node) line += nodeText;
				const loopText = annotationAt(l, r);
				if (loopText) hasAnnotation = true;
				if (loopText) annotationLine += loopText;
			}
		}

		const trimmedLine = line.trimEnd();
		if (visibleLength(trimmedLine) > width) return null;
		lines.push({ text: trimmedLine, nodeIds: rowNodeIds, ...(hasAnnotation ? { keepWithNext: true } : {}) });
		if (hasAnnotation) {
			const trimmedAnn = annotationLine.trimEnd();
			if (visibleLength(trimmedAnn) > width) return null;
			lines.push({ text: trimmedAnn, nodeIds: [] });
		}

		if (r < numRows - 1 && spacerAfterRow[r]) {
			let spacer = "";
			for (let l = 0; l < numCols - 1; l++) {
				spacer += " ".repeat(colWidths[l]);
				const comp = gapComponents[l].find(c => r >= c.minR && r + 1 <= c.maxR);
				const gWidth = gapWidths[l];
				if (comp && (comp.kind === "down_skew" || comp.kind === "up_skew") && comp.minR === r) {
					const diag = comp.kind === "down_skew"
						? comp.edges.find(e => e.sr === r && e.dr === r + 1)!
						: comp.edges.find(e => e.sr === r + 1 && e.dr === r)!;
					const bar = compactGaps
						? (diag.state === "dead" ? colorize(theme, useColors, "error", "└✗┐")
							: colorize(theme, useColors, diag.state === "fired" ? "success" : "dim", diag.state === "fired" || !useColors ? "└─┐" : "└╌┐"))
						: (diag.state === "dead" ? colorize(theme, useColors, "error", "└─✗─┐")
							: colorize(theme, useColors, diag.state === "fired" ? "success" : "dim", diag.state === "fired" || !useColors ? "└───┐" : "└╌╌╌┐"));
					const barLen = compactGaps ? 3 : 5;
					spacer += `${" ".repeat(trunkOffset)}${bar}${" ".repeat(gWidth - trunkOffset - barLen)}`;
				} else if (comp && comp.kind === "star") {
					spacer += `${" ".repeat(trunkOffset)}│${" ".repeat(gWidth - trunkOffset - 1)}`;
				} else {
					spacer += " ".repeat(gWidth);
				}
			}
			const trimmedSpacer = spacer.trimEnd();
			if (visibleLength(trimmedSpacer) > width) return null;
			lines.push({ text: trimmedSpacer, nodeIds: [] });
		}
	}

	if (skipEdge) {
		let prefixWidth = 0;
		for (let l = 0; l < skipEdge.l1; l++) {
			prefixWidth += colWidths[l] + gapWidths[l];
		}
		prefixWidth += colWidths[skipEdge.l1] + trunkOffset;

		let endX = 0;
		for (let l = 0; l < skipEdge.l2 - 1; l++) {
			endX += colWidths[l] + gapWidths[l];
		}
		endX += colWidths[skipEdge.l2 - 1] + trunkOffset;

		const span = Math.max(0, endX - prefixWidth - 1);
		const trackChar = skipEdge.state === "dead" ? "✗" : skipEdge.state === "fired" || !useColors ? "─" : "╌";
		const trackColor = skipEdge.state === "dead" ? "error" : skipEdge.state === "fired" ? "success" : "dim";
		const track = colorize(theme, useColors, trackColor, `└${trackChar.repeat(span)}┘`);
		const bypassLine = `${" ".repeat(prefixWidth)}${track}`;
		if (visibleLength(bypassLine) > width) return null;
		lines.push({ text: bypassLine, nodeIds: [] });
	}

	return lines;
}

interface ExtNode {
	id: string;
	realNode?: GraphViewNode;
	virtualState?: GraphEdgeState;
	virtualIsFirst?: boolean;
	level: number;
	orderKey: number;
	inbound: string[];
	outbound: Array<{ dstId: string; state?: GraphEdgeState }>;
}

interface ExtGapEdge {
	srcId: string;
	dstId: string;
	sr: number;
	dr: number;
	state?: GraphEdgeState;
	srcIsVirtual: boolean;
	dstIsVirtual: boolean;
}

interface ExtEdgeRoute {
	edge: ExtGapEdge;
	kind: "straight" | "col1" | "zjog";
	x1: number;
	x2?: number;
	afterRow?: number;
	busOffset?: number;
}

interface ExtGapPlan {
	mode: "empty" | "straight" | "disjoint_1col" | "general";
	width: number;
	edges: ExtGapEdge[];
	routes: ExtEdgeRoute[];
	spacersAfterRow: number[];
}

interface GridCell {
	n: boolean;
	e: boolean;
	s: boolean;
	w: boolean;
	outStates: Array<GraphEdgeState | undefined>;
	inStates: Array<GraphEdgeState | undefined>;
	vStates: Array<GraphEdgeState | undefined>;
	isArrow?: boolean;
}

const BOX_GLYPH_BY_MASK = [
	" ", "│", "─", "└",
	"│", "│", "┌", "├",
	"─", "┘", "─", "┴",
	"┐", "┤", "┬", "┼",
];

function buildExtendedLevels(layout: LayoutData): { extLevels: ExtNode[][]; byId: Map<string, ExtNode> } {
	const { levels, levelOf, outbound } = layout;
	const numCols = levels.length;
	const extLevels: ExtNode[][] = Array.from({ length: numCols }, () => []);
	const byId = new Map<string, ExtNode>();
	const realNodeById = new Map<string, GraphViewNode>();

	for (let l = 0; l < numCols; l++) {
		levels[l].forEach((node, idx) => {
			realNodeById.set(node.id, node);
			const ext: ExtNode = {
				id: node.id,
				realNode: node,
				level: l,
				orderKey: idx,
				inbound: [],
				outbound: [],
			};
			extLevels[l].push(ext);
			byId.set(ext.id, ext);
		});
	}

	let skipSeq = 0;
	let orderSeq = 1000;
	for (let l = 0; l < numCols; l++) {
		for (const src of levels[l]) {
			const seenTargets = new Set<string>();
			for (const tid of outbound.get(src.id) ?? []) {
				if (seenTargets.has(tid)) continue;
				seenTargets.add(tid);
				const l2 = levelOf.get(tid);
				if (l2 === undefined || l2 <= l) continue;
				const dstNode = realNodeById.get(tid)!;
				const state = dstNode.edgeStates?.[src.id];
				if (l2 - l === 1) {
					byId.get(src.id)!.outbound.push({ dstId: tid, state });
					byId.get(tid)!.inbound.push(src.id);
				} else {
					const sIdx = skipSeq++;
					let prevId = src.id;
					for (let mid = l + 1; mid < l2; mid++) {
						const vId = `__v_${sIdx}_${mid}`;
						const vNode: ExtNode = {
							id: vId,
							virtualState: state,
							virtualIsFirst: mid === l + 1,
							level: mid,
							orderKey: orderSeq++,
							inbound: [prevId],
							outbound: [],
						};
						extLevels[mid].push(vNode);
						byId.set(vId, vNode);
						byId.get(prevId)!.outbound.push({ dstId: vId, state });
						prevId = vId;
					}
					byId.get(prevId)!.outbound.push({ dstId: tid, state });
					byId.get(tid)!.inbound.push(prevId);
				}
			}
		}
	}

	// Crossing reduction: 4 barycenter sweeps + adjacent-swap refinement.
	const posOf = new Map<string, number>();
	const syncPos = () => {
		posOf.clear();
		for (const col of extLevels) col.forEach((n, i) => posOf.set(n.id, i));
	};
	syncPos();

	const originalIndex = (node: ExtNode) => node.orderKey;
	for (let pass = 0; pass < 4; pass++) {
		for (let l = 1; l < numCols; l++) {
			sortByBarycenter(extLevels[l], posOf, n => n.inbound, originalIndex);
			syncPos();
		}
		for (let l = numCols - 2; l >= 0; l--) {
			sortByBarycenter(extLevels[l], posOf, n => n.outbound.map(o => o.dstId), originalIndex);
			syncPos();
		}
	}

	const pairCrossings = (u: ExtNode, v: ExtNode, getNeighbors: (n: ExtNode) => string[]): number => {
		const nu = getNeighbors(u).map(id => posOf.get(id)!).filter(p => p !== undefined);
		const nv = getNeighbors(v).map(id => posOf.get(id)!).filter(p => p !== undefined);
		let c = 0;
		for (const pu of nu) {
			for (const pv of nv) {
				if (pu > pv) c++;
			}
		}
		return c;
	};

	for (let sweep = 0; sweep < 2; sweep++) {
		for (let l = 0; l < numCols; l++) {
			const col = extLevels[l];
			for (let i = 0; i < col.length - 1; i++) {
				const a = col[i];
				const b = col[i + 1];
				const curr =
					(l > 0 ? pairCrossings(a, b, n => n.inbound) : 0) +
					(l < numCols - 1 ? pairCrossings(a, b, n => n.outbound.map(o => o.dstId)) : 0);
				const swapped =
					(l > 0 ? pairCrossings(b, a, n => n.inbound) : 0) +
					(l < numCols - 1 ? pairCrossings(b, a, n => n.outbound.map(o => o.dstId)) : 0);
				if (swapped < curr) {
					col[i] = b;
					col[i + 1] = a;
					posOf.set(b.id, i);
					posOf.set(a.id, i + 1);
				}
			}
		}
	}

	return { extLevels, byId };
}

function assignSparseRows(extLevels: ExtNode[][]): { rowOf: Map<string, number>; numRows: number } {
	const numCols = extLevels.length;
	let anchorL = 0;
	for (let l = 1; l < numCols; l++) {
		if (extLevels[l].length > extLevels[anchorL].length) anchorL = l;
	}

	const rawRowOf = new Map<string, number>();
	extLevels[anchorL].forEach((node, idx) => rawRowOf.set(node.id, idx));

	const alignColumn = (l: number, neighborRows: (n: ExtNode) => number[]) => {
		let prevRow = -1;
		for (const node of extLevels[l]) {
			const rows = neighborRows(node);
			const desired = rows.length > 0 ? Math.min(...rows) : prevRow + 1;
			const assigned = Math.max(prevRow + 1, desired);
			rawRowOf.set(node.id, assigned);
			prevRow = assigned;
		}
	};

	for (let l = anchorL - 1; l >= 0; l--) {
		alignColumn(l, n => n.outbound.map(o => rawRowOf.get(o.dstId)!).filter(r => r !== undefined));
	}
	for (let l = anchorL + 1; l < numCols; l++) {
		alignColumn(l, n => n.inbound.map(id => rawRowOf.get(id)!).filter(r => r !== undefined));
	}

	const usedRows = [...new Set(rawRowOf.values())].sort((a, b) => a - b);
	const compressedIndex = new Map(usedRows.map((r, idx) => [r, idx]));
	const rowOf = new Map<string, number>();
	for (const [id, r] of rawRowOf) rowOf.set(id, compressedIndex.get(r)!);
	return { rowOf, numRows: usedRows.length };
}

function planGapRoute(edges: ExtGapEdge[], numRows: number, compactGaps = false): ExtGapPlan {
	const spacersAfterRow = Array.from({ length: Math.max(0, numRows - 1) }, () => 0);

	if (edges.length === 0) {
		return { mode: "empty", width: compactGaps ? 2 : 5, edges, routes: [], spacersAfterRow };
	}

	const nonStraight = edges.filter(e => e.sr !== e.dr);
	if (nonStraight.length === 0) {
		return {
			mode: "straight",
			width: compactGaps ? 4 : 5,
			edges,
			routes: edges.map(edge => ({ edge, kind: "straight", x1: 0 })),
			spacersAfterRow,
		};
	}

	// Disjoint straight/star components share 1 vertical column at x=3 (or x=2 when compacted) only when no hub would get all 4 arms (┼).
	const firstTrack = compactGaps ? 2 : 3;
	const comps = classifyGapComponents(edges.map(e => ({ srcId: e.srcId, dstId: e.dstId, sr: e.sr, dr: e.dr, state: e.state })));
	const hasStraightByRow = new Set<number>(edges.filter(e => e.sr === e.dr).map(e => e.sr));
	const hasFourWayHub = comps.some(c => {
		if (c.kind !== "star") return false;
		const hub = c.srcs.length === 1 ? c.srcs[0] : c.dsts[0];
		return hasStraightByRow.has(hub) && c.minR < hub && c.maxR > hub;
	});
	const allDisjointStars =
		!hasFourWayHub &&
		comps.every((c, i) => (c.kind === "straight" || c.kind === "star") && (i === 0 || c.minR > comps[i - 1].maxR));
	if (allDisjointStars) {
		return {
			mode: "disjoint_1col",
			width: compactGaps ? 6 : 8,
			edges,
			routes: edges.map(edge => ({ edge, kind: edge.sr === edge.dr ? "straight" : "col1", x1: firstTrack })),
			spacersAfterRow,
		};
	}

	// General unambiguous routing: 1 dedicated routing column per non-straight edge (or 2 columns + spacer Z-jog
	// when both sr has E-continuation and dr has W-continuation) so ┼ is strictly a crossing and never a junction.
	const hasStraight = new Set<number>(edges.filter(e => e.sr === e.dr).map(e => e.sr));
	const hasAnySrc = new Set<number>(edges.map(e => e.sr));
	const inCount = new Map<number, number>();
	for (const e of nonStraight) inCount.set(e.dr, (inCount.get(e.dr) ?? 0) + 1);

	const m2Edges = new Set<ExtGapEdge>();
	const srcsWithM2 = new Set<number>();
	for (const e of nonStraight) {
		if (!hasStraight.has(e.dr) && (inCount.get(e.dr) ?? 0) === 1 && !hasAnySrc.has(e.dr)) {
			m2Edges.add(e);
			srcsWithM2.add(e.sr);
		}
	}

	const m1Edges = new Set<ExtGapEdge>();
	const m1AssignedForSrc = new Set<number>();
	const no1ColOutOnRow = new Set<number>(srcsWithM2);
	for (const e of nonStraight) {
		if (m2Edges.has(e)) continue;
		if (
			!hasStraight.has(e.sr) &&
			!no1ColOutOnRow.has(e.sr) &&
			!m1AssignedForSrc.has(e.sr) &&
			!srcsWithM2.has(e.dr) &&
			!m1AssignedForSrc.has(e.dr)
		) {
			m1Edges.add(e);
			m1AssignedForSrc.add(e.sr);
			no1ColOutOnRow.add(e.dr);
		}
	}

	const zjogEdges = nonStraight.filter(e => !m1Edges.has(e) && !m2Edges.has(e));
	const zjogOutOrder = [...zjogEdges].sort((a, b) => b.sr - a.sr || b.dr - a.dr);
	const m1Order = [...m1Edges].sort((a, b) => a.sr - b.sr || a.dr - b.dr);
	const m2Order = [...m2Edges].sort((a, b) => b.sr - a.sr || b.dr - a.dr);
	const zjogInOrder = [...zjogEdges].sort((a, b) => a.dr - b.dr || a.sr - b.sr);

	let colIdx = 0;
	const xOutMap = new Map<ExtGapEdge, number>();
	const x1ColMap = new Map<ExtGapEdge, number>();
	const xInMap = new Map<ExtGapEdge, number>();

	for (const e of zjogOutOrder) xOutMap.set(e, firstTrack + 2 * colIdx++);
	for (const e of m1Order) x1ColMap.set(e, firstTrack + 2 * colIdx++);
	for (const e of m2Order) x1ColMap.set(e, firstTrack + 2 * colIdx++);
	for (const e of zjogInOrder) xInMap.set(e, firstTrack + 2 * colIdx++);

	// Order Z-jog spacer rows per gap band so nested Z-jogs minimize crossings.
	const busMap = new Map<ExtGapEdge, { afterRow: number; offset: number }>();
	for (let r = 0; r < numRows - 1; r++) {
		const bandZjogs = zjogEdges
			.filter(e => Math.min(e.sr, e.dr) === r)
			.sort((a, b) => (a.sr === b.sr ? b.dr - a.dr : b.sr - a.sr));
		bandZjogs.forEach((e, offset) => busMap.set(e, { afterRow: r, offset }));
		spacersAfterRow[r] = bandZjogs.length;
	}

	const routes: ExtEdgeRoute[] = edges.map(edge => {
		if (edge.sr === edge.dr) return { edge, kind: "straight", x1: 0 };
		if (x1ColMap.has(edge)) return { edge, kind: "col1", x1: x1ColMap.get(edge)! };
		const bus = busMap.get(edge)!;
		return {
			edge,
			kind: "zjog",
			x1: xOutMap.get(edge)!,
			x2: xInMap.get(edge)!,
			afterRow: bus.afterRow,
			busOffset: bus.offset,
		};
	});

	return {
		mode: "general",
		width: 2 * colIdx + (compactGaps ? 4 : 6),
		edges,
		routes,
		spacersAfterRow,
	};
}

function renderGapGrid(
	plan: ExtGapPlan,
	numRows: number,
	nodeSubRow: number[],
	spacerStartSubRow: number[],
	totalSubRows: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
): { textRows: string[]; hasActiveAtNodeRow: boolean[] } {
	const w = plan.width;
	const grid: GridCell[][] = Array.from({ length: totalSubRows }, () =>
		Array.from({ length: w }, () => ({ n: false, e: false, s: false, w: false, outStates: [], inStates: [], vStates: [] })),
	);
	const hasActiveAtNodeRow = Array.from({ length: numRows }, () => false);

	const drawH = (r: number, c1: number, c2: number, state: GraphEdgeState | undefined, bucket: "out" | "in") => {
		for (let c = c1; c <= c2; c++) {
			const cell = grid[r][c];
			if (c > c1) cell.w = true;
			if (c < c2) cell.e = true;
			if (bucket === "out") cell.outStates.push(state);
			else cell.inStates.push(state);
		}
	};
	const drawV = (c: number, r1: number, r2: number, state: GraphEdgeState | undefined) => {
		const lo = Math.min(r1, r2);
		const hi = Math.max(r1, r2);
		for (let r = lo; r <= hi; r++) {
			const cell = grid[r][c];
			if (r > lo) cell.n = true;
			if (r < hi) cell.s = true;
			cell.vStates.push(state);
		}
	};

	const maxOutXByRow = Array.from({ length: numRows }, () => -1);
	const minInXByRow = Array.from({ length: numRows }, () => w);
	for (const route of plan.routes) {
		const e = route.edge;
		if (route.kind === "col1") {
			maxOutXByRow[e.sr] = Math.max(maxOutXByRow[e.sr], route.x1);
			minInXByRow[e.dr] = Math.min(minInXByRow[e.dr], route.x1);
		} else if (route.kind === "zjog") {
			maxOutXByRow[e.sr] = Math.max(maxOutXByRow[e.sr], route.x1);
			minInXByRow[e.dr] = Math.min(minInXByRow[e.dr], route.x2!);
		}
	}

	for (const route of plan.routes) {
		const e = route.edge;
		hasActiveAtNodeRow[e.sr] = true;
		hasActiveAtNodeRow[e.dr] = true;
		const leftCol = e.srcIsVirtual ? 0 : 1;
		const rightCol = e.dstIsVirtual ? w - 1 : w - 2;
		const srSub = nodeSubRow[e.sr];
		const drSub = nodeSubRow[e.dr];
		if (!e.dstIsVirtual) grid[drSub][w - 2].isArrow = true;

		if (route.kind === "straight") {
			const outEnd = Math.min(rightCol, maxOutXByRow[e.sr]);
			const inStart = Math.max(leftCol, minInXByRow[e.dr]);
			const midEnd = Math.min(rightCol, inStart);
			if (outEnd >= leftCol) {
				drawH(srSub, leftCol, outEnd, e.state, "out");
				if (outEnd < midEnd) drawH(srSub, outEnd, midEnd, e.state, "in");
			} else {
				drawH(srSub, leftCol, midEnd, e.state, "out");
			}
			if (inStart <= rightCol) drawH(srSub, inStart, rightCol, e.state, "in");
		} else if (route.kind === "col1") {
			drawH(srSub, leftCol, route.x1, e.state, "out");
			drawV(route.x1, srSub, drSub, e.state);
			drawH(drSub, route.x1, rightCol, e.state, "in");
		} else {
			const xOut = route.x1;
			const xIn = route.x2!;
			const busSub = spacerStartSubRow[route.afterRow!] + route.busOffset!;
			drawH(srSub, leftCol, xOut, e.state, "out");
			drawV(xOut, srSub, busSub, e.state);
			drawH(busSub, xOut, xIn, e.state, "out");
			drawV(xIn, busSub, drSub, e.state);
			drawH(drSub, xIn, rightCol, e.state, "in");
		}
	}

	const textRows: string[] = [];
	for (let r = 0; r < totalSubRows; r++) {
		let out = "";
		let runColor: string | undefined;
		let runText = "";
		const flushRun = () => {
			if (!runText) return;
			out += runColor ? colorize(theme, useColors, runColor, runText) : runText;
			runText = "";
		};

		for (let c = 0; c < w; c++) {
			const cell = grid[r][c];
			const mask = (cell.n ? 1 : 0) | (cell.e ? 2 : 0) | (cell.s ? 4 : 0) | (cell.w ? 8 : 0);
			let ch = " ";
			let color: string | undefined;

			if (mask !== 0) {
				const rawHState = cell.inStates.length > 0 && cell.outStates.length === 0
					? combineInEdgeStates(cell.inStates)
					: cell.outStates.length > 0 && cell.inStates.length === 0
						? combineOutEdgeStates(cell.outStates)
						: combineInEdgeStates([...cell.outStates, ...cell.inStates]);

				if (cell.isArrow) {
					ch = "▶";
					if (isLive) color = edgeColor(rawHState);
				} else if (!cell.n && !cell.s) {
					const nextCell = grid[r][c + 1];
					const nextIsArrow = nextCell?.isArrow === true;
					// Show dead cut ✗ once before ▶ or once on an initial dead source stub (from a real node, before the first junction on row r).
					const startsFromRealNode = !grid[r][0].e && !grid[r][0].n && !grid[r][0].s;
					let hasPriorJunction = false;
					for (let pc = 0; pc < c; pc++) {
						if (grid[r][pc].n || grid[r][pc].s) {
							hasPriorJunction = true;
							break;
						}
					}
					const isInitialDeadStub = startsFromRealNode && !hasPriorJunction && nextCell !== undefined && (nextCell.n || nextCell.s);
					ch = horizontalEdgeGlyph(rawHState, isLive, nextIsArrow || isInitialDeadStub);
					if (isLive) color = edgeColor(rawHState);
				} else {
					ch = BOX_GLYPH_BY_MASK[mask];
				}
			}

			if (color !== runColor) {
				flushRun();
				runColor = color;
			}
			runText += ch;
		}
		flushRun();
		textRows.push(out);
	}

	return { textRows, hasActiveAtNodeRow };
}

interface PreparedExtendedGrid {
	numCols: number;
	numRows: number;
	gridNodeAt: Array<Array<ExtNode | undefined>>;
	gapPlans: ExtGapPlan[];
	gapWidths: number[];
	hasAnnotationRow: boolean[];
	globalSpacersAfterRow: number[];
	nodeSubRow: number[];
	annSubRow: number[];
	spacerStartSubRow: number[];
	renderedGaps: Array<{ textRows: string[]; hasActiveAtNodeRow: boolean[] }>;
}

function prepareExtendedGrid(
	layout: LayoutData,
	isLive: boolean,
	useColors: boolean,
	theme: GraphTheme | undefined,
	compactGaps: boolean,
	includeLadders = true,
): PreparedExtendedGrid | null {
	const { levels, levelOf, outbound } = layout;
	const numCols = levels.length;

	let totalVirtualNodes = 0;
	for (let l = 0; l < numCols; l++) {
		for (const node of levels[l]) {
			for (const tid of outbound.get(node.id) ?? []) {
				const l2 = levelOf.get(tid);
				if (l2 !== undefined && l2 > l + 1) {
					totalVirtualNodes += l2 - l - 1;
					if (totalVirtualNodes > 100) return null;
				}
			}
		}
	}

	const { extLevels, byId } = buildExtendedLevels(layout);
	const { rowOf, numRows } = assignSparseRows(extLevels);

	const gridNodeAt: Array<Array<ExtNode | undefined>> = Array.from({ length: numCols }, () =>
		Array.from({ length: numRows }, () => undefined),
	);
	for (let l = 0; l < numCols; l++) {
		for (const node of extLevels[l]) {
			gridNodeAt[l][rowOf.get(node.id)!] = node;
		}
	}

	const gapPlans: ExtGapPlan[] = [];
	for (let l = 0; l < numCols - 1; l++) {
		const edges: ExtGapEdge[] = [];
		for (const src of extLevels[l]) {
			const sr = rowOf.get(src.id)!;
			for (const out of src.outbound) {
				const dst = byId.get(out.dstId)!;
				if (dst.level !== l + 1) continue;
				const dr = rowOf.get(dst.id)!;
				edges.push({
					srcId: src.id,
					dstId: dst.id,
					sr,
					dr,
					state: out.state,
					srcIsVirtual: src.realNode === undefined,
					dstIsVirtual: dst.realNode === undefined,
				});
			}
		}
		gapPlans.push(planGapRoute(edges, numRows, compactGaps));
	}

	const gapWidths = gapPlans.map(p => p.width);
	const hasAnnotationRow = Array.from({ length: numRows }, (_, r) =>
		gridNodeAt.some(col => Boolean(col[r]?.realNode?.loop || (includeLadders && col[r]?.realNode?.ladder))),
	);
	const globalSpacersAfterRow = Array.from({ length: Math.max(0, numRows - 1) }, (_, r) =>
		Math.max(0, ...gapPlans.map(p => p.spacersAfterRow[r] ?? 0)),
	);

	const nodeSubRow: number[] = [];
	const annSubRow: number[] = [];
	const spacerStartSubRow: number[] = [];
	let totalSubRows = 0;
	for (let r = 0; r < numRows; r++) {
		nodeSubRow.push(totalSubRows++);
		annSubRow.push(hasAnnotationRow[r] ? totalSubRows++ : -1);
		spacerStartSubRow.push(totalSubRows);
		if (r < numRows - 1) totalSubRows += globalSpacersAfterRow[r];
	}

	const renderedGaps = gapPlans.map(plan =>
		renderGapGrid(plan, numRows, nodeSubRow, spacerStartSubRow, totalSubRows, isLive, useColors, theme),
	);

	return {
		numCols,
		numRows,
		gridNodeAt,
		gapPlans,
		gapWidths,
		hasAnnotationRow,
		globalSpacersAfterRow,
		nodeSubRow,
		annSubRow,
		spacerStartSubRow,
		renderedGaps,
	};
}

function assembleExtendedLines(
	layout: LayoutData,
	prepared: PreparedExtendedGrid,
	width: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
	options: HorizontalCompactOptions = {},
): BodyLine[] | null {
	const {
		numCols,
		numRows,
		gridNodeAt,
		gapPlans,
		gapWidths,
		hasAnnotationRow,
		globalSpacersAfterRow,
		nodeSubRow,
		annSubRow,
		spacerStartSubRow,
		renderedGaps,
	} = prepared;
	const droppedVerdicts = options.droppedVerdicts;
	const droppedLadders = options.droppedLadders === true;
	const colMaxWidths = options.colMaxWidths;
	const annotationAt = (l: number, r: number) => {
		const node = gridNodeAt[l][r]?.realNode;
		return node && formatLoopAnnotation(node, useColors, theme, !droppedVerdicts?.has(node.id), !droppedLadders);
	};

	const colWidths = layout.levels.map((col, l) =>
		Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme, colMaxWidths?.[l])))),
	);

	// Keep loop annotations inside their own column when gap l has a vertical trunk crossing row r's annotation line.
	const gapHasVerticalBelowRow = (l: number, r: number): boolean =>
		gapPlans[l].edges.some(e => Math.min(e.sr, e.dr) <= r && Math.max(e.sr, e.dr) > r);

	const hasCellAt = (l: number, r: number) => gridNodeAt[l][r] !== undefined;
	for (let r = 0; r < numRows; r++) {
		if (hasAnnotationRow[r]) widenForLoopAnnotations(colWidths, gapWidths, r, annotationAt, gapHasVerticalBelowRow, hasCellAt);
	}

	const lines: BodyLine[] = [];
	for (let r = 0; r < numRows; r++) {
		const nSub = nodeSubRow[r];
		let line = "";
		const rowNodeIds: string[] = [];

		for (let l = 0; l < numCols; l++) {
			const ext = gridNodeAt[l][r];
			if (ext?.realNode) rowNodeIds.push(ext.realNode.id);
			const vChar = horizontalEdgeGlyph(ext?.virtualState, isLive);
			const vColor = edgeColor(ext?.virtualState);
			let vText = "";
			if (ext && !ext.realNode) {
				const w = colWidths[l];
				if (isLive && ext.virtualState === "dead" && ext.virtualIsFirst && w > 0) {
					vText = w === 1 ? "✗" : w === 2 ? "✗─" : `─✗${"─".repeat(w - 2)}`;
				} else {
					vText = vChar.repeat(w);
				}
			}
			const cellText = ext?.realNode
				? formatNodeText(ext.realNode, useColors, theme, colMaxWidths?.[l])
				: ext
					? colorize(theme, useColors, vColor, vText)
					: "";
			const hasMoreRight =
				gridNodeAt.slice(l + 1).some(c => c[r] !== undefined) ||
				renderedGaps.slice(l).some(g => g.textRows[nSub].trim().length > 0);
			if (l < numCols - 1) {
				if (!hasMoreRight) {
					line += cellText;
				} else {
					line += `${cellText ? padVisible(cellText, colWidths[l]) : " ".repeat(colWidths[l])}${renderedGaps[l].textRows[nSub]}`;
				}
			} else if (cellText) {
				line += cellText;
			}
		}

		const trimmedLine = line.trimEnd();
		if (visibleLength(trimmedLine) > width) return null;
		const hasAnn = hasAnnotationRow[r];
		lines.push({ text: trimmedLine, nodeIds: rowNodeIds, ...(hasAnn ? { keepWithNext: true } : {}) });

		if (hasAnn) {
			const aSub = annSubRow[r];
			let annLine = "";
			for (let l = 0; l < numCols; l++) {
				const loopText = annotationAt(l, r);
				if (l < numCols - 1) {
					const gapStr = renderedGaps[l].textRows[aSub];
					annLine += padLoopAnnotation(loopText, colWidths[l], gapWidths[l], gapStr.trim() ? gapStr : undefined);
				} else if (loopText) {
					annLine += loopText;
				}
			}
			const trimmedAnn = annLine.trimEnd();
			if (visibleLength(trimmedAnn) > width) return null;
			lines.push({ text: trimmedAnn, nodeIds: [] });
		}

		if (r < numRows - 1) {
			for (let s = 0; s < globalSpacersAfterRow[r]; s++) {
				const sSub = spacerStartSubRow[r] + s;
				let spacerLine = "";
				for (let l = 0; l < numCols - 1; l++) {
					spacerLine += " ".repeat(colWidths[l]) + renderedGaps[l].textRows[sSub];
				}
				const trimmedSpacer = spacerLine.trimEnd();
				if (visibleLength(trimmedSpacer) > width) return null;
				lines.push({ text: trimmedSpacer, nodeIds: [] });
			}
		}
	}

	return lines;
}

function edgeStateMark(state: GraphEdgeState | undefined): { mark: string; color: string } {
	if (state === "fired") return { mark: "✓", color: "success" };
	if (state === "dead") return { mark: "✗", color: "error" };
	return { mark: "…", color: "dim" };
}

// Minimum per-node budget (glyph + space + >=9 label/ellipsis chars) to compact
// multiple non-loop nodes onto a single vertical row; matches existing w=24 snapshots
// while preventing unreadable label squeezes and dropped loop badges on wider levels.
const MIN_VERTICAL_COMPACT_BUDGET = 11;
const MIN_VERTICAL_COMPACT_LABEL_CHARS = 9;

function formatVerticalNode(node: GraphViewNode, maxBudget: number, useColors: boolean, theme?: GraphTheme): string {
	const { glyph, text, full } = formatNodeParts(node, useColors, theme);
	const fullLoopWithLadder = formatLoopAnnotation(node, useColors, theme, true, true);
	if (fullLoopWithLadder && node.ladder && visibleLength(`${full} ${fullLoopWithLadder}`) <= maxBudget) {
		return `${full} ${fullLoopWithLadder}`;
	}
	const fullLoop = formatLoopAnnotation(node, useColors, theme, true, false);
	if (fullLoop && visibleLength(`${full} ${fullLoop}`) <= maxBudget) return `${full} ${fullLoop}`;

	const compactLoop = formatLoopAnnotation(node, useColors, theme, false, false);
	const loopSuffix = compactLoop ? ` ${compactLoop}` : "";
	if (visibleLength(`${full}${loopSuffix}`) <= maxBudget) return `${full}${loopSuffix}`;

	const badge = steeringBadge(node);
	const suffix = `${loopSuffix}${badge}`;
	const prefixLen = visibleLength(glyph) + 1;
	const suffixLen = visibleLength(suffix);
	const availWithBadge = maxBudget - prefixLen - suffixLen;
	// Keep loop and steering markers attached to their node; truncate the label first.
	if (suffix && availWithBadge >= (compactLoop ? 4 : 1)) {
		return `${glyph} ${truncatePlain(text, availWithBadge)}${suffix}`;
	}
	if (badge && maxBudget >= visibleLength(glyph) + visibleLength(badge)) return `${glyph}${badge}`;
	const availLabel = maxBudget - prefixLen;
	if (availLabel >= 2) {
		return `${glyph} ${truncatePlain(text, availLabel)}`;
	}
	return truncateVisible(full, maxBudget);
}

function canCompactVerticalRow(col: GraphViewNode[], perNodeBudget: number, allLabels: string[], useColors: boolean, theme?: GraphTheme): string[] | null {
	if (perNodeBudget < MIN_VERTICAL_COMPACT_BUDGET) return null;
	if (col.some(n => n.loop !== undefined)) return null;
	const rendered: string[] = [];
	const plainStems = new Set<string>();
	for (const node of col) {
		const { glyph, text } = formatNodeParts(node, useColors, theme);
		const prefixLen = visibleLength(glyph) + 1;
		const avail = perNodeBudget - prefixLen;
		if (visibleLength(text) > avail && avail < MIN_VERTICAL_COMPACT_LABEL_CHARS) return null;
		const stem = visibleLength(text) <= avail ? text : truncatePlain(text, avail);
		if (plainStems.has(stem)) return null;
		if (stem !== text && isAmbiguousTruncatedLabel(node.label ?? node.id, stem, allLabels)) return null;
		plainStems.add(stem);
		rendered.push(formatVerticalNode(node, perNodeBudget, useColors, theme));
	}
	return rendered;
}

/**
 * Render the vertical fallback: one or more wrapped rows per level, parallel nodes side by side,
 * per-node loop badges attached to their own node, and explicit edge annotations.
 */
function renderVertical(
	layout: LayoutData,
	width: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
	compactEdges = false,
): BodyLine[] {
	const lines: BodyLine[] = [];
	const safeWidth = Math.max(4, width);
	const allLabels = [...new Set(layout.levels.flat().map(node => node.label ?? node.id))];
	const nodeById = new Map<string, GraphViewNode>();
	for (const level of layout.levels) {
		for (const node of level) nodeById.set(node.id, node);
	}

	for (let l = 0; l < layout.levels.length; l++) {
		const col = layout.levels[l];
		const gap = "  ";
		const count = col.length;
		const totalGap = gap.length * Math.max(0, count - 1);
		const perNodeBudget = Math.floor((safeWidth - totalGap) / Math.max(1, count));
		const fullNodes = col.map(node => formatVerticalNode(node, safeWidth, useColors, theme));
		const fullRowWidth = fullNodes.reduce((sum, text) => sum + visibleLength(text), 0) + totalGap;
		const compactNodes = fullRowWidth > safeWidth ? canCompactVerticalRow(col, perNodeBudget, allLabels, useColors, theme) : null;

		if (fullRowWidth <= safeWidth) {
			lines.push({ text: fullNodes.join(gap), nodeIds: col.map(n => n.id) });
		} else if (compactNodes) {
			lines.push({ text: truncateVisible(compactNodes.join(gap), safeWidth), nodeIds: col.map(n => n.id) });
		} else {
			let currentItems: Array<{ id: string; text: string }> = [];
			let currentWidth = 0;
			for (let i = 0; i < col.length; i++) {
				const text = fullNodes[i];
				const itemWidth = visibleLength(text);
				const added = currentItems.length === 0 ? itemWidth : gap.length + itemWidth;
				if (currentItems.length > 0 && currentWidth + added > safeWidth) {
					lines.push({
						text: currentItems.map(item => item.text).join(gap),
						nodeIds: currentItems.map(item => item.id),
					});
					currentItems = [{ id: col[i].id, text }];
					currentWidth = itemWidth;
				} else {
					currentItems.push({ id: col[i].id, text });
					currentWidth += added;
				}
			}
			if (currentItems.length > 0) {
				lines.push({
					text: currentItems.map(item => item.text).join(gap),
					nodeIds: currentItems.map(item => item.id),
				});
			}
		}

		if (l < layout.levels.length - 1) {
			const nextCol = layout.levels[l + 1];
			const hasSkipOut = col.some(n =>
				(layout.outbound.get(n.id) ?? []).some(tid => (layout.levelOf.get(tid) ?? l + 1) > l + 1),
			);
			const hasSkipIn = nextCol.some(n =>
				n.inboundEdges.some(sid => {
					const sl = layout.levelOf.get(sid);
					return sl !== undefined && sl < l;
				}),
			);
			const isSimpleToSingleNext =
				nextCol.length === 1 &&
				!hasSkipOut &&
				!hasSkipIn &&
				col.every(n => (layout.outbound.get(n.id) ?? []).includes(nextCol[0].id));

			if (isSimpleToSingleNext && (!isLive || col.length === 1)) {
				lines.push({ text: colorize(theme, useColors, "dim", "↓"), nodeIds: [] });
			} else {
				interface TargetToken {
					plain: string;
					colored: string;
				}
				interface OutEdgeGroup {
					srcId: string;
					plain: string;
					colored: string;
					targets: TargetToken[];
				}
				const outGroups: OutEdgeGroup[] = [];
				for (const n of col) {
					const targetIds = layout.outbound.get(n.id) ?? [];
					if (targetIds.length === 0) continue;
					if (!isLive) {
						const targets = targetIds.map(tid => ({
							plain: tid,
							colored: colorize(theme, useColors, "dim", tid),
						}));
						const text = `${n.id}→${targetIds.join(",")}`;
						outGroups.push({ srcId: n.id, plain: text, colored: colorize(theme, useColors, "dim", text), targets });
					} else {
						const targets = targetIds.map(tid => {
							const { mark, color } = edgeStateMark(nodeById.get(tid)?.edgeStates?.[n.id]);
							const plain = `${tid}${mark}`;
							return { plain, colored: colorize(theme, useColors, color, plain) };
						});
						const plain = `${n.id}→${targets.map(t => t.plain).join(",")}`;
						const colored = `${colorize(theme, useColors, "dim", `${n.id}→`)}${targets.map(t => t.colored).join(colorize(theme, useColors, "dim", ","))}`;
						outGroups.push({ srcId: n.id, plain, colored, targets });
					}
				}
				if (outGroups.length === 0) {
					lines.push({ text: colorize(theme, useColors, "dim", "↓"), nodeIds: [] });
				} else {
					const commaDim = colorize(theme, useColors, "dim", ",");
					const sepDim = colorize(theme, useColors, "dim", " · ");
					let currentPlain = "↓ ";
					let currentColored = colorize(theme, useColors, "dim", "↓ ");
					let hasContent = false;
					let lineWasTargetContinuation = false;
					const flushLine = () => {
						lines.push({
							text: visibleLength(currentPlain) <= safeWidth ? currentColored : truncateVisible(currentColored, safeWidth),
							nodeIds: [],
						});
					};
					for (const group of outGroups) {
						const sepPlain = hasContent ? " · " : "";
						const candidatePlain = `${currentPlain}${sepPlain}${group.plain}`;
						if (!lineWasTargetContinuation && visibleLength(candidatePlain) <= safeWidth) {
							currentPlain = candidatePlain;
							currentColored = `${currentColored}${hasContent ? sepDim : ""}${group.colored}`;
							hasContent = true;
							continue;
						}
						if (hasContent) {
							flushLine();
							currentPlain = "  ";
							currentColored = "  ";
							hasContent = false;
							lineWasTargetContinuation = false;
						}
						if (visibleLength(`${currentPlain}${group.plain}`) <= safeWidth) {
							currentPlain = `${currentPlain}${group.plain}`;
							currentColored = `${currentColored}${group.colored}`;
							hasContent = true;
							continue;
						}
						if (compactEdges) {
							// Keep overflowing target list to 1 line using whole-ID fit + explicit +K count (never cut an ID mid-name).
							const srcPrefixPlain = `${group.srcId}→`;
							const srcPrefixColored = colorize(theme, useColors, "dim", srcPrefixPlain);
							let fitPlain = `${currentPlain}${srcPrefixPlain}`;
							let fitColored = `${currentColored}${srcPrefixColored}`;
							let taken = 0;
							for (let tIdx = 0; tIdx < group.targets.length; tIdx++) {
								const tok = group.targets[tIdx];
								const comma = tIdx === 0 ? "" : ",";
								const rem = group.targets.length - (tIdx + 1);
								const suffixPlain = rem > 0 ? `,+${rem}` : "";
								if (visibleLength(`${fitPlain}${comma}${tok.plain}${suffixPlain}`) <= safeWidth) {
									fitPlain = `${fitPlain}${comma}${tok.plain}`;
									fitColored = `${fitColored}${comma ? commaDim : ""}${tok.colored}`;
									taken = tIdx + 1;
								} else {
									break;
								}
							}
							const remaining = group.targets.length - taken;
							if (remaining > 0) {
								const marker = `${taken > 0 ? "," : ""}+${remaining}`;
								fitPlain += marker;
								fitColored += colorize(theme, useColors, "dim", marker);
							}
							currentPlain = fitPlain;
							currentColored = fitColored;
							hasContent = true;
							continue;
						}
						// Single source's target list exceeds safeWidth: wrap at comma boundaries without cutting IDs.
						const srcPrefixPlain = `${group.srcId}→`;
						const srcPrefixColored = colorize(theme, useColors, "dim", srcPrefixPlain);
						currentPlain = `${currentPlain}${srcPrefixPlain}`;
						currentColored = `${currentColored}${srcPrefixColored}`;
						for (let tIdx = 0; tIdx < group.targets.length; tIdx++) {
							const tok = group.targets[tIdx];
							const comma = tIdx === 0 ? "" : ",";
							const trailingCommaReserve = tIdx < group.targets.length - 1 ? 1 : 0;
							if (visibleLength(`${currentPlain}${comma}${tok.plain}`) + trailingCommaReserve <= safeWidth) {
								currentPlain = `${currentPlain}${comma}${tok.plain}`;
								currentColored = `${currentColored}${comma ? commaDim : ""}${tok.colored}`;
							} else {
								if (tIdx > 0 && visibleLength(currentPlain) + 1 <= safeWidth) {
									currentPlain = `${currentPlain},`;
									currentColored = `${currentColored}${commaDim}`;
								}
								flushLine();
								currentPlain = `    ${tok.plain}`;
								currentColored = `    ${tok.colored}`;
								lineWasTargetContinuation = true;
							}
						}
						hasContent = true;
					}
					if (hasContent) flushLine();
				}
			}
		}
	}

	return lines;
}

function renderHeader(model: GraphViewModel, width: number, useColors: boolean, theme?: GraphTheme): string {
	const countText = `${model.nodes.length} node${model.nodes.length === 1 ? "" : "s"}`;
	if (model.mode === "plan" || !model.runId) {
		return truncateVisible(`plan · ${model.topology} · ${countText}`, width);
	}
	const glyph = outcomeGlyph(model.outcome, useColors, theme);
	const parts = [`${glyph} run ${model.runId}`, model.topology, countText];
	if (model.outcome) parts.push(model.outcome);
	if (model.cleaned) parts.push("cleaned");
	if (model.elapsedMs !== undefined) parts.push(formatDuration(model.elapsedMs));
	return truncateVisible(parts.join(" · "), width);
}

function renderFooter(model: GraphViewModel, width: number, useColors: boolean, theme?: GraphTheme): string | undefined {
	if (model.mode === "plan" || (model.pendingCount === undefined && model.errorCount === undefined)) {
		return model.fallbackSummary ? truncateVisible(colorize(theme, useColors, "dim", model.fallbackSummary), width) : undefined;
	}
	const pending = model.pendingCount ?? 0;
	const errors = model.errorCount ?? 0;
	const errText = `${errors} error${errors === 1 ? "" : "s"}`;
	const fb = model.fallbackSummary ? ` · ${model.fallbackSummary}` : "";
	const text = `${pending} pending · ${errors > 0 ? colorize(theme, useColors, "error", errText) : errText}${fb} · bootstrap_status`;
	return truncateVisible(text, width);
}

export interface RenderedGraphLines {
	output: string;
	keptBody: BodyLine[];
	hiddenNodes: number;
}

function applyHeightCapDetailed(
	header: string,
	body: BodyLine[],
	footer: string | undefined,
	totalNodes: number,
	maxHeight: number,
	width: number,
): RenderedGraphLines {
	const cap = Math.max(1, Math.floor(maxHeight));
	if (cap === 1) return { output: header, keptBody: [], hiddenNodes: totalNodes };
	if (footer && cap === 2) return { output: `${header}\n${footer}`, keptBody: [], hiddenNodes: totalNodes };

	const overhead = footer ? 2 : 1;
	const bodyBudget = cap - overhead;
	if (body.length <= bodyBudget) {
		return {
			output: [header, ...body.map(b => b.text), ...(footer ? [footer] : [])].join("\n"),
			keptBody: body,
			hiddenNodes: 0,
		};
	}

	const baseKeep = Math.max(0, bodyBudget - 1);
	const countVisible = (sliceEnd: number): number => {
		const visible = new Set<string>();
		for (let i = 0; i < sliceEnd; i++) {
			for (const id of body[i].nodeIds) visible.add(id);
		}
		return visible.size;
	};

	// Check base keep BEFORE backing off keepWithNext so rows where all nodes already fit are never hidden.
	const baseVisible = countVisible(baseKeep);
	if (Math.max(0, totalNodes - baseVisible) === 0) {
		const trimmedBody = body.slice(0, bodyBudget);
		return {
			output: [header, ...trimmedBody.map(b => b.text), ...(footer ? [footer] : [])].join("\n"),
			keptBody: trimmedBody,
			hiddenNodes: 0,
		};
	}

	let keep = baseKeep;
	while (keep > 0 && body[keep - 1]?.keepWithNext) {
		keep--;
	}
	// Never hide an extra node solely to keep a cut row's badge.
	if (countVisible(keep) < baseVisible) {
		keep = baseKeep;
	}
	const keptBody = body.slice(0, keep);
	const hiddenNodes = Math.max(0, totalNodes - countVisible(keep));

	return {
		output: [
			header,
			...keptBody.map(b => b.text),
			truncateVisible(`+${hiddenNodes} more`, width),
			...(footer ? [footer] : []),
		].join("\n"),
		keptBody,
		hiddenNodes,
	};
}

/**
 * Render the graph and return both the final text and kept body lines with `nodeIds` metadata.
 */
export function renderGraphWithLines(model: GraphViewModel, width: number, theme?: GraphTheme): RenderedGraphLines {
	const safeWidth = Math.max(4, Math.floor(width));
	const isLive = model.mode !== "plan";
	const useColors = isLive && theme !== undefined;
	const maxHeight = model.maxHeight ?? DEFAULT_MAX_HEIGHT;

	const header = renderHeader(model, safeWidth, useColors, theme);
	const footer = renderFooter(model, safeWidth, useColors, theme);

	if (model.nodes.length === 0) {
		return applyHeightCapDetailed(header, [{ text: "(no nodes)", nodeIds: [] }], footer, 0, maxHeight, safeWidth);
	}

	const layout = computeLayout(model.nodes);
	const bodyBudget = Math.max(0, Math.floor(maxHeight) - (footer ? 2 : 1));
	const cycleHeaderLines: BodyLine[] = layout.cycleEdges.map(({ source, destination }) => ({
		text: truncateVisible(`cycle edge: ${source}→${destination}`, safeWidth), nodeIds: [],
	}));

	let cachedVertical: BodyLine[] | null = null;
	let cachedVerticalHidden: number | null = null;
	const getVertical = () => {
		if (!cachedVertical) {
			const fullVert = renderVertical(layout, safeWidth, isLive, useColors, theme, false);
			const fullRes = applyHeightCapDetailed(header, [...cycleHeaderLines, ...fullVert], footer, model.nodes.length, maxHeight, safeWidth);
			if (fullRes.hiddenNodes > 0) {
				const compactVert = renderVertical(layout, safeWidth, isLive, useColors, theme, true);
				const compactRes = applyHeightCapDetailed(header, [...cycleHeaderLines, ...compactVert], footer, model.nodes.length, maxHeight, safeWidth);
				if (compactRes.hiddenNodes < fullRes.hiddenNodes) {
					cachedVertical = compactVert;
					cachedVerticalHidden = compactRes.hiddenNodes;
				} else {
					cachedVertical = fullVert;
					cachedVerticalHidden = fullRes.hiddenNodes;
				}
			} else {
				cachedVertical = fullVert;
				cachedVerticalHidden = fullRes.hiddenNodes;
			}
		}
		return cachedVertical;
	};
	const getVerticalHidden = () => {
		if (cachedVerticalHidden === null) getVertical();
		return cachedVerticalHidden!;
	};

	const verdictDropOrder = orderVerdictNodesForDrop(layout);
	const allDroppedVerdicts = new Set(verdictDropOrder);
	const hasAnyLadder = layout.levels.some(col => col.some(n => n.ladder !== undefined));
	const allLabels = [...new Set(layout.levels.flat().map(n => n.label ?? n.id))];
	const fullColWidths = layout.levels.map(col => Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme)))));
	const floorColWidths = layout.levels.map(col => disambiguatedColFloor(col, allLabels, useColors, theme));
	// Wide graphemes (CJK/emoji) can truncate 1 column narrower than floorColWidths; use actual rendered floor widths for exact lower bound.
	const actualFloorColWidths = layout.levels.map((col, l) =>
		Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme, floorColWidths[l])))),
	);
	const allowGapAndLabelCompaction = safeWidth >= MIN_WIDTH_FOR_GAP_LABEL_COMPACTION;
	const minNormalWidth = fullColWidths.reduce((a, b) => a + b, 0) + Math.max(0, layout.levels.length - 1) * 5;
	const minPossibleFloorWidth = actualFloorColWidths.reduce((a, b) => a + b, 0) + Math.max(0, layout.levels.length - 1) * 4;
	const canTruncateAnyCol = floorColWidths.some((w, l) => w < fullColWidths[l]);

	const isAcceptableHorizontal = (candidate: BodyLine[]): boolean => {
		const totalLines = cycleHeaderLines.length + candidate.length;
		if (totalLines <= bodyBudget || bodyBudget === 0) return true;
		const hRes = applyHeightCapDetailed(header, [...cycleHeaderLines, ...candidate], footer, model.nodes.length, maxHeight, safeWidth);
		if (hRes.hiddenNodes === 0) return false; // Bottom wires severed with no +N more
		return hRes.hiddenNodes <= getVerticalHidden();
	};

	const tryDenseWithCompaction = (): BodyLine[] | null | "unsupported" => {
		if (minNormalWidth <= safeWidth) {
			// Tier (a): full labels, full verdicts & full ladder details (kept unchecked for base tier-(a) byte identity)
			const tierA = renderHorizontalDense(layout, safeWidth, isLive, useColors, theme);
			if (tierA === "unsupported") return "unsupported";
			if (tierA) return tierA;

			// Tier (a2): drop ladder details before verdicts, gaps, or node names.
			if (hasAnyLadder) {
				const tierA2 = renderHorizontalDense(layout, safeWidth, isLive, useColors, theme, {
					droppedLadders: true,
				});
				if (tierA2 === "unsupported") return "unsupported";
				if (tierA2) return tierA2;
			}

			// Tier (b): progressive verdict dropping (least important / longest first)
			for (let i = 1; i <= verdictDropOrder.length; i++) {
				const res = renderHorizontalDense(layout, safeWidth, isLive, useColors, theme, {
					droppedVerdicts: new Set(verdictDropOrder.slice(0, i)),
					...(hasAnyLadder ? { droppedLadders: true } : {}),
				});
				if (res === "unsupported") return "unsupported";
				if (res) {
					// All verdicts dropped matches base's denseNoVerdict path (exempt for base parity);
					// partial drops check isAcceptableHorizontal and continue trying further drops / tiers (c)-(d) on rejection.
					if (i === verdictDropOrder.length || isAcceptableHorizontal(res)) return res;
				}
			}
		}

		if (!allowGapAndLabelCompaction || minPossibleFloorWidth > safeWidth) return null;

		// Tier (c): narrow gaps
		const tierC = renderHorizontalDense(layout, safeWidth, isLive, useColors, theme, {
			droppedVerdicts: allDroppedVerdicts,
			...(hasAnyLadder ? { droppedLadders: true } : {}),
			compactGaps: true,
		});
		if (tierC === "unsupported") return "unsupported";
		if (tierC) return isAcceptableHorizontal(tierC) ? tierC : null;

		if (!canTruncateAnyCol) return null;

		// Tier (d): proportional label truncation down to globally disambiguated readable floor
		const tierD = fitHorizontalProportionally(fullColWidths, floorColWidths, colMaxWidths => {
			const res = renderHorizontalDense(layout, safeWidth, isLive, useColors, theme, {
				droppedVerdicts: allDroppedVerdicts,
				...(hasAnyLadder ? { droppedLadders: true } : {}),
				compactGaps: true,
				colMaxWidths,
			});
			return res === "unsupported" ? null : res;
		});
		return tierD && isAcceptableHorizontal(tierD) ? tierD : null;
	};

	const tryExtendedWithCompaction = (): BodyLine[] | null => {
		if (layout.levels.length === 0) return [];
		if (minPossibleFloorWidth > safeWidth) return null;

		let fit: BodyLine[] | null = null;
		if (minNormalWidth <= safeWidth) {
			const prepNormal = prepareExtendedGrid(layout, isLive, useColors, theme, false, true);
			if (!prepNormal) return null;
			// Tier (a)
			fit = assembleExtendedLines(layout, prepNormal, safeWidth, isLive, useColors, theme);
			const prepNoLadders = !fit && hasAnyLadder
				? prepareExtendedGrid(layout, isLive, useColors, theme, false, false)
				: prepNormal;
			// Tier (a2): drop ladder details before verdicts, gaps, or node names.
			if (!fit && hasAnyLadder && prepNoLadders) {
				fit = assembleExtendedLines(layout, prepNoLadders, safeWidth, isLive, useColors, theme, {
					droppedLadders: true,
				});
			}
			// Tier (b)
			if (!fit && prepNoLadders) {
				for (let i = 1; i <= verdictDropOrder.length; i++) {
					fit = assembleExtendedLines(layout, prepNoLadders, safeWidth, isLive, useColors, theme, {
						droppedVerdicts: new Set(verdictDropOrder.slice(0, i)),
						...(hasAnyLadder ? { droppedLadders: true } : {}),
					});
					if (fit) break;
				}
			}
		}

		if (!fit && allowGapAndLabelCompaction) {
			const prepCompact = prepareExtendedGrid(layout, isLive, useColors, theme, true, !hasAnyLadder);
			if (prepCompact) {
				// Tier (c)
				fit = assembleExtendedLines(layout, prepCompact, safeWidth, isLive, useColors, theme, {
					droppedVerdicts: allDroppedVerdicts,
					...(hasAnyLadder ? { droppedLadders: true } : {}),
				});
				// Tier (d)
				if (!fit && canTruncateAnyCol) {
					fit = fitHorizontalProportionally(fullColWidths, floorColWidths, colMaxWidths =>
						assembleExtendedLines(layout, prepCompact, safeWidth, isLive, useColors, theme, {
							droppedVerdicts: allDroppedVerdicts,
							...(hasAnyLadder ? { droppedLadders: true } : {}),
							colMaxWidths,
						}),
					);
				}
			}
		}

		return fit && isAcceptableHorizontal(fit) ? fit : null;
	};

	const denseResult = tryDenseWithCompaction();
	let body: BodyLine[] | null = null;
	if (denseResult !== "unsupported" && denseResult !== null) {
		body = denseResult;
	} else {
		// Either dense was unsupported OR dense could not fit width: retry extended layout with compaction before vertical fallback.
		body = tryExtendedWithCompaction();
	}
	if (!body) body = getVertical();
	body.unshift(...cycleHeaderLines);
	return applyHeightCapDetailed(header, body, footer, model.nodes.length, maxHeight, safeWidth);
}

/**
 * Pure deterministic graph renderer.
 *
 * Lays nodes out left-to-right by longest path from roots with crossing reduction, sparse planar
 * row alignment, skip-edge pass-through lanes, and multi-column orthogonal gap routing.
 * Falls back to a vertical wrapped layout when horizontal lanes exceed `width`,
 * and caps output height with `+N more` hidden nodes while keeping loop badge rows intact.
 */
export function renderGraph(model: GraphViewModel, width: number, theme?: GraphTheme): string {
	return renderGraphWithLines(model, width, theme).output;
}
