import { stripTerminalControl } from "./status.ts";
import { colorEnabled, fitLine, paint } from "./terminal-text.ts";

/** Pure state and renderer for the built-in zero-dependency terminal chooser. */
export interface ChooserState {
	title: string;
	items: readonly string[];
	filter: string;
	cursor: number;
	scrollOffset: number;
	maxVisible: number;
	width: number;
}

export type ChooserEvent =
	| { type: "none"; state: ChooserState }
	| { type: "select"; index: number; state: ChooserState }
	| { type: "cancel"; state: ChooserState };

const ESC_TIMEOUT_MS = 35;

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function visibleWindow(rows: number): number {
	// Reserve lines for title, filter/help, optional scroll indicators, and shell breathing room.
	return clamp(rows - 6, 3, 20);
}

export function createChooserState(
	title: string,
	labels: readonly string[],
	options: { width?: number; rows?: number } = {},
): ChooserState {
	const width = Math.max(20, options.width ?? 80);
	const maxVisible = visibleWindow(options.rows ?? 24);
	return {
		title: stripTerminalControl(title),
		items: labels.map(stripTerminalControl),
		filter: "",
		cursor: 0,
		scrollOffset: 0,
		maxVisible,
		width,
	};
}

export function filteredIndices(state: ChooserState): number[] {
	const query = state.filter.trim().toLowerCase();
	if (!query) return state.items.map((_, index) => index);
	const result: number[] = [];
	for (let i = 0; i < state.items.length; i++) {
		if (state.items[i]!.toLowerCase().includes(query)) result.push(i);
	}
	return result;
}

function reconcileCursor(state: ChooserState, nextCursor: number): ChooserState {
	const matches = filteredIndices(state);
	if (matches.length === 0) return { ...state, cursor: 0, scrollOffset: 0 };
	const cursor = clamp(nextCursor, 0, matches.length - 1);
	let scrollOffset = clamp(state.scrollOffset, 0, Math.max(0, matches.length - state.maxVisible));
	if (cursor < scrollOffset) scrollOffset = cursor;
	else if (cursor >= scrollOffset + state.maxVisible) scrollOffset = cursor - state.maxVisible + 1;
	return { ...state, cursor, scrollOffset };
}

/** Apply a single normalized key token or character to the chooser state. */
export function applyChooserKey(state: ChooserState, key: string): ChooserEvent {
	if (key === "\x03" || key === "\x04" || key === "\x1b") {
		return { type: "cancel", state };
	}
	if (key === "\r" || key === "\n") {
		const matches = filteredIndices(state);
		if (matches.length === 0) return { type: "none", state };
		const selected = matches[clamp(state.cursor, 0, matches.length - 1)];
		return selected === undefined ? { type: "none", state } : { type: "select", index: selected, state };
	}
	if (key === "\x1b[A" || key === "\x1bOA" || key === "\x10") {
		return { type: "none", state: reconcileCursor(state, state.cursor - 1) };
	}
	if (key === "\x1b[B" || key === "\x1bOB" || key === "\x0e") {
		return { type: "none", state: reconcileCursor(state, state.cursor + 1) };
	}
	if (key === "\x1b[H" || key === "\x1b[1~" || key === "\x1bOH") {
		return { type: "none", state: reconcileCursor(state, 0) };
	}
	if (key === "\x1b[F" || key === "\x1b[4~" || key === "\x1bOF") {
		const matches = filteredIndices(state);
		return { type: "none", state: reconcileCursor(state, Math.max(0, matches.length - 1)) };
	}
	if (key === "\x1b[5~") {
		return { type: "none", state: reconcileCursor(state, state.cursor - state.maxVisible) };
	}
	if (key === "\x1b[6~") {
		return { type: "none", state: reconcileCursor(state, state.cursor + state.maxVisible) };
	}
	if (key === "\x7f" || key === "\x08") {
		const chars = Array.from(state.filter);
		if (chars.length === 0) return { type: "none", state };
		const next = { ...state, filter: chars.slice(0, -1).join("") };
		return { type: "none", state: reconcileCursor(next, 0) };
	}
	if (key === "\x15") {
		const next = { ...state, filter: "" };
		return { type: "none", state: reconcileCursor(next, 0) };
	}
	// Ignore unknown escape/control sequences.
	if (key.startsWith("\x1b")) return { type: "none", state };
	const printable = Array.from(key).filter(ch => {
		const cp = ch.codePointAt(0) ?? 0;
		return cp >= 0x20 && cp !== 0x7f && !(cp >= 0x80 && cp <= 0x9f);
	}).join("");
	if (!printable) return { type: "none", state };
	const next = { ...state, filter: state.filter + printable };
	return { type: "none", state: reconcileCursor(next, 0) };
}

