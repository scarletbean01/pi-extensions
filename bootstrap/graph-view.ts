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

export interface GraphViewNode {
	id: string;
	label?: string;
	inboundEdges: string[];
	state?: GraphNodeState;
	elapsedMs?: number;
	loop?: GraphLoopInfo;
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
	nodes: GraphViewNode[];
}

export interface GraphTheme {
	fg(color: string, text: string): string;
}

const DEFAULT_MAX_HEIGHT = 24;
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

function formatNodeParts(node: GraphViewNode, useColors: boolean, theme?: GraphTheme): { glyph: string; text: string; full: string } {
	const glyph = nodeGlyph(node, useColors, theme);
	const label = node.label ?? node.id;
	const elapsed = node.state === "running" && node.elapsedMs !== undefined ? ` ${formatDuration(node.elapsedMs)}` : "";
	const text = `${label}${elapsed}`;
	return { glyph, text, full: `${glyph} ${text}` };
}

function formatNodeText(node: GraphViewNode, useColors: boolean, theme?: GraphTheme): string {
	return formatNodeParts(node, useColors, theme).full;
}

function formatLoopAnnotation(node: GraphViewNode, useColors: boolean, theme?: GraphTheme, includeVerdict = true): string | undefined {
	if (!node.loop) return undefined;
	const verdict = includeVerdict && node.loop.lastVerdict ? ` (${node.loop.lastVerdict})` : "";
	return colorize(theme, useColors, "dim", `↺ ${node.loop.attempt}/${node.loop.maxAttempts}${verdict}`);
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

	const sortByBarycenter = (col: GraphViewNode[], neighbors: (n: GraphViewNode) => string[]) => {
		const scores = new Map<string, number>();
		for (const node of col) {
			const linked = neighbors(node).filter(id => rowOf.has(id));
			if (linked.length === 0) {
				scores.set(node.id, rowOf.get(node.id)!);
			} else {
				const sum = linked.reduce((acc, id) => acc + rowOf.get(id)!, 0);
				scores.set(node.id, sum / linked.length);
			}
		}
		col.sort((a, b) => {
			const diff = scores.get(a.id)! - scores.get(b.id)!;
			if (diff !== 0) return diff;
			return orderIndex.get(a.id)! - orderIndex.get(b.id)!;
		});
	};

	for (let pass = 0; pass < 2; pass++) {
		for (let l = 1; l <= maxLevel; l++) {
			sortByBarycenter(levels[l], n => n.inboundEdges);
			syncRows();
		}
		for (let l = maxLevel - 1; l >= 0; l--) {
			sortByBarycenter(levels[l], n => outbound.get(n.id) ?? []);
			syncRows();
		}
	}

	return { levels, levelOf, rowOf, outbound, cycleEdges };
}

