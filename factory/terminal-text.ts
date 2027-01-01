import { clipGraphText, type GraphTheme } from "../bootstrap/graph-view.ts";

/** Width fitting and colour for terminal status text. Text is always fitted as plain text and coloured last. */

export type Tone = "dim" | "bold" | "accent" | "success" | "warning" | "error";

export interface Row {
	text: string;
	tone?: Tone;
	/** Substrings of `text` with their own tone, in order of appearance. */
	marks?: Array<[string, Tone]>;
	/** Already fitted and coloured (Run graph rows): never refit. */
	raw?: true;
}

const SGR: Record<Tone, [number, number]> = {
	dim: [2, 22], bold: [1, 22], accent: [36, 39], success: [32, 39], warning: [33, 39], error: [31, 39],
};

export function paint(tone: string, text: string): string {
	const codes = SGR[tone as Tone];
	return codes && text ? `\u001b[${codes[0]}m${text}\u001b[${codes[1]}m` : text;
}

export const ANSI_THEME: GraphTheme = { fg: paint };

/** FORCE_COLOR wins, then a non-empty NO_COLOR, then what the stream can show. */
export function colorEnabled(env: NodeJS.ProcessEnv, stream: NodeJS.WriteStream): boolean {
	if (env.FORCE_COLOR) return env.FORCE_COLOR !== "0";
	if (env.NO_COLOR) return false;
	return Boolean(stream.isTTY && stream.hasColors?.(env));
}

export function paintRow(row: Row, color: boolean): string {
	if (row.raw || !color) return row.text;
	const base = row.tone ? (text: string) => paint(row.tone!, text) : (text: string) => text;
	let out = "";
	let from = 0;
	for (const [find, tone] of row.marks ?? []) {
		const at = find ? row.text.indexOf(find, from) : -1;
		if (at === -1) continue;
		out += base(row.text.slice(from, at)) + paint(tone, find);
		from = at + find.length;
	}
	return out + base(row.text.slice(from));
}

export function fits(text: string, width: number): boolean {
	return clipGraphText(text, width) === text;
}

export function cellWidth(text: string): number {
	let low = 0;
	let high = Math.max(1, Array.from(text).length * 2);
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (fits(text, mid)) high = mid;
		else low = mid + 1;
	}
	return low;
}

function clipWord(word: string, width: number): string {
	if (width <= 0) return "";
	if (fits(word, width)) return word;
	let prefix = clipGraphText(word, width - 1);
	// Do not show a partial count, fraction, or numeric position as if it were real.
	for (const match of word.matchAll(/\p{N}+(?:[/:.,]\p{N}+)*/gu)) {
		if (match.index < prefix.length && match.index + match[0].length > prefix.length) {
			prefix = prefix.slice(0, match.index).replace(/[#(]$/u, "");
			break;
		}
	}
	return `${prefix}…`;
}

/** Cut one line to `width` cells at a word boundary where possible, marking the cut. Leading indent is kept. */
export function fitLine(line: string, width: number): string {
	if (fits(line, width)) return line;
	const indent = /^ */u.exec(line)![0];
	let fitted = "";
	for (const word of line.trim().split(/\s+/u)) {
		const candidate = fitted ? `${fitted} ${word}` : `${indent}${word}`;
		if (fits(candidate, width - 1)) {
			fitted = candidate;
			continue;
		}
		const remaining = Math.max(0, width - cellWidth(fitted) - (fitted ? 1 : indent.length));
		const clipped = clipWord(`${word}…`, remaining);
		if (clipped && clipped !== "…") return `${fitted ? `${fitted} ` : indent}${clipped}`;
		break;
	}
	return clipGraphText(`${fitted}…`, width);
}

/** Wrap at word boundaries, indenting continuation lines two cells past the first. */
export function wrapText(text: string, width: number): string[] {
	if (fits(text, width)) return [text];
	const first = /^ */u.exec(text)![0];
	const hang = width > first.length + 12 ? `${first}  ` : "";
	const lines: string[] = [];
	let indent = width > first.length + 12 ? first : "";
	let line = "";
	for (let word of text.trim().split(/\s+/u)) {
		if (line) {
			const joined = `${line} ${word}`;
			if (fits(`${indent}${joined}`, width)) {
				line = joined;
				continue;
			}
			lines.push(`${indent}${line}`);
			indent = hang;
			line = "";
		}
		// Prefer word boundaries, but do not discard single tokens wider than the screen.
		for (let prefix = clipGraphText(word, width - indent.length); prefix && prefix !== word; prefix = clipGraphText(word, width - indent.length)) {
			lines.push(`${indent}${prefix}`);
			indent = hang;
			word = word.slice(prefix.length);
		}
		line = word;
	}
	if (line) lines.push(`${indent}${line}`);
	return lines;
}