/** Parse a raw stdin buffer chunk into key tokens (keeping incomplete trailing CSI/SS3 buffered). */
export function tokenizeKeyInput(buffer: string): { tokens: string[]; rest: string } {
	const tokens: string[] = [];
	let i = 0;
	while (i < buffer.length) {
		const ch = buffer[i]!;
		if (ch !== "\x1b") {
			// Group surrogate pair code points cleanly.
			const cp = buffer.codePointAt(i)!;
			const len = cp > 0xffff ? 2 : 1;
			tokens.push(buffer.slice(i, i + len));
			i += len;
			continue;
		}
		if (i + 1 >= buffer.length) {
			return { tokens, rest: buffer.slice(i) };
		}
		const next = buffer[i + 1]!;
		if (next === "[") {
			let j = i + 2;
			while (j < buffer.length && buffer.charCodeAt(j) >= 0x20 && buffer.charCodeAt(j) <= 0x3f) j++;
			if (j >= buffer.length) return { tokens, rest: buffer.slice(i) };
			tokens.push(buffer.slice(i, j + 1));
			i = j + 1;
			continue;
		}
		if (next === "O") {
			if (i + 2 >= buffer.length) return { tokens, rest: buffer.slice(i) };
			tokens.push(buffer.slice(i, i + 3));
			i += 3;
			continue;
		}
		// Standalone ESC followed by another key.
		tokens.push("\x1b");
		i += 1;
	}
	return { tokens, rest: "" };
}

function fitChooserRow(prefix: string, label: string, width: number): string {
	const full = `${prefix}${label}`;
	if (full.length <= width) return full;
	// Preserve a trailing `[state]` tag when truncating so critical state labels stay visible.
	const bracketIdx = label.lastIndexOf(" [");
	if (bracketIdx > 0 && label.endsWith("]")) {
		const body = label.slice(0, bracketIdx);
		const tag = label.slice(bracketIdx);
		const available = width - prefix.length - tag.length;
		if (available >= 6) {
			return fitLine(`${prefix}${fitLine(body, available)}${tag}`, width);
		}
	}
	return fitLine(full, width);
}

/** Render the chooser lines, every line fitted to `state.width` (no wrapping). */
export function renderChooser(state: ChooserState, color = false): string[] {
	const matches = filteredIndices(state);
	const clamped = reconcileCursor(state, state.cursor);
	const width = state.width;
	const lines: string[] = [];

	lines.push(color ? paint("bold", fitLine(clamped.title, width)) : fitLine(clamped.title, width));

	const countText = `${matches.length}/${clamped.items.length}`;
	const hint = "↑/↓ move, type to filter, Enter pick, Esc cancel";
	const filterPrefix = clamped.filter ? `Filter: ${stripTerminalControl(clamped.filter)}` : "Filter:";
	const fullFilterLine = `${filterPrefix}  [${countText}]  ${hint}`;
	const compactFilterLine = `${filterPrefix}  [${countText}]`;
	const filterText = fullFilterLine.length <= width ? fullFilterLine : compactFilterLine;
	lines.push(color ? paint("dim", fitLine(filterText, width)) : fitLine(filterText, width));

	if (matches.length === 0) {
		lines.push(fitLine("  (no matches)", width));
		return lines;
	}

	const above = clamped.scrollOffset;
	const end = Math.min(matches.length, clamped.scrollOffset + clamped.maxVisible);
	const below = matches.length - end;
	if (above > 0) {
		const text = fitLine(`  ↑ ${above} more above`, width);
		lines.push(color ? paint("dim", text) : text);
	}
	for (let pos = clamped.scrollOffset; pos < end; pos++) {
		const itemIndex = matches[pos]!;
		const selected = pos === clamped.cursor;
		const prefix = selected ? "> " : "  ";
		const row = fitChooserRow(prefix, clamped.items[itemIndex]!, width);
		lines.push(selected && color ? paint("accent", paint("bold", row)) : row);
	}
	if (below > 0) {
		const text = fitLine(`  ↓ ${below} more below`, width);
		lines.push(color ? paint("dim", text) : text);
	}
	return lines;
}