function edgeSegment(
	state: GraphEdgeState | undefined,
	length: number,
	arrow: boolean,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
): string {
	if (!isLive) {
		return `${"─".repeat(length)}${arrow ? "▶" : ""}`;
	}
	let glyph: string;
	let color: string;
	if (state === "fired") {
		glyph = `${"─".repeat(length)}${arrow ? "▶" : ""}`;
		color = "success";
	} else if (state === "dead") {
		const bar = length <= 1 ? "✗".repeat(length) : `${"─".repeat(length - 1)}✗`;
		glyph = `${bar}${arrow ? "▶" : ""}`;
		color = "error";
	} else {
		glyph = `${"╌".repeat(length)}${arrow ? "▶" : ""}`;
		color = "dim";
	}
	return useColors && theme ? theme.fg(color, glyph) : glyph;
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

/**
 * Render the left-to-right box-drawing graph. Returns null if the layout does not fit in `width`.
 * Uses the dense fast-path whenever the graph has no multi-row/multi-skip edges, overlapping
 * gap components, or complex m x n bundles (keeping clean legacy graphs byte-identical).
 */
function renderHorizontal(
	layout: LayoutData,
	width: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
	includeVerdict = true,
): BodyLine[] | null {
	const dense = renderHorizontalDense(layout, width, isLive, useColors, theme, includeVerdict);
	if (dense !== "unsupported") return dense;
	return renderHorizontalExtended(layout, width, isLive, useColors, theme, includeVerdict);
}

function renderHorizontalDense(
	layout: LayoutData,
	width: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
	includeVerdict = true,
): BodyLine[] | null | "unsupported" {
	const { levels, levelOf, outbound } = layout;
	if (levels.length === 0) return [];

	const numCols = levels.length;
	const numRows = Math.max(...levels.map(col => col.length));
	const colWidths = levels.map(col => Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme)))));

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
				spacerAfterRow[comps[i].minR] = true;
			}
		}
		gapComponents.push(comps);

		const hasSkew = comps.some(c => c.kind === "down_skew" || c.kind === "up_skew");
		const hasStar = comps.some(c => c.kind === "star");
		const hasSkipTap = skipEdges.some(se => se.l1 === l || se.l2 === l + 1);
		gapWidths.push(hasSkew ? 12 : hasStar || hasSkipTap ? 8 : 5);
	}

	const skipEdge = skipEdges[0];
	const gapConnectorOnAnnotationRow = (l: number, r: number): string | undefined => {
		const gWidth = gapWidths[l];
		const comp = gapComponents[l].find(c => r >= c.minR && r < c.maxR);
		const hasSkipTap = r === 0 && skipEdge !== undefined && (skipEdge.l1 === l || skipEdge.l2 - 1 === l);
		if ((comp && (comp.kind === "star" || comp.kind === "down_skew" || comp.kind === "up_skew")) || hasSkipTap) {
			return gWidth === 12 ? "   │        " : "   │    ";
		}
		return undefined;
	};

	// Keep loop annotations inside their own column when gap l has a vertical trunk on row r;
	// otherwise allow spilling into gap l up to 1 space before the next column (byte-identical to base).
	for (let r = 0; r < numRows; r++) {
		let hasRightContent = false;
		for (let l = numCols - 1; l >= 0; l--) {
			const hasGapConn = l < numCols - 1 && gapConnectorOnAnnotationRow(l, r) !== undefined;
			if (hasGapConn) hasRightContent = true;
			const node = levels[l][r];
			const annotation = node && formatLoopAnnotation(node, useColors, theme, includeVerdict);
			if (!annotation) continue;
			if (hasGapConn) {
				colWidths[l] = Math.max(colWidths[l], visibleLength(annotation));
			} else if (hasRightContent) {
				colWidths[l] = Math.max(colWidths[l], visibleLength(annotation) + 1 - gapWidths[l]);
			}
			hasRightContent = true;
		}
	}

	const lines: BodyLine[] = [];

	for (let r = 0; r < numRows; r++) {
		let line = "";
		let annotationLine = "";
		let hasAnnotation = false;
		const rowNodeIds: string[] = [];

		for (let l = 0; l < numCols; l++) {
			const col = levels[l];
			const node = col[r];
			if (node) rowNodeIds.push(node.id);
			const nodeText = node ? formatNodeText(node, useColors, theme) : "";
			const hasMoreRight = levels.slice(l + 1).some(c => c[r] !== undefined);

			if (l < numCols - 1) {
				const nextCol = levels[l + 1];
				const comps = gapComponents[l];
				const comp = comps.find(c => r >= c.minR && r <= c.maxR);
				const gWidth = gapWidths[l];
				const padNode = node ? padVisible(nodeText, colWidths[l]) : " ".repeat(colWidths[l]);

				const hasSkipOut = skipEdge && skipEdge.l1 === l && r === 0;
				const hasSkipIn = skipEdge && skipEdge.l2 === l + 1 && r === 0;

				let connector = " ".repeat(gWidth);
				let hasActiveConnector = false;

				if (gWidth === 5) {
					if (comp && comp.kind === "straight") {
						connector = ` ${edgeSegment(comp.edges[0].state, 2, true, isLive, useColors, theme)} `;
						hasActiveConnector = true;
					}
				} else if (gWidth === 8) {
					if (comp && comp.kind === "straight" && !hasSkipOut && !hasSkipIn) {
						const eState = comp.edges[0].state;
						connector = ` ${edgeSegment(eState, 5, true, isLive, useColors, theme)} `;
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
						const leftArm = hasSrc ? ` ${edgeSegment(outState, 2, false, isLive, useColors, theme)}` : "   ";
						const rightArm = hasDst ? `${edgeSegment(inState, 2, true, isLive, useColors, theme)} ` : "    ";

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
				} else if (gWidth === 12 && comp) {
					if (comp.kind === "straight") {
						connector = ` ${edgeSegment(comp.edges[0].state, 9, true, isLive, useColors, theme)} `;
						hasActiveConnector = true;
					} else if (comp.kind === "star") {
						const edgesFromRow = comp.edges.filter(e => e.sr === r);
						const edgesToRow = comp.edges.filter(e => e.dr === r);
						const hasSrc = edgesFromRow.length > 0;
						const hasDst = edgesToRow.length > 0;
						const outState = combineOutEdgeStates(edgesFromRow.map(e => e.state));
						const inState = combineInEdgeStates(edgesToRow.map(e => e.state));
						const leftArm = hasSrc ? ` ${edgeSegment(outState, 2, false, isLive, useColors, theme)}` : "   ";
						const rightArm = hasDst ? `${edgeSegment(inState, 6, true, isLive, useColors, theme)} ` : "        ";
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
							connector = ` ${edgeSegment(outState, 2, false, isLive, useColors, theme)}┬${edgeSegment(topEdge.state, 6, true, isLive, useColors, theme)} `;
						} else {
							const botEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const inState = combineInEdgeStates([botEdge.state, diag.state]);
							connector = ` ${edgeSegment(botEdge.state, 6, false, isLive, useColors, theme)}┴${edgeSegment(inState, 2, true, isLive, useColors, theme)} `;
						}
						hasActiveConnector = true;
					} else if (comp.kind === "up_skew") {
						const diag = comp.edges.find(e => e.sr === comp.minR + 1 && e.dr === comp.minR)!;
						if (r === comp.minR) {
							const topEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const inState = combineInEdgeStates([topEdge.state, diag.state]);
							connector = ` ${edgeSegment(topEdge.state, 2, false, isLive, useColors, theme)}┬${edgeSegment(inState, 6, true, isLive, useColors, theme)} `;
						} else {
							const botEdge = comp.edges.find(e => e.sr === r && e.dr === r)!;
							const outState = combineOutEdgeStates([botEdge.state, diag.state]);
							connector = ` ${edgeSegment(outState, 6, false, isLive, useColors, theme)}┴${edgeSegment(botEdge.state, 2, true, isLive, useColors, theme)} `;
						}
						hasActiveConnector = true;
					}
				}

				const isRowEmptyAfter = !hasMoreRight && !hasActiveConnector;
				line += isRowEmptyAfter ? nodeText : `${padNode}${connector}`;

				const loopText = node ? formatLoopAnnotation(node, useColors, theme, includeVerdict) : undefined;
				if (loopText) hasAnnotation = true;
				const gapConn = gapConnectorOnAnnotationRow(l, r);
				if (gapConn) {
					annotationLine += `${padVisible(loopText ?? "", colWidths[l])}${gapConn}`;
				} else {
					annotationLine += padVisible(loopText ?? "", colWidths[l] + gWidth);
				}
			} else {
				if (node) line += nodeText;
				const loopText = node ? formatLoopAnnotation(node, useColors, theme, includeVerdict) : undefined;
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
					const bar = diag.state === "dead" ? colorize(theme, useColors, "error", "└─✗─┐")
						: colorize(theme, useColors, diag.state === "fired" ? "success" : "dim", diag.state === "fired" || !useColors ? "└───┐" : "└╌╌╌┐");
					spacer += `   ${bar}    `;
				} else if (comp && comp.kind === "star") {
					spacer += gWidth === 12 ? "   │        " : "   │    ";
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
		prefixWidth += colWidths[skipEdge.l1] + 3;

		let endX = 0;
		for (let l = 0; l < skipEdge.l2 - 1; l++) {
			endX += colWidths[l] + gapWidths[l];
		}
		endX += colWidths[skipEdge.l2 - 1] + 3;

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

interface ExtGapPlan {
	mode: "empty" | "straight" | "disjoint_1col" | "single_dir" | "mixed";
	width: number;
	edges: ExtGapEdge[];
	xOfSrc: Map<number, number>;       // for disjoint_1col / single_dir (single col per src, or shared x=3)
	xOutOfSrc: Map<number, number>;    // for mixed downward src
	xMidOfSrc: Map<number, number>;    // for mixed upward src
	xInOfDst: Map<number, number>;     // for mixed downward dst
	busIndexByEdge: Map<ExtGapEdge, { afterRow: number; offset: number }>;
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

	const sortExtBarycenter = (col: ExtNode[], neighbors: (n: ExtNode) => string[]) => {
		const scores = new Map<string, number>();
		for (const node of col) {
			const linked = neighbors(node).filter(id => posOf.has(id));
			if (linked.length === 0) {
				scores.set(node.id, posOf.get(node.id)!);
			} else {
				const sum = linked.reduce((acc, id) => acc + posOf.get(id)!, 0);
				scores.set(node.id, sum / linked.length);
			}
		}
		col.sort((a, b) => {
			const diff = scores.get(a.id)! - scores.get(b.id)!;
			return diff !== 0 ? diff : a.orderKey - b.orderKey;
		});
	};

	for (let pass = 0; pass < 4; pass++) {
		for (let l = 1; l < numCols; l++) {
			sortExtBarycenter(extLevels[l], n => n.inbound);
			syncPos();
		}
		for (let l = numCols - 2; l >= 0; l--) {
			sortExtBarycenter(extLevels[l], n => n.outbound.map(o => o.dstId));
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

function planGapRoute(edges: ExtGapEdge[], numRows: number): ExtGapPlan {
	const xOfSrc = new Map<number, number>();
	const xOutOfSrc = new Map<number, number>();
	const xMidOfSrc = new Map<number, number>();
	const xInOfDst = new Map<number, number>();
	const busIndexByEdge = new Map<ExtGapEdge, { afterRow: number; offset: number }>();
	const spacersAfterRow = Array.from({ length: Math.max(0, numRows - 1) }, () => 0);

	if (edges.length === 0) {
		return { mode: "empty", width: 5, edges, xOfSrc, xOutOfSrc, xMidOfSrc, xInOfDst, busIndexByEdge, spacersAfterRow };
	}

	const downward = edges.filter(e => e.sr < e.dr);
	const upward = edges.filter(e => e.sr > e.dr);
	if (downward.length === 0 && upward.length === 0) {
		return { mode: "straight", width: 5, edges, xOfSrc, xOutOfSrc, xMidOfSrc, xInOfDst, busIndexByEdge, spacersAfterRow };
	}

	// Check if all connected components are non-complex and strictly row-disjoint (can share 1 vertical track at x=3).
	const comps = classifyGapComponents(edges.map(e => ({ srcId: e.srcId, dstId: e.dstId, sr: e.sr, dr: e.dr, state: e.state })));
	const allDisjointStars = comps.every((c, i) => c.kind !== "complex" && (i === 0 || c.minR > comps[i - 1].maxR));
	if (allDisjointStars) {
		for (const e of edges) {
			if (e.sr !== e.dr) xOfSrc.set(e.sr, 3);
		}
		return { mode: "disjoint_1col", width: 8, edges, xOfSrc, xOutOfSrc, xMidOfSrc, xInOfDst, busIndexByEdge, spacersAfterRow };
	}

	// Single-direction non-straight edges (all downward or all upward): 1 column per distinct non-straight source, 0 spacers.
	if (upward.length === 0 || downward.length === 0) {
		const isDown = upward.length === 0;
		const nonStraight = isDown ? downward : upward;
		const srcs = [...new Set(nonStraight.map(e => e.sr))].sort((a, b) => (isDown ? b - a : a - b));
		srcs.forEach((sr, idx) => xOfSrc.set(sr, 3 + 2 * idx));
		return {
			mode: "single_dir",
			width: 2 * srcs.length + 6,
			edges,
			xOfSrc,
			xOutOfSrc,
			xMidOfSrc,
			xInOfDst,
			busIndexByEdge,
			spacersAfterRow,
		};
	}

	// Mixed downward and upward edges: xOut (downward srcs desc) < xMid (upward srcs asc) < xIn (downward dsts asc).
	const downSrcs = [...new Set(downward.map(e => e.sr))].sort((a, b) => b - a);
	const upSrcs = [...new Set(upward.map(e => e.sr))].sort((a, b) => a - b);
	const downDsts = [...new Set(downward.map(e => e.dr))].sort((a, b) => a - b);

	let colIdx = 0;
	for (const sr of downSrcs) xOutOfSrc.set(sr, 3 + 2 * colIdx++);
	for (const sr of upSrcs) xMidOfSrc.set(sr, 3 + 2 * colIdx++);
	for (const dr of downDsts) xInOfDst.set(dr, 3 + 2 * colIdx++);

	for (const sr of [...downSrcs].sort((a, b) => a - b)) {
		const edgesFromSr = downward.filter(e => e.sr === sr).sort((a, b) => b.dr - a.dr);
		edgesFromSr.forEach((e, offset) => busIndexByEdge.set(e, { afterRow: sr, offset }));
		spacersAfterRow[sr] = edgesFromSr.length;
	}

	return {
		mode: "mixed",
		width: 2 * colIdx + 6,
		edges,
		xOfSrc,
		xOutOfSrc,
		xMidOfSrc,
		xInOfDst,
		busIndexByEdge,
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

	// Track per-row maxOutX and minInX so straight edges split cleanly between outStates and inStates.
	const maxOutXByRow = Array.from({ length: numRows }, () => -1);
	const minInXByRow = Array.from({ length: numRows }, () => w);
	for (const e of plan.edges) {
		if (e.sr === e.dr) continue;
		if (plan.mode === "disjoint_1col" || plan.mode === "single_dir") {
			const x = plan.xOfSrc.get(e.sr)!;
			maxOutXByRow[e.sr] = Math.max(maxOutXByRow[e.sr], x);
			minInXByRow[e.dr] = Math.min(minInXByRow[e.dr], x);
		} else if (plan.mode === "mixed") {
			if (e.sr < e.dr) {
				const xo = plan.xOutOfSrc.get(e.sr)!;
				const xi = plan.xInOfDst.get(e.dr)!;
				maxOutXByRow[e.sr] = Math.max(maxOutXByRow[e.sr], xo);
				minInXByRow[e.dr] = Math.min(minInXByRow[e.dr], xi);
			} else {
				const xm = plan.xMidOfSrc.get(e.sr)!;
				maxOutXByRow[e.sr] = Math.max(maxOutXByRow[e.sr], xm);
				minInXByRow[e.dr] = Math.min(minInXByRow[e.dr], xm);
			}
		}
	}

	for (const e of plan.edges) {
		hasActiveAtNodeRow[e.sr] = true;
		hasActiveAtNodeRow[e.dr] = true;
		const leftCol = e.srcIsVirtual ? 0 : 1;
		const rightCol = e.dstIsVirtual ? w - 1 : w - 2;
		const srSub = nodeSubRow[e.sr];
		const drSub = nodeSubRow[e.dr];
		if (!e.dstIsVirtual) grid[drSub][w - 2].isArrow = true;

		if (e.sr === e.dr) {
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
			continue;
		}

		if (plan.mode === "disjoint_1col" || plan.mode === "single_dir") {
			const x = plan.xOfSrc.get(e.sr)!;
			drawH(srSub, leftCol, x, e.state, "out");
			drawV(x, srSub, drSub, e.state);
			drawH(drSub, x, rightCol, e.state, "in");
		} else if (plan.mode === "mixed") {
			if (e.sr > e.dr) {
				const xm = plan.xMidOfSrc.get(e.sr)!;
				drawH(srSub, leftCol, xm, e.state, "out");
				drawV(xm, srSub, drSub, e.state);
				drawH(drSub, xm, rightCol, e.state, "in");
			} else {
				const xo = plan.xOutOfSrc.get(e.sr)!;
				const xi = plan.xInOfDst.get(e.dr)!;
				const bus = plan.busIndexByEdge.get(e)!;
				const busSub = spacerStartSubRow[bus.afterRow] + bus.offset;
				drawH(srSub, leftCol, xo, e.state, "out");
				drawV(xo, srSub, busSub, e.state);
				drawH(busSub, xo, xi, e.state, "out");
				drawV(xi, busSub, drSub, e.state);
				drawH(drSub, xi, rightCol, e.state, "in");
			}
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
				const hState = cell.inStates.length > 0 && cell.outStates.length === 0
					? combineInEdgeStates(cell.inStates)
					: cell.outStates.length > 0 && cell.inStates.length === 0
						? combineOutEdgeStates(cell.outStates)
						: combineInEdgeStates([...cell.outStates, ...cell.inStates]);

				if (cell.isArrow) {
					ch = "▶";
					if (isLive) {
						color = hState === "fired" ? "success" : hState === "dead" ? "error" : "dim";
					}
				} else if (!cell.n && !cell.s) {
					// Horizontal segment
					const nextCell = grid[r][c + 1];
					const nextIsJunction = nextCell !== undefined && (nextCell.n || nextCell.s);
					const nextIsArrow = nextCell?.isArrow === true;
					if (isLive && hState === "dead" && (nextIsArrow || (nextIsJunction && c > 1))) {
						ch = "✗";
						color = "error";
					} else if (isLive && hState === "pending") {
						ch = "╌";
						color = "dim";
					} else {
						ch = "─";
						if (isLive) color = hState === "fired" ? "success" : hState === "dead" ? "error" : "dim";
					}
				} else {
					ch = BOX_GLYPH_BY_MASK[mask];
					// Junctions and vertical trunks remain uncolored like renderHorizontalDense.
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

function renderHorizontalExtended(
	layout: LayoutData,
	width: number,
	isLive: boolean,
	useColors: boolean,
	theme?: GraphTheme,
	includeVerdict = true,
): BodyLine[] | null {
	const { levels } = layout;
	if (levels.length === 0) return [];
	const numCols = levels.length;

	// Fast lower bound before building virtual pass-through nodes.
	const baseColWidths = levels.map(col => Math.max(0, ...col.map(n => visibleLength(formatNodeText(n, useColors, theme)))));
	const minPossibleWidth = baseColWidths.reduce((a, b) => a + b, 0) + Math.max(0, numCols - 1) * 5;
	if (minPossibleWidth > width) return null;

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

	// Plan every gap.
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
		gapPlans.push(planGapRoute(edges, numRows));
	}

	const gapWidths = gapPlans.map(p => p.width);
	const colWidths = [...baseColWidths];

	// Determine annotation rows and global spacer row counts.
	const hasAnnotationRow = Array.from({ length: numRows }, (_, r) =>
		gridNodeAt.some(col => {
			const node = col[r]?.realNode;
			return Boolean(node && formatLoopAnnotation(node, useColors, theme, includeVerdict));
		}),
	);
	const globalSpacersAfterRow = Array.from({ length: Math.max(0, numRows - 1) }, (_, r) =>
		Math.max(0, ...gapPlans.map(p => p.spacersAfterRow[r] ?? 0)),
	);

	// Keep loop annotations inside their own column when gap l has a vertical trunk crossing row r's annotation line.
	const gapHasVerticalBelowRow = (l: number, r: number): boolean =>
		gapPlans[l].edges.some(e => Math.min(e.sr, e.dr) <= r && Math.max(e.sr, e.dr) > r);

	for (let r = 0; r < numRows; r++) {
		if (!hasAnnotationRow[r]) continue;
		let hasRightContent = false;
		for (let l = numCols - 1; l >= 0; l--) {
			const hasGapConn = l < numCols - 1 && gapHasVerticalBelowRow(l, r);
			if (hasGapConn) hasRightContent = true;
			const node = gridNodeAt[l][r]?.realNode;
			const annotation = node && formatLoopAnnotation(node, useColors, theme, includeVerdict);
			if (!annotation) {
				if (gridNodeAt[l][r]) hasRightContent = true;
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

	const lines: BodyLine[] = [];
	for (let r = 0; r < numRows; r++) {
		const nSub = nodeSubRow[r];
		let line = "";
		const rowNodeIds: string[] = [];

		for (let l = 0; l < numCols; l++) {
			const ext = gridNodeAt[l][r];
			if (ext?.realNode) rowNodeIds.push(ext.realNode.id);
			const cellText = ext?.realNode
				? formatNodeText(ext.realNode, useColors, theme)
				: ext
					? edgeSegment(ext.virtualState, colWidths[l], false, isLive, useColors, theme)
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
				const node = gridNodeAt[l][r]?.realNode;
				const loopText = node ? formatLoopAnnotation(node, useColors, theme, includeVerdict) : undefined;
				if (l < numCols - 1) {
					const gapStr = renderedGaps[l].textRows[aSub];
					const gapHasContent = gapStr.trim().length > 0;
					if (gapHasContent) {
						annLine += `${padVisible(loopText ?? "", colWidths[l])}${gapStr}`;
					} else {
						annLine += padVisible(loopText ?? "", colWidths[l] + gapWidths[l]);
					}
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
	const fullLoop = formatLoopAnnotation(node, useColors, theme, true);
	if (fullLoop && visibleLength(`${full} ${fullLoop}`) <= maxBudget) return `${full} ${fullLoop}`;

	const compactLoop = formatLoopAnnotation(node, useColors, theme, false);
	const suffix = compactLoop ? ` ${compactLoop}` : "";
	if (visibleLength(`${full}${suffix}`) <= maxBudget) return `${full}${suffix}`;

	const prefixLen = visibleLength(glyph) + 1;
	const suffixLen = visibleLength(suffix);
	const availWithBadge = maxBudget - prefixLen - suffixLen;
	// Drop verdict before badge, and badge before label if even a 4-char label + badge won't fit.
	if (compactLoop && availWithBadge >= 4) {
		return `${glyph} ${truncatePlain(text, availWithBadge)}${suffix}`;
	}
	const availLabel = maxBudget - prefixLen;
	if (availLabel >= 2) {
		return `${glyph} ${truncatePlain(text, availLabel)}`;
	}
	return truncateVisible(full, maxBudget);
}

function canCompactVerticalRow(col: GraphViewNode[], perNodeBudget: number, useColors: boolean, theme?: GraphTheme): string[] | null {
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
): BodyLine[] {
	const lines: BodyLine[] = [];
	const safeWidth = Math.max(4, width);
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
		const compactNodes = fullRowWidth > safeWidth ? canCompactVerticalRow(col, perNodeBudget, useColors, theme) : null;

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
						// Single source's target list exceeds safeWidth: wrap at comma boundaries.
						const srcPrefixPlain = `${group.srcId}→`;
						const srcPrefixColored = colorize(theme, useColors, "dim", srcPrefixPlain);
						currentPlain = `${currentPlain}${srcPrefixPlain}`;
						currentColored = `${currentColored}${srcPrefixColored}`;
						for (let tIdx = 0; tIdx < group.targets.length; tIdx++) {
							const tok = group.targets[tIdx];
							const comma = tIdx === 0 ? "" : ",";
							const trailingCommaReserve = tIdx < group.targets.length - 1 ? 1 : 0;
							if (tIdx === 0 || visibleLength(`${currentPlain}${comma}${tok.plain}`) + trailingCommaReserve <= safeWidth) {
								currentPlain = `${currentPlain}${comma}${tok.plain}`;
								currentColored = `${currentColored}${comma ? commaDim : ""}${tok.colored}`;
							} else {
								if (visibleLength(currentPlain) + 1 <= safeWidth) {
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
		return undefined;
	}
	const pending = model.pendingCount ?? 0;
	const errors = model.errorCount ?? 0;
	const errText = `${errors} error${errors === 1 ? "" : "s"}`;
	const text = `${pending} pending · ${errors > 0 ? colorize(theme, useColors, "error", errText) : errText} · bootstrap_status`;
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

	let keep = Math.max(0, bodyBudget - 1);
	while (keep > 0 && body[keep - 1]?.keepWithNext) {
		keep--;
	}
	const keptBody = body.slice(0, keep);
	const visibleNodes = new Set<string>();
	for (const line of keptBody) {
		for (const id of line.nodeIds) visibleNodes.add(id);
	}
	const hiddenNodes = Math.max(0, totalNodes - visibleNodes.size);
	if (hiddenNodes === 0) {
		const trimmedBody = body.slice(0, bodyBudget);
		return {
			output: [header, ...trimmedBody.map(b => b.text), ...(footer ? [footer] : [])].join("\n"),
			keptBody: trimmedBody,
			hiddenNodes: 0,
		};
	}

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
	const hasLoopVerdict = layout.levels.some(col => col.some(n => Boolean(n.loop?.lastVerdict)));
	const bodyBudget = Math.max(0, Math.floor(maxHeight) - (footer ? 2 : 1));
	const cycleHeaderLines: BodyLine[] = layout.cycleEdges.map(({ source, destination }) => ({
		text: truncateVisible(`cycle edge: ${source}→${destination}`, safeWidth), nodeIds: [],
	}));
	const fitsWithoutSeveringBottom = (candidate: BodyLine[]): boolean => {
		const totalLines = cycleHeaderLines.length + candidate.length;
		if (totalLines <= bodyBudget || bodyBudget === 0) return true;
		const res = applyHeightCapDetailed(header, [...cycleHeaderLines, ...candidate], footer, model.nodes.length, maxHeight, safeWidth);
		return res.hiddenNodes > 0;
	};
	const hWithVerdict = renderHorizontal(layout, safeWidth, isLive, useColors, theme, true);
	let body = hWithVerdict && fitsWithoutSeveringBottom(hWithVerdict) ? hWithVerdict : null;
	if (!body && hasLoopVerdict) {
		const hNoVerdict = renderHorizontal(layout, safeWidth, isLive, useColors, theme, false);
		if (hNoVerdict && fitsWithoutSeveringBottom(hNoVerdict)) body = hNoVerdict;
	}
	if (!body) body = renderVertical(layout, safeWidth, isLive, useColors, theme);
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
