import type { ExtensionCommandContext } from "@mariozechner/pi-coding-agent";
import type { Editor as PiEditor } from "@mariozechner/pi-tui";

function sanitizeControlChar(ch: string): string {
	const code = ch.charCodeAt(0);
	if (code <= 0x1f) return String.fromCharCode(0x2400 + code);
	if (code === 0x7f) return "\u2421";
	return "?";
}

/** Replace C0/DEL/C1 controls 1-to-1 with printable BMP characters for safe TUI rendering without shifting string offsets. */
function sanitizeLineForDisplay(line: string): string {
	return line.replace(/[\x00-\x1f\x7f-\x9f]/g, sanitizeControlChar);
}

function privateEditorMethod(editor: PiEditor, name: string): ((...args: unknown[]) => unknown) | undefined {
	const method: unknown = Reflect.get(editor, name);
	if (typeof method !== "function") return undefined;
	return (...args: unknown[]) => Reflect.apply(method, editor, args);
}

function isEditorState(value: unknown): value is { lines: string[] } {
	if (value === null || typeof value !== "object") return false;
	const lines: unknown = Reflect.get(value, "lines");
	return Array.isArray(lines) && lines.every((line: unknown) => typeof line === "string");
}

function withDisplayLines<R>(editor: PiEditor, render: () => R): R {
	const state: unknown = Reflect.get(editor, "state");
	if (!isEditorState(state)) throw new Error("Pi Editor state is unavailable");
	const original = state.lines;
	Reflect.set(state, "lines", original.map(sanitizeLineForDisplay));
	try {
		return render();
	} finally {
		Reflect.set(state, "lines", original);
	}
}

function installRawBriefBehavior(editor: PiEditor, onExactSubmit?: (text: string) => void): void {
	const definePrivateMethod = (name: string, value: (...args: unknown[]) => unknown) => {
		Object.defineProperty(editor, name, { configurable: true, writable: true, value });
	};

	// render is public, so controls stay sanitized even if Pi renames its private layout methods again.
	// Cursor movement must wrap the same text that is drawn. Pi 1.11 lays out in getVisualLayout; older versions use the other two.
	for (const name of ["render", "getVisualLayout", "layoutText", "buildVisualLineMap"]) {
		const layout = privateEditorMethod(editor, name);
		if (layout) definePrivateMethod(name, (...args) => withDisplayLines(editor, () => layout(...args)));
	}
	const normalizeText = privateEditorMethod(editor, "normalizeText");
	if (normalizeText) definePrivateMethod("normalizeText", (text) => typeof text === "string" ? text : "");
	const expandPasteMarkers = privateEditorMethod(editor, "expandPasteMarkers");
	if (expandPasteMarkers) definePrivateMethod("expandPasteMarkers", (text) => typeof text === "string" ? text : "");

	const cancelAutocomplete = privateEditorMethod(editor, "cancelAutocomplete");
	const exitHistoryBrowsing = privateEditorMethod(editor, "exitHistoryBrowsing");
	const pushUndoSnapshot = privateEditorMethod(editor, "pushUndoSnapshot");
	const insertTextAtCursorInternal = privateEditorMethod(editor, "insertTextAtCursorInternal");
	if (cancelAutocomplete && exitHistoryBrowsing && pushUndoSnapshot && insertTextAtCursorInternal) {
		definePrivateMethod("handlePaste", (pastedText) => {
			if (typeof pastedText !== "string" || !pastedText) return;
			cancelAutocomplete();
			exitHistoryBrowsing();
			Reflect.set(editor, "lastAction", null);
			pushUndoSnapshot();
			insertTextAtCursorInternal(pastedText);
		});
	}

	const submitValue = privateEditorMethod(editor, "submitValue");
	if (submitValue) {
		definePrivateMethod("submitValue", () => {
			const exact = editor.getText();
			const savedOnSubmit = editor.onSubmit;
			let didSubmit = false;
			editor.onSubmit = () => { didSubmit = true; };
			try {
				submitValue();
			} finally {
				editor.onSubmit = savedOnSubmit;
			}
			if (!didSubmit) return;
			if (onExactSubmit) onExactSubmit(exact);
			else savedOnSubmit?.(exact);
		});
	} else if (onExactSubmit) {
		editor.onSubmit = (value: string) => onExactSubmit(value);
	}
}

function editorIsInPaste(editor: PiEditor): boolean {
	return Reflect.get(editor, "isInPaste") === true;
}

/**
 * Create a Pi Editor that preserves exact bracketed-paste payloads and submissions while sanitizing controls in rendered rows.
 * Pi's editing hooks are private, so the extension patches those runtime methods without weakening their public types.
 */
export function createRawBriefEditorClass(EditorBase: typeof PiEditor) {
	return class RawBriefEditor extends EditorBase {
		constructor(
			tui: ConstructorParameters<typeof PiEditor>[0],
			theme: ConstructorParameters<typeof PiEditor>[1],
			onExactSubmit?: (text: string) => void,
		) {
			super(tui, theme);
			installRawBriefBehavior(this, onExactSubmit);
		}
	};
}

/** Open an interactive plain-text editor that preserves exact bracketed-paste payloads and whitespace on submit. */
export async function openBriefEditor(ctx: ExtensionCommandContext, title: string, helpLine: string): Promise<string | undefined> {
	if (ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
		const { Container, Editor, Spacer, Text } = await import("@mariozechner/pi-tui");
		const RawBriefEditor = createRawBriefEditorClass(Editor);
		return ctx.ui.custom<string | undefined>((tui, theme, keybindings, done) => {
			const container = new Container();
			const editorTheme = {
				borderColor: (text: string) => theme.fg("border", text),
				selectList: {
					selectedPrefix: (text: string) => theme.fg("accent", text),
					selectedText: (text: string) => theme.fg("accent", text),
					description: (text: string) => theme.fg("muted", text),
					scrollInfo: (text: string) => theme.fg("dim", text),
					noMatch: (text: string) => theme.fg("warning", text),
				},
			};
			const editor = new RawBriefEditor(tui, editorTheme, (exact: string) => done(exact));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("accent", title), 1, 0));
			container.addChild(new Text(theme.fg("dim", helpLine), 1, 0));
			container.addChild(new Spacer(1));
			container.addChild(editor);
			container.addChild(new Spacer(1));
			return {
				get focused() { return editor.focused; },
				set focused(value: boolean) { editor.focused = value; },
				render: (width: number) => container.render(width),
				invalidate: () => container.invalidate(),
				handleInput: (data: string) => {
					if (!editorIsInPaste(editor) && keybindings.matches(data, "tui.select.cancel")) {
						done(undefined);
						return;
					}
					editor.handleInput(data);
				},
			};
		}, { blocked: { kind: "question", message: title } });
	}
	return ctx.ui.editor(title);
}