export interface RunChooserOptions {
	input?: NodeJS.ReadStream;
	output?: NodeJS.WriteStream;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}

/**
 * Draw an interactive arrow-key chooser on `stderr` (requires both `stdin` and `stderr` to be TTYs).
 * Returns the original index of the picked label, or `undefined` on Esc/Ctrl-C/EOF/signal/abort.
 */
export async function runChooser(
	title: string,
	labels: readonly string[],
	options: RunChooserOptions = {},
): Promise<number | undefined> {
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stderr;
	const env = options.env ?? process.env;
	if (!input.isTTY || !output.isTTY || labels.length === 0) return undefined;
	if (options.signal?.aborted) return undefined;

	const color = colorEnabled(env, output);
	const dimensions = () => ({
		width: Math.max(20, output.columns || 80),
		rows: Math.max(8, output.rows || 24),
	});
	let state = createChooserState(title, labels, dimensions());
	let renderedLines = 0;
	let pendingEsc = "";
	let escTimer: NodeJS.Timeout | undefined;
	let settled = false;
	const wasRaw = input.isRaw === true;

	const clearRendered = () => {
		if (renderedLines <= 0) return;
		if (renderedLines > 1) output.write(`\x1b[${renderedLines - 1}A`);
		output.write("\r\x1b[J");
		renderedLines = 0;
	};

	const draw = () => {
		clearRendered();
		const lines = renderChooser(state, color);
		output.write(lines.join("\n"));
		renderedLines = lines.length;
	};

	return await new Promise<number | undefined>(resolve => {
		const finish = (result: number | undefined) => {
			if (settled) return;
			settled = true;
			if (escTimer) {
				clearTimeout(escTimer);
				escTimer = undefined;
			}
			clearRendered();
			output.write("\x1b[?25h");
			input.off("data", onData);
			input.off("end", onCancel);
			input.off("close", onCancel);
			output.off("resize", onResize);
			process.off("SIGINT", onCancel);
			process.off("SIGTERM", onCancel);
			process.off("SIGHUP", onCancel);
			options.signal?.removeEventListener("abort", onCancel);
			try {
				if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(wasRaw);
			} catch { /* ignore if tty already closed */ }
			if (input.listenerCount("data") === 0) {
				try { input.pause(); } catch { /* ignore */ }
				try { input.unref?.(); } catch { /* ignore */ }
			}
			resolve(result);
		};

		const processTokens = (tokens: string[]) => {
			for (const token of tokens) {
				const event = applyChooserKey(state, token);
				state = event.state;
				if (event.type === "select") {
					finish(event.index);
					return;
				}
				if (event.type === "cancel") {
					finish(undefined);
					return;
				}
			}
			draw();
		};

		const onCancel = () => finish(undefined);

		const onResize = () => {
			if (settled) return;
			const { width, rows } = dimensions();
			state = reconcileCursor({ ...state, width, maxVisible: visibleWindow(rows) }, state.cursor);
			draw();
		};

		const onData = (chunk: Buffer | string) => {
			if (settled) return;
			if (escTimer) {
				clearTimeout(escTimer);
				escTimer = undefined;
			}
			const combined = pendingEsc + chunk.toString("utf8");
			pendingEsc = "";
			const { tokens, rest } = tokenizeKeyInput(combined);
			if (rest) {
				pendingEsc = rest;
				if (rest === "\x1b") {
					escTimer = setTimeout(() => {
						escTimer = undefined;
						pendingEsc = "";
						if (!settled) finish(undefined);
					}, ESC_TIMEOUT_MS);
				}
			}
			if (tokens.length > 0) processTokens(tokens);
		};

		try {
			if (input.isTTY && typeof input.setRawMode === "function") input.setRawMode(true);
		} catch {
			resolve(undefined);
			return;
		}
		input.ref?.();
		input.resume();
		output.write("\x1b[?25l");
		input.on("data", onData);
		input.on("end", onCancel);
		input.on("close", onCancel);
		output.on("resize", onResize);
		process.on("SIGINT", onCancel);
		process.on("SIGTERM", onCancel);
		process.on("SIGHUP", onCancel);
		options.signal?.addEventListener("abort", onCancel, { once: true });
		draw();
	});
}
