import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import vm from "node:vm";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-mat-guard-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

function stripCssComments(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function splitSelectorList(header: string): string[] {
	const parts: string[] = [];
	let cur = "";
	let parenDepth = 0;
	let bracketDepth = 0;
	for (const ch of header) {
		if (ch === "(") parenDepth++;
		else if (ch === ")" && parenDepth > 0) parenDepth--;
		else if (ch === "[") bracketDepth++;
		else if (ch === "]" && bracketDepth > 0) bracketDepth--;
		if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
			const trimmed = cur.trim().replace(/\s+/g, " ");
			if (trimmed) parts.push(trimmed);
			cur = "";
		} else {
			cur += ch;
		}
	}
	const tail = cur.trim().replace(/\s+/g, " ");
	if (tail) parts.push(tail);
	return parts;
}

function analyzeCss(css: string): { selectors: string[]; atRules: string[] } {
	const clean = stripCssComments(css);
	const selectors: string[] = [];
	const atRules: string[] = [];
	let buf = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	const stack: Array<"at-group" | "at-skip" | "rule"> = [];

	const recordAtRule = (rawHeader: string) => {
		const trimmed = rawHeader.trim().replace(/\s+/g, " ");
		if (!trimmed.startsWith("@")) return;
		const m = /^@([a-z0-9_-]+)/i.exec(trimmed);
		atRules.push(m ? `@${m[1].toLowerCase()}` : "@");
	};

	for (let i = 0; i < clean.length; i++) {
		const ch = clean[i];
		const top = stack[stack.length - 1];
		const inHeaderOrRule = top !== "at-skip";

		if (inHeaderOrRule && quote) {
			buf += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (inHeaderOrRule && (ch === "'" || ch === '"')) {
			quote = ch;
			buf += ch;
			continue;
		}

		if (ch === "{") {
			const header = buf.trim().replace(/\s+/g, " ");
			buf = "";
			if (!inHeaderOrRule) {
				stack.push("at-skip");
			} else if (header.startsWith("@")) {
				recordAtRule(header);
				if (/^@(?:media|supports|layer)(?=$|[\s(])/i.test(header)) {
					stack.push("at-group");
				} else {
					stack.push("at-skip");
				}
			} else {
				const parsed = splitSelectorList(header);
				if (parsed.length) {
					for (const sel of parsed) selectors.push(sel);
				} else if (top === "rule") {
					selectors.push("{}");
				}
				stack.push("rule");
			}
		} else if (ch === ";") {
			if (inHeaderOrRule) {
				if (top !== "rule") recordAtRule(buf);
				buf = "";
			}
		} else if (ch === "}") {
			buf = "";
			stack.pop();
		} else if (inHeaderOrRule) {
			buf += ch;
		}
	}
	if (buf.trim().startsWith("@")) {
		recordAtRule(buf);
	}
	return { selectors, atRules };
}

function extractCssSelectors(css: string): string[] {
	return analyzeCss(css).selectors;
}

function extractCssClassNames(css: string): Set<string> {
	const classes = new Set<string>();
	for (const sel of extractCssSelectors(css)) {
		for (const m of sel.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/g)) {
			classes.add(m[1]);
		}
	}
	return classes;
}

function extractHtmlClasses(html: string): Set<string> {
	const classes = new Set<string>();
	for (const m of html.matchAll(/\bclass\s*=\s*"([^"]*)"/gi)) {
		for (const cls of m[1].split(/\s+/)) {
			if (cls) classes.add(cls);
		}
	}
	return classes;
}

function extractAppStaticAndComposedClasses(appCode: string): Set<string> {
	const found = new Set<string>();
	const addList = (raw: string) => {
		for (const cls of raw.split(/\s+/)) {
			if (cls) found.add(cls);
		}
	};

	const toneBlock = /const TONE_PALETTE_CLASSES = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(appCode);
	if (toneBlock) {
		for (const m of toneBlock[1].matchAll(/:\s*"([^"]+)"/g)) {
			addList(m[1]);
		}
	}

	for (const m of appCode.matchAll(/\.classList\.(?:add|remove|toggle)\(\s*"([^"]+)"/g)) {
		addList(m[1]);
	}

	for (const m of appCode.matchAll(/\bclass:\s*"([^"]+)"/g)) {
		addList(m[1]);
	}

	// Capture string literals inside `class: <ternary>` expressions and `setAttrIfChanged(..., "class", ...)` / `buildLink(..., "cls")`
	for (const m of appCode.matchAll(/buildLink\([^)]*,\s*"([^"]+)"\s*\)/g)) {
		addList(m[1]);
	}
	for (const m of appCode.matchAll(/\bclass:\s*[^,\n}]+?\?\s*"([^"]+)"\s*:\s*"([^"]*)"/g)) {
		addList(m[1]);
		addList(m[2]);
	}

	// Capture literal class tokens in template strings (including ternary branches inside `${...}`),
	// and explicitly expand known composed class families.
	for (const m of appCode.matchAll(/\b(?:class|gClass|pathClass)\s*:\s*`([^`]+)`/g)) {
		const tmpl = m[1];
		for (const exprMatch of tmpl.matchAll(/\$\{([^}]+)\}/g)) {
			for (const ternMatch of exprMatch[1].matchAll(/\?\s*"([^"]*)"\s*:\s*"([^"]*)"/g)) {
				addList(ternMatch[1]);
				addList(ternMatch[2]);
			}
		}
		for (const token of tmpl.replace(/\$\{[^}]+\}/g, " ").split(/\s+/)) {
			if (token && !token.endsWith("-")) {
				found.add(token);
			}
		}
	}
	if (appCode.includes("edge-${st}")) {
		for (const st of ["pending", "fired", "dead", "unknown"]) found.add(`edge-${st}`);
	}
	if (appCode.includes("edge-allow-partial")) found.add("edge-allow-partial");
	if (appCode.includes("status-${n.status")) {
		for (const st of ["pending", "waiting", "running", "succeeded", "partial", "failed", "blocked", "skipped", "cancelled", "needs_attention", "unknown"]) {
			found.add(`status-${st}`);
		}
	}
	return found;
}

const PERMANENT_CLASS_ALLOWLIST = new Set([
	// 1. Run graph SVG
	"graph-svg",
	"graph-edges-layer",
	"graph-nodes-layer",
	"edge-dep",
	"edge-allow-partial",
	"edge-pending",
	"edge-fired",
	"edge-dead",
	"edge-unknown",
	"edge-feedback",
	"edge-label-bg",
	"edge-label-text",
	"graph-node",
	"node-box",
	"node-title",
	"node-status-line",
	"node-meta-line",
	"selected",
	"status-pending",
	"status-waiting",
	"status-running",
	"status-succeeded",
	"status-partial",
	"status-failed",
	"status-blocked",
	"status-skipped",
	"status-cancelled",
	"status-needs_attention",
	"status-unknown",
	// 3. Skip link and screen-reader-only text
	"skip-link",
	"sr-only",
	// 5. Drawer open state
	"open",
	// 7. Table scroll wrapper
	"table-wrap",
	// 9. Wrapping for long identifiers
	"mono",
	"output-text",
	"steering-notes",
	"steering-note-list",
	"steering-note",
	"steering-note-heading",
	"steering-note-meta",
	"steering-note-text",
	"metrics-summary-card",
	"metrics-token-ledger",
	"metrics-outcomes",
]);

const TEMPORARY_LEGACY_CLASS_ALLOWLIST = new Set<string>();

const PERMANENT_STYLE_SELECTORS_BY_CATEGORY = {
	// 1. Run graph SVG, using Materialize palette hex values
	category1RunGraphSvg: [
		"svg.graph-svg",
		".edge-dep",
		".edge-dep.edge-allow-partial",
		".edge-dep.edge-dead",
		".edge-dep.edge-fired",
		".edge-feedback",
		".edge-label-bg",
		".edge-label-text",
		".graph-node",
		".graph-node rect.node-box",
		".graph-node.status-running rect.node-box",
		".graph-node.status-succeeded rect.node-box",
		".graph-node.status-waiting rect.node-box",
		".graph-node.status-partial rect.node-box",
		".graph-node.status-blocked rect.node-box",
		".graph-node.status-failed rect.node-box",
		".graph-node.status-needs_attention rect.node-box",
		".graph-node.selected rect.node-box",
		".graph-node:focus rect.node-box",
		".graph-node text",
		".node-title",
		".node-status-line",
		".node-meta-line",
	],
	// 2. Focus outlines
	category2FocusOutlines: [
		"a:focus-visible",
		"button:focus-visible",
		"input:focus-visible",
		"select:focus-visible",
		"summary:focus-visible",
		"[tabindex]:focus-visible",
		"nav a:focus-visible",
		"nav button:focus-visible",
		".sidenav .collection-item.active:focus-visible",
	],
	// 3. Skip link and screen-reader-only text
	category3SkipAndSrOnly: [
		".skip-link",
		".skip-link:focus",
		".sr-only",
	],
	// 4. Reduced motion
	category4ReducedMotion: [
		"*",
		"*::before",
		"*::after",
	],
	// 5. Drawer open/closed state, overlay visibility, 300px content offset
	category5DrawerAndOffset: [
		"header",
		"main",
		".sidenav-overlay",
		".sidenav.sidenav-fixed:not(.open)",
		".sidenav.sidenav-fixed.open",
		".sidenav-overlay:not([hidden])",
	],
	// 6. Accordion body shown when open, and native open/closed marker kept
	category6Accordion: [
		"details[open] > .collapsible-body",
		"summary.collapsible-header",
	],
	// 7. Table scroll wrapper
	category7TableScroll: [
		".table-wrap",
		".table-wrap .chip",
	],
	// 8. Heading sizes: h1-h4 use v1's own h5/h6 sizes and margins; levels are unchanged
	category8HeadingSizes: [
		"h1",
		"h2",
		"h3",
		"h4",
		"nav h1.brand-logo",
	],
	// 9. Wrapping for long identifiers
	category9Wrapping: [
		"code",
		".mono",
		"#content .btn",
		"#content .btn-flat",
		".collection .collection-item",
		"dd",
		".chip", // allow long server-supplied chip labels to wrap at narrow viewports
		".output-text",
		".steering-note-list",
		".steering-note-heading",
		".steering-note-meta",
	],
	// 10. Contrast fixes and content-link underlines
	category10ContrastAndUnderlines: [
		"#content a:not(.btn):not(.btn-flat)",
		"#content a:not(.btn):not(.btn-flat):hover",
	],
};

const TEMPORARY_LEGACY_STYLE_SELECTORS = new Set<string>();

// Classes toggled dynamically at runtime that must remain allowed in style.css selectors.
const EXPLICIT_RUNTIME_CSS_CLASSES = new Set<string>([
	"open",
]);

function validateClassesAgainstAllowlist(usedClasses: Iterable<string>, materializeClasses: Set<string>): void {
	const unknown: string[] = [];
	for (const cls of usedClasses) {
		if (!materializeClasses.has(cls) && !PERMANENT_CLASS_ALLOWLIST.has(cls) && !TEMPORARY_LEGACY_CLASS_ALLOWLIST.has(cls)) {
			unknown.push(cls);
		}
	}
	assert.deepEqual(unknown, [], `Unexpected classes not in materialize.min.css or allowlist: ${unknown.join(", ")}`);
}

const ALLOWED_LOCAL_AT_RULES = new Set(["@media", "@supports"]);

function validateLocalSelectorsAgainstAllowlist(localCss: string): void {
	assert.doesNotMatch(localCss, /--fv-[a-z0-9-]+/i, "style.css must not contain --fv-* tokens");
	assert.doesNotMatch(localCss, /font-family\s*:\s*system-ui/i, "style.css must not override Materialize font-family");

	const { selectors, atRules } = analyzeCss(localCss);
	const unexpectedAtRules = atRules.filter((at) => !ALLOWED_LOCAL_AT_RULES.has(at));
	assert.deepEqual(unexpectedAtRules, [], `Unexpected at-rules in style.css (only @media and @supports allowed): ${unexpectedAtRules.join(", ")}`);

	const permanentAllowed = new Set(Object.values(PERMANENT_STYLE_SELECTORS_BY_CATEGORY).flat());
	const unexpected = selectors.filter((sel) => !permanentAllowed.has(sel) && !TEMPORARY_LEGACY_STYLE_SELECTORS.has(sel));
	assert.deepEqual(unexpected, [], `Unexpected selectors in style.css not on allowlist: ${unexpected.join(", ")}`);
}

function validateNoStaleTemporaryEntries(localCss: string, usedClasses: Set<string>): void {
	assert.equal(TEMPORARY_LEGACY_CLASS_ALLOWLIST.size, 0, "TEMPORARY_LEGACY_CLASS_ALLOWLIST must be empty in Slice 3");
	assert.equal(TEMPORARY_LEGACY_STYLE_SELECTORS.size, 0, "TEMPORARY_LEGACY_STYLE_SELECTORS must be empty in Slice 3");

	const cssSelectors = new Set(extractCssSelectors(localCss));
	const staleSelectors = [...TEMPORARY_LEGACY_STYLE_SELECTORS].filter((sel) => !cssSelectors.has(sel));
	assert.deepEqual(
		staleSelectors,
		[],
		`Stale entries in TEMPORARY_LEGACY_STYLE_SELECTORS not present in style.css: ${staleSelectors.join(", ")}`,
	);

	const staleClasses = [...TEMPORARY_LEGACY_CLASS_ALLOWLIST].filter((cls) => !usedClasses.has(cls));
	assert.deepEqual(
		staleClasses,
		[],
		`Stale entries in TEMPORARY_LEGACY_CLASS_ALLOWLIST not present in used classes: ${staleClasses.join(", ")}`,
	);

	const deadAllowlistedSelectors = Object.values(PERMANENT_STYLE_SELECTORS_BY_CATEGORY)
		.flat()
		.filter((sel) => !cssSelectors.has(sel));
	assert.deepEqual(
		deadAllowlistedSelectors,
		[],
		`Dead selectors in PERMANENT_STYLE_SELECTORS_BY_CATEGORY not present in style.css: ${deadAllowlistedSelectors.join(", ")}`,
	);
}

function validateStyleClassesUsed(localCss: string, usedClasses: Set<string>): void {
	const deadClasses: string[] = [];
	for (const cls of extractCssClassNames(localCss)) {
		if (!usedClasses.has(cls) && !EXPLICIT_RUNTIME_CSS_CLASSES.has(cls)) {
			deadClasses.push(cls);
		}
	}
	assert.deepEqual(
		deadClasses,
		[],
		`Dead CSS classes in style.css not found in used classes or EXPLICIT_RUNTIME_CSS_CLASSES: ${deadClasses.join(", ")}`,
	);
}

/* ---------- DOM Test Harness (reusing existing fake-DOM + node:vm seam) ---------- */

class FakeNode {
	parentNode: FakeNode | null = null;
	remove() {
		if (this.parentNode && "children" in this.parentNode) {
			const parent = this.parentNode as FakeElement;
			parent.children = parent.children.filter((c) => c !== this);
			this.parentNode = null;
		}
	}
}

class FakeTextNode extends FakeNode {
	nodeType = 3;
	#text: string;
	constructor(text: string) {
		super();
		this.#text = String(text);
	}
	get textContent() { return this.#text; }
	set textContent(v: string) { this.#text = String(v); }
}

class FakeElement extends FakeNode {
	nodeType = 1;
	tagName: string;
	namespaceURI: string | null;
	children: FakeNode[] = [];
	attributes = new Map<string, string>();
	listeners = new Map<string, Array<(e: any) => void>>();
	style: Record<string, string> = {};
	offsetLeft = 0;
	offsetWidth = 90;
	value = "";
	disabled = false;
	selected = false;
	open = false;
	inert = false;
	clientWidth = 800;
	#ownerDoc: { activeElement: FakeNode } | null = null;
	classList: {
		add: (...cls: string[]) => void;
		remove: (...cls: string[]) => void;
		toggle: (cls: string, force?: boolean) => boolean;
		contains: (cls: string) => boolean;
	};
	dataset: Record<string, string>;

	constructor(tagName: string, namespaceURI: string | null = null, ownerDoc: { activeElement: FakeNode } | null = null) {
		super();
		this.tagName = tagName.toLowerCase();
		this.namespaceURI = namespaceURI;
		this.#ownerDoc = ownerDoc;
		const attrs = this.attributes;
		const getClasses = () => (attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
		const setClasses = (list: string[]) => {
			if (list.length) attrs.set("class", list.join(" "));
			else attrs.delete("class");
		};
		this.classList = {
			add: (...cls) => {
				const set = new Set(getClasses());
				for (const c of cls) set.add(c);
				setClasses([...set]);
			},
			remove: (...cls) => {
				const drop = new Set(cls);
				setClasses(getClasses().filter((c) => !drop.has(c)));
			},
			toggle: (cls, force) => {
				const set = new Set(getClasses());
				const next = force === undefined ? !set.has(cls) : Boolean(force);
				if (next) set.add(cls);
				else set.delete(cls);
				setClasses([...set]);
				return next;
			},
			contains: (cls) => getClasses().includes(cls),
		};
		this.dataset = new Proxy({}, {
			get(_t, prop) {
				if (typeof prop !== "string") return undefined;
				return attrs.get(`data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`);
			},
			set(_t, prop, val) {
				if (typeof prop !== "string") return false;
				attrs.set(`data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`, String(val));
				return true;
			},
		});
	}

	get id() { return this.attributes.get("id") ?? ""; }
	set id(v: string) { this.attributes.set("id", String(v)); }
	get firstChild() { return this.children[0] ?? null; }
	get lastChild() { return this.children[this.children.length - 1] ?? null; }
	get textContent(): string {
		return this.children.map((c) => (c as FakeTextNode | FakeElement).textContent).join("");
	}
	set textContent(v: string) {
		this.children = v === "" ? [] : [new FakeTextNode(String(v))];
	}
	setAttribute(k: string, v: string) {
		this.attributes.set(k, String(v));
		if (k === "value") this.value = String(v);
		if (k === "open") this.open = true;
		if (k === "inert") this.inert = true;
	}
	getAttribute(k: string) { return this.attributes.has(k) ? this.attributes.get(k)! : null; }
	removeAttribute(k: string) {
		this.attributes.delete(k);
		if (k === "open") this.open = false;
		if (k === "inert") this.inert = false;
	}
	hasAttribute(k: string) { return this.attributes.has(k); }
	append(...nodes: Array<FakeNode | string>) {
		for (const n of nodes) {
			const child = typeof n === "string" ? new FakeTextNode(n) : n;
			child.remove();
			child.parentNode = this;
			this.children.push(child);
		}
	}
	insertBefore(newNode: FakeNode, refNode: FakeNode | null) {
		newNode.remove();
		newNode.parentNode = this;
		if (!refNode) {
			this.children.push(newNode);
			return newNode;
		}
		const idx = this.children.indexOf(refNode);
		if (idx === -1) this.children.push(newNode);
		else this.children.splice(idx, 0, newNode);
		return newNode;
	}
	replaceChildren(...nodes: Array<FakeNode | string>) {
		for (const ch of this.children) ch.parentNode = null;
		this.children = [];
		this.append(...nodes);
	}
	addEventListener(type: string, fn: (e: any) => void) {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}
	removeEventListener(type: string, fn: (e: any) => void) {
		const list = this.listeners.get(type);
		if (list) this.listeners.set(type, list.filter((f) => f !== fn));
	}
	contains(other: FakeNode | null): boolean {
		let cur = other;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentNode;
		}
		return false;
	}
	focus() {
		if (this.#ownerDoc) this.#ownerDoc.activeElement = this;
	}
	scrollIntoView() {}
	closest(sel: string) {
		let cur: FakeNode | null = this;
		while (cur) {
			if (cur instanceof FakeElement && matchesSelector(cur, sel)) return cur;
			cur = cur.parentNode;
		}
		return null;
	}
	setPointerCapture() {}
	querySelectorAll(sel: string): FakeElement[] {
		const out: FakeElement[] = [];
		const walk = (node: FakeNode) => {
			if (node instanceof FakeElement) {
				if (matchesSelector(node, sel)) out.push(node);
				for (const ch of node.children) walk(ch);
			}
		};
		for (const ch of this.children) walk(ch);
		return out;
	}
	querySelector(sel: string): FakeElement | null {
		return this.querySelectorAll(sel)[0] ?? null;
	}
}

function matchesSelector(el: FakeElement, sel: string): boolean {
	for (const part of sel.split(",")) {
		const s = part.trim();
		if (s.startsWith("#") && el.id === s.slice(1)) return true;
		if (s.startsWith(".") && el.classList.contains(s.slice(1))) return true;
		if (s === "[data-view]" && el.hasAttribute("data-view")) return true;
		if (s === "a[href]" && el.tagName === "a" && el.hasAttribute("href")) return true;
		if (s === "button:not([disabled])" && el.tagName === "button" && !el.disabled && !el.hasAttribute("disabled")) return true;
		if (/^[a-z]+$/i.test(s) && el.tagName === s.toLowerCase()) return true;
	}
	return false;
}

function collectAllElements(rootEl: FakeElement): FakeElement[] {
	const out: FakeElement[] = [];
	const walk = (n: FakeNode) => {
		if (n instanceof FakeElement) {
			out.push(n);
			for (const ch of n.children) walk(ch);
		}
	};
	walk(rootEl);
	return out;
}

type FetchHandler = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

function bootShellApp(
	viewerUrl: string,
	safeCode: string,
	appCode: string,
	initialSearch: string,
	fetchHandler: FetchHandler,
	options: { narrow?: boolean; afterSafe?: (context: any) => void } = {},
) {
	const docListeners = new Map<string, Array<(e: any) => void>>();
	const winListeners = new Map<string, Array<(e: any) => void>>();
	let isNarrow = Boolean(options.narrow);

	const body = new FakeElement("body");
	const documentElement = new FakeElement("html");
	const fakeDocument: any = {
		body,
		documentElement,
		activeElement: body,
		hidden: false,
		createElement: (tag: string) => new FakeElement(tag, null, fakeDocument),
		createElementNS: (ns: string, tag: string) => new FakeElement(tag, ns, fakeDocument),
		createTextNode: (txt: string) => new FakeTextNode(txt),
		getElementById: (id: string) => collectAllElements(body).find((e) => e.id === id) ?? null,
		querySelector: (sel: string) => body.querySelector(sel),
		querySelectorAll: (sel: string) => body.querySelectorAll(sel),
		addEventListener: (type: string, fn: (e: any) => void) => {
			const list = docListeners.get(type) ?? [];
			list.push(fn);
			docListeners.set(type, list);
		},
	};

	const skipLink = new FakeElement("a", null, fakeDocument);
	skipLink.setAttribute("class", "skip-link");
	skipLink.setAttribute("href", "#main-content");

	const header = new FakeElement("header", null, fakeDocument);
	const viewsNav = new FakeElement("nav", null, fakeDocument);
	viewsNav.setAttribute("class", "nav-extended blue-grey darken-3");
	viewsNav.setAttribute("aria-label", "Views");
	const menuToggle = new FakeElement("button", null, fakeDocument);
	menuToggle.id = "menu-toggle";
	menuToggle.setAttribute("class", "btn-flat white-text sidenav-trigger hide-on-large-only");
	menuToggle.setAttribute("aria-expanded", "false");
	menuToggle.setAttribute("aria-controls", "sidebar");
	const headerScope = new FakeElement("span", null, fakeDocument);
	headerScope.id = "header-scope";
	headerScope.setAttribute("class", "right hide-on-med-and-down");
	const tabsList = new FakeElement("ul", null, fakeDocument);
	tabsList.setAttribute("class", "tabs tabs-transparent");

	const viewNames = ["factories", "live", "inspect", "queue", "receipts", "requests", "proposals", "metrics"];
	viewNames.forEach((v, idx) => {
		const li = new FakeElement("li", null, fakeDocument);
		li.setAttribute("class", "tab");
		li.offsetLeft = idx * 110;
		li.offsetWidth = 100 + idx * 5;
		const tab = new FakeElement("a", null, fakeDocument);
		tab.setAttribute("data-view", v);
		li.append(tab);
		tabsList.append(li);
	});
	const tabIndicator = new FakeElement("li", null, fakeDocument);
	tabIndicator.setAttribute("class", "indicator");
	tabsList.append(tabIndicator);
	viewsNav.append(menuToggle, headerScope, tabsList);
	header.append(viewsNav);

	const drawerBackdrop = new FakeElement("div", null, fakeDocument);
	drawerBackdrop.id = "drawer-backdrop";
	drawerBackdrop.setAttribute("class", "sidenav-overlay");
	drawerBackdrop.setAttribute("hidden", "");

	const sidebar = new FakeElement("aside", null, fakeDocument);
	sidebar.id = "sidebar";
	sidebar.setAttribute("class", "sidenav sidenav-fixed");
	const drawerClose = new FakeElement("button", null, fakeDocument);
	drawerClose.id = "drawer-close";
	drawerClose.setAttribute("class", "btn-flat teal-text text-darken-3 hide-on-large-only right");
	const factoriesNav = new FakeElement("div", null, fakeDocument);
	factoriesNav.setAttribute("role", "navigation");
	factoriesNav.setAttribute("aria-label", "Factories");
	const factoriesList = new FakeElement("div", null, fakeDocument);
	factoriesList.id = "factories-list";
	factoriesList.setAttribute("class", "collection");
	factoriesNav.append(factoriesList);
	sidebar.append(drawerClose, factoriesNav);

	const mainContent = new FakeElement("main", null, fakeDocument);
	mainContent.id = "main-content";
	const viewHeading = new FakeElement("h2", null, fakeDocument);
	viewHeading.id = "view-heading";
	const factorySubtitle = new FakeElement("p", null, fakeDocument);
	factorySubtitle.id = "factory-subtitle";
	const content = new FakeElement("section", null, fakeDocument);
	content.id = "content";
	content.setAttribute("aria-busy", "false");
	mainContent.append(viewHeading, factorySubtitle, content);

	body.append(skipLink, header, drawerBackdrop, sidebar, mainContent);

	const pushHistory: string[] = [];
	const locationObj = { origin: viewerUrl, pathname: "/", search: initialSearch };
	const mqlListeners: Array<() => void> = [];
	let nextTimerId = 1;
	const timers = new Map<number, () => void>();
	const fakeSetTimeout = (fn: () => void, _ms = 0) => {
		const id = nextTimerId++;
		timers.set(id, fn);
		return id;
	};
	const fakeClearTimeout = (id: number) => {
		timers.delete(id);
	};

	const context: Record<string, any> = {
		URL,
		URLSearchParams,
		Object,
		Set,
		Map,
		Array,
		String,
		Boolean,
		Number,
		Math,
		Promise,
		Error,
		TypeError,
		AbortController,
		Node: FakeNode,
		Element: FakeElement,
		document: fakeDocument,
		location: locationObj,
		history: {
			pushState(_s: unknown, _t: string, nextUrl: string) {
				pushHistory.push(nextUrl);
				const parsed = new URL(nextUrl, viewerUrl);
				locationObj.pathname = parsed.pathname;
				locationObj.search = parsed.search;
			},
		},
		fetch: (url: string, init?: { signal?: AbortSignal }) => fetchHandler(url, init),
		setTimeout: fakeSetTimeout,
		clearTimeout: fakeClearTimeout,
		matchMedia: (q: string) => ({
			matches: q.includes("992px") ? isNarrow : false,
			addEventListener: (_t: string, fn: () => void) => { mqlListeners.push(fn); },
		}),
		getComputedStyle: () => ({ display: "block", visibility: "visible" }),
		addEventListener: (type: string, fn: (e: any) => void) => {
			const list = winListeners.get(type) ?? [];
			list.push(fn);
			winListeners.set(type, list);
		},
	};
	context.window = context;
	context.globalThis = context;

	vm.runInNewContext(safeCode, context);
	options.afterSafe?.(context);
	vm.runInNewContext(appCode, context);

	const triggerResize = (nextNarrow: boolean, tabWidthBase = 100) => {
		isNarrow = nextNarrow;
		const lis = tabsList.children.filter((c): c is FakeElement => c instanceof FakeElement && c.classList.contains("tab"));
		lis.forEach((li, idx) => {
			li.offsetLeft = idx * (tabWidthBase + 10);
			li.offsetWidth = tabWidthBase;
		});
		for (const fn of winListeners.get("resize") ?? []) fn({});
	};

	const dispatchDocKey = (key: string, shiftKey = false) => {
		let prevented = false;
		const ev = { key, shiftKey, preventDefault() { prevented = true; } };
		for (const fn of docListeners.get("keydown") ?? []) fn(ev);
		return prevented;
	};

	const dispatchWindowPopstate = (nextSearch: string) => {
		locationObj.search = nextSearch;
		for (const fn of winListeners.get("popstate") ?? []) fn({});
	};

	const dispose = () => {
		fakeDocument.hidden = true;
		for (const fn of docListeners.get("visibilitychange") ?? []) fn({});
		timers.clear();
	};

	return {
		context,
		body,
		skipLink,
		header,
		viewsNav,
		tabsList,
		tabIndicator,
		headerScope,
		menuToggle,
		drawerClose,
		drawerBackdrop,
		sidebar,
		factoriesList,
		mainContent,
		content,
		fakeDocument,
		locationObj,
		pushHistory,
		triggerResize,
		dispatchDocKey,
		dispatchWindowPopstate,
		dispose,
		fireTimers: () => { for (const fn of [...timers.values()]) fn(); },
		collectRenderedClasses: () => {
			const used = new Set<string>();
			for (const el of collectAllElements(body)) {
				const raw = el.getAttribute("class") ?? "";
				for (const cls of raw.split(/\s+/)) {
					if (cls) used.add(cls);
				}
			}
			return used;
		},
	};
}

const jsonResp = (status: number, bodyObj: unknown) => ({
	ok: status >= 200 && status < 300,
	status,
	text: async () => JSON.stringify(bodyObj),
});

const flushMicrotasks = async () => {
	for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

test("Materialize guard: every served shell and emitted class exists in materialize.min.css or allowlist, style.css selectors match 10 categories, and negative controls fail", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [html, css, matCss, safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/`).then((r) => r.text()),
				fetch(`${viewer.url}/style.css`).then((r) => r.text()),
				fetch(`${viewer.url}/vendor/materialize/materialize.min.css`).then((r) => r.text()),
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);

			const materializeClasses = extractCssClassNames(matCss);

			// 1. Validate served style.css selectors against the 10-category + temporary legacy allowlists
			validateLocalSelectorsAgainstAllowlist(css);

			// 2. Validate served index.html classes and app.js static/composed/toggled classes
			const usedClasses = new Set<string>([
				...extractHtmlClasses(html),
				...extractAppStaticAndComposedClasses(appCode),
			]);

			// 3. Exercise served app.js in the DOM harness across loading, error, empty, sidebar sections, narrow drawer, and all 7 views
			const fixtures: Record<string, unknown> = {
				"/api/factories": {
					factories: [{ factory_id: "fac_1", name: "Alpha", current_version: "v2", management: "managed" }],
					deleted: [{ factory_id: "fac_del", name: "Retired", current_version: "v1", management: "managed", deleted: true, deletion: { deleted_at: "2026-11-25T10:00:00Z" } }],
					damaged: [{ factory_id: "fac_dmg", name: "Damaged", current_version: "v1", damaged: true, evidence: "unavailable", status: "uncertain", explanation: "Corrupt" }],
				},
				"/api/factories/fac_1/live": {
					factory_id: "fac_1",
					current_version: "v2",
					checked_at: "2026-11-25T12:00:00Z",
					state: "running",
					reason: "Running",
					run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v1" },
					outcome: "incomplete",
					settlement: "unsettled",
					capacity_release: "held",
					launch_blocker: { kind: "held", explanation: "Checkout held" },
					head_status: { eligible: false, blocking_kind: "stopped", explanation: "Stopped" },
					graph: {
						evidence: "available",
						bound_version: "v1",
						topology: "graph",
						nodes: [
							{ id: "left", kind: "agent", status: "succeeded", parked: true, current_attempt: { attempt_id: "left.1", attempt_number: 1, max_attempts: 2, instance_id: "i1", process_state: "idle", resource_state: "open", started_at: "t0", updated_at: "t1", completed_at: "t2" }, configuration_link: { href: "/?factory=fac_1&view=inspect&version=v1&node=left", node_id: "left", version: "v1" } },
							{ id: "right", kind: "command", status: "running", current_attempt: { attempt_id: "right.1", attempt_number: 1, max_attempts: 2, instance_id: "i2", process_state: "alive", resource_state: "open", causes: [{ node_id: "left", state: "blocked", reason: "Wait", check: { name: "lint", evidence: "passed" } }] } },
							{ id: "merge", kind: "agent", status: "failed", join: { policy: "allow_partial", sources: ["left", "right"] } },
						],
						edges: [
							{ from: "left", to: "merge", kind: "dependency", dependency_policy: "require_success", state: "fired" },
							{ from: "right", to: "merge", kind: "dependency", dependency_policy: "allow_partial", state: "dead" },
							{ from: "merge", to: "left", kind: "feedback", reject: "reject", max_revisions: 2 },
						],
					},
				},
				"/api/factories/fac_1/inspect": {
					factory_id: "fac_1",
					current_version: "v2",
					inspected_version: "v1",
					evidence: "available",
					attention_summary: {
						name: "Alpha",
						management: { state: "managed", explanation: "Managed" },
						stop_state: { state: "active", explanation: "Active" },
						capacity: { queue_used: 1, queue_limit: 4, factory_slot: { state: "held" }, checkout_slot: { state: "held" }, blocking_hold: { explanation: "Active" } },
						queue_head: { explanation: "Head" },
						attention: { items: [{ kind: "uncertain", label: "Check", explanation: "Review", detail_view: "requests", detail_url: "/api/factories/fac_1/requests" }] },
					},
					target_node: { verified: true, version: "v1", node: { id: "left", anchor: "left" }, explanation: "Found" },
					damaged_records: { count: 1, explanation: "One damaged", items: [{ scope: "version", version: "v0", absence: "evidence unavailable", explanation: "Bad JSON" }] },
					versions: [{ version: "v1", current: false, inspected: true, restored_from: { absence: "not applicable" }, digest: "abcdef0123456789abcd", created_at: "t0", evidence: "available" }],
					definition: {
						version: "v1",
						topology: "graph",
						restored_from: { absence: "not applicable" },
						nodes: [{
							id: "left",
							anchor: "left",
							kind: "agent",
							persona: { name: "builder" },
							model: { id: "m1", thinking: "medium" },
							dependencies: { items: [] },
							join: { absence: "not applicable" },
							decision: { absence: "not applicable" },
							feedback_target: { absence: "not applicable" },
							required_checks: { items: ["test"] },
						}],
						limits: { max_total_attempts: 3, max_total_attempts_source: "built-in", ready_timeout_ms: 1000, task_timeout_ms: { value: 2000, inherited: true }, dependency_wait_timeout_ms: 3000, liveness_timeout_ms: 4000, cancel_grace_ms: 500 },
					},
					operation_evidence: { attempts: { explanation: "1" }, admission: { explanation: "1" }, bound_versions: { explanation: "1" }, capacity: { explanation: "1" }, requests: { explanation: "0" }, proposals: { explanation: "0" }, attention: { explanation: "1" } },
				},
				"/api/factories/fac_1/queue?filter=open": {
					factory_id: "fac_1",
					filter: "open",
					evidence: "available",
					explanation: "Open queue",
					entries: [{ queue_position: 1, reference: "ref-1", bound_version: "v1", bound_version_evidence: "unavailable", disposition: "queued", disposition_explanation: "Waiting", uncertain: true, accepted_at: "t0", is_head: true, receipt_url: "/?factory=fac_1&view=receipts&reference=ref-1" }],
				},
				"/api/factories/fac_1/receipts?reference=ref-1": {
					type: "receipt",
					factory_id: "fac_1",
					reference: "ref-1",
					input_id: "in-1",
					queue_position: 1,
					accepted_at: "t0",
					bound_version: "v1",
					current_version: "v2",
					disposition: "running",
					disposition_explanation: "Running",
					attempt: { attempt_id: "att-1", state: "released", state_explanation: "Released", bound_version: "v1", task_id: "task-1", request_id: "req-1", release_authorized: true, release_authorized_at: "t0", created_at: "t0", updated_at: "t1", uncertain: true },
				},
				"/api/factories/fac_1/requests": {
					factory_id: "fac_1",
					evidence: "available",
					explanation: "Requests",
					records: [{ request_id: "req-1", kind: "direction", state: "pending", uncertain: true, uncertainty: "Uncertain", question: "Proceed?", node_id: "left", node_attempt_id: "left.1", response_recorded: false, response_consumed: false, reconciliation: "pending", choices: [{ choice_id: "ok", label: "OK", route: "approve" }] }],
				},
				"/api/factories/fac_1/proposals": {
					factory_id: "fac_1",
					evidence: "available",
					explanation: "Proposals",
					records: [{ proposal_id: "prop-1", action: "add", reference: "ref-1", text: "Rule", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e1" }, outcome: "pending", outcome_explanation: "Pending", file_sync_state: { absence: "not applicable" }, uncertain: false }],
				},
				"/api/factories/fac_1/output?node=left": {
					factory_id: "fac_1",
					node_id: "left",
					run_id: "run-1",
					bound_version: "v1",
					evidence: "available",
					latest_attempt: {
						attempt_id: "left.1",
						attempt_number: 1,
						max_attempts: 2,
						status: "succeeded",
						status_text: "Succeeded",
						result_status: "success",
						evidence: "available",
						summary: "Left summary",
						detail: "Line 1\nLine 2",
						verification: {
							items: [
								{ check_id: "tests", result: "pass", applicability: "current", scope_kind: "declared" },
								{ check_id: "lint", result: "fail", applicability: "stale", scope_kind: "declared", reason: "Lint failed" },
								{ check_id: "sec", result: "error", applicability: "unknown", scope_kind: "conservative" },
							],
							total_count: 3,
							omitted_count: 0,
						},
						warnings: { items: ["Warn 1"], total_count: 1, omitted_count: 0 },
						next_steps: { items: ["Step 1"], total_count: 1, omitted_count: 0 },
						command: { exit_code: 0, signal: null, duration_ms: 100, stdout_bytes: 5, stderr_bytes: 0, stdout_excerpt: "ok", stderr_excerpt: "" },
						outputs_text: "{\n  \"ok\": true\n}",
						artifacts: { items: [{ type: "file", action: "created", description: "Bundle", missing: true }], total_count: 1, omitted_count: 0 },
					},
				},
				"/api/factories/fac_1/metrics": {
					report_only: true,
					schema_version: 1,
					factory_id: "fac_1",
					factory_name: "Alpha",
					generated_at: "2026-12-13T12:00:00.000Z",
					speed_and_cost_withheld: false,
					outcomes: {
						available: true,
						settled_count: 1,
						cleared_count: 0,
						with_outcome_count: 1,
						unrecorded_count: 0,
						coverage_label: "1 settled, 1 with outcome",
						by_kind: { merged: 1, reverted: 0, abandoned: 0, "escaped-defect": 0 },
						records: [{ input_id: "in_1", current: { input_id: "in_1", seq: 1, outcome: "merged", note: "ok", recorded_at: "2026-12-13T12:00:00.000Z" }, history_count: 1 }],
					},
					token_ledger: {
						tier: "run_evidence",
						available: true,
						status: "available",
						totals: { input: 10, cache_read: 5, cache_write: 2, output: 3 },
						recorded_attempts: 1,
						usage_unavailable_count: 0,
						usage_unavailable_by_reason: {},
						runs_without_evidence_count: 0,
						runs_without_evidence_by_reason: {},
						command_nodes_skipped: 0,
						models: ["test-model"],
					},
					metrics: {
						queue_wait: { id: "queue_wait", label: "Queue wait", tier: "store_only", kind: "duration", available: true, status: "available", value: { unit: "ms", mean_ms: 1000, min_ms: 1000, max_ms: 1000, total_ms: 1000 }, sample_size: 1, unavailable_count: 0, unavailable_by_reason: {} },
						cycle_time: { id: "cycle_time", label: "Cycle time", tier: "store_only", kind: "duration", available: false, status: "evidence_unavailable", value: null, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {} },
						blocked_head_time: { id: "blocked_head_time", label: "Blocked head time", tier: "store_only", kind: "duration", available: false, status: "evidence_unavailable", value: null, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, by_kind: {} },
						exhaustion_rate: { id: "exhaustion_rate", label: "Exhaustion rate", tier: "store_only", kind: "rate", available: true, status: "available", value: 0, numerator: 0, denominator: 1, sample_size: 1, unavailable_count: 0, unavailable_by_reason: {}, outcome_coverage: { available: true, settled_count: 1, with_outcome_count: 1, label: "1 settled, 1 with outcome" } },
						operator_clearance_rate: { id: "operator_clearance_rate", label: "Operator clearance rate", tier: "store_only", kind: "rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, outcome_coverage: { available: true, settled_count: 1, with_outcome_count: 1, label: "1 settled, 1 with outcome" } },
						first_pass_approval_rate: { id: "first_pass_approval_rate", label: "First-pass approval rate", tier: "run_evidence", kind: "rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, outcome_coverage: { available: true, settled_count: 1, with_outcome_count: 1, label: "1 settled, 1 with outcome" } },
						rollbacks_per_bound_version: { id: "rollbacks_per_bound_version", label: "Rollbacks per bound version", tier: "run_evidence", kind: "rollbacks", available: false, status: "evidence_unavailable", value: null, total_rollbacks: 0, run_count: 0, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, by_version: {}, outcome_coverage: { available: true, settled_count: 1, with_outcome_count: 1, label: "1 settled, 1 with outcome" } },
						check_and_command_failure_rate: { id: "check_and_command_failure_rate", label: "Check and command failure rate", tier: "run_evidence", kind: "rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, outcome_coverage: { available: true, settled_count: 1, with_outcome_count: 1, label: "1 settled, 1 with outcome" } },
						human_intervention_rate: { id: "human_intervention_rate", label: "Human intervention rate", tier: "run_evidence", kind: "rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, steering_note_count: 0, direction_request_count: 0, outcome_coverage: { available: true, settled_count: 1, with_outcome_count: 1, label: "1 settled, 1 with outcome" } },
					},
				},
			};

			// Loading state + 503 error state + narrow drawer open/close
			const appErr = bootShellApp(viewer.url, safeCode, appCode, "", async () => jsonResp(503, { error: "Down" }), { narrow: true });
			for (const c of appErr.collectRenderedClasses()) usedClasses.add(c); // loading state classes
			await flushMicrotasks();
			for (const c of appErr.collectRenderedClasses()) usedClasses.add(c); // error state classes
			for (const fn of appErr.menuToggle.listeners.get("click") ?? []) fn({});
			for (const c of appErr.collectRenderedClasses()) usedClasses.add(c); // open drawer classes
			appErr.dispatchDocKey("Escape");

			// All 7 views + graph node selection
			const app = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=live", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			for (const c of app.collectRenderedClasses()) usedClasses.add(c);
			const nodeLeft = app.content.querySelectorAll("g").find((g) => g.getAttribute("data-node-id") === "left");
			if (nodeLeft) {
				for (const fn of nodeLeft.listeners.get("click") ?? []) fn({});
				await flushMicrotasks();
			}
			for (const c of app.collectRenderedClasses()) usedClasses.add(c);

			for (const viewName of ["factories", "inspect", "queue", "requests", "proposals", "metrics"]) {
				const tab = app.viewsNav.querySelectorAll("[data-view]").find((el) => el.getAttribute("data-view") === viewName)!;
				for (const fn of tab.listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
				await flushMicrotasks();
				for (const c of app.collectRenderedClasses()) usedClasses.add(c);
			}
			const appRec = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=receipts&reference=ref-1", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			for (const c of appRec.collectRenderedClasses()) usedClasses.add(c);

			// Stale live-banner state
			app.context.mountOrPatchLiveView(fixtures["/api/factories/fac_1/live"], null, {
				lastCheckedAt: "2026-11-25T12:00:00Z",
				reason: "Refresh failed",
				detail: "",
			});
			for (const c of app.collectRenderedClasses()) usedClasses.add(c);

			validateClassesAgainstAllowlist(usedClasses, materializeClasses);
			validateNoStaleTemporaryEntries(css, usedClasses);
			validateStyleClassesUsed(css, usedClasses);

			// 4. Negative controls: invented class, invented selector & dead CSS class must each fail
			assert.throws(
				() => validateClassesAgainstAllowlist(["blue-grey", "fv-invented-widget"], materializeClasses),
				{ name: "AssertionError" },
				"Negative control: invented class must fail guard",
			);
			assert.throws(
				() => validateClassesAgainstAllowlist(
					extractAppStaticAndComposedClasses('el.classList.toggle("fv-invented-toggle", true);'),
					materializeClasses,
				),
				{ name: "AssertionError" },
				"Negative control: invented toggled class in app.js must fail guard",
			);
			assert.throws(
				() => validateLocalSelectorsAgainstAllowlist(".fv-invented-card { padding: 8px; }"),
				{ name: "AssertionError" },
				"Negative control: invented selector in style.css must fail guard",
			);
			assert.throws(
				() => validateLocalSelectorsAgainstAllowlist("@media (max-width: 600px) { .fv-invented-mobile { display: none; } }"),
				{ name: "AssertionError" },
				"Negative control: invented media-query selector in style.css must fail guard",
			);
			assert.throws(
				() => validateLocalSelectorsAgainstAllowlist('@charset "utf-8"; .fv-evil { color: red }'),
				{ name: "AssertionError" },
				"Negative control: @charset followed by invented selector must fail guard",
			);
			assert.throws(
				() => validateLocalSelectorsAgainstAllowlist('@font-face { font-family: "Evil"; src: local("Arial"); }'),
				{ name: "AssertionError" },
				"Negative control: @font-face block in style.css must fail guard",
			);
			assert.throws(
				() => validateLocalSelectorsAgainstAllowlist(".mono { .fv-evil {} }"),
				{ name: "AssertionError" },
				"Negative control: nested selector inside rule frame must fail guard",
			);
			assert.throws(
				() => validateLocalSelectorsAgainstAllowlist(".mono { color:red; .fv-evil { color:red } }"),
				{ name: "AssertionError" },
				"Negative control: nested selector after declaration inside rule frame must fail guard",
			);
			assert.throws(
				() => validateStyleClassesUsed(".fv-dead-selector { color: red; }", usedClasses),
				{ name: "AssertionError" },
				"Negative control: unused class in style.css must fail reverse dead-CSS check",
			);
		},
	);
});

test("Shell behaviour: tab hrefs, unavailable tabs, .active/aria-current/indicator, plain vs modified/middle click, narrow drawer inert, and tone map", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [html, safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/`).then((r) => r.text()),
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);

			// 0. Drawer toggle keeps accessible name "Factories" at every width
			assert.match(html, /<button\b[^>]*\bid="menu-toggle"[^>]*\baria-label="Factories"[^>]*>/);
			assert.match(html, /<span\s+class="hide-on-small-only">Factories<\/span>/);

			const fetchedUrls: string[] = [];
			const apiHandler: FetchHandler = async (url) => {
				fetchedUrls.push(url);
				if (url === "/api/factories") return jsonResp(200, [{ factory_id: "fac_1", name: "Alpha", current_version: "v2", management: "managed" }]);
				if (url === "/api/factories/fac_1/live") return jsonResp(200, { factory_id: "fac_1", state: "idle", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "Idle" } });
				if (url === "/api/factories/fac_1/inspect") return jsonResp(200, { factory_id: "fac_1", current_version: "v2", inspected_version: "v2", evidence: "available", attention_summary: { name: "Alpha", management: { state: "managed" }, stop_state: { state: "active" } }, definition: { version: "v2", topology: "graph", nodes: [] } });
				if (url.startsWith("/api/factories/fac_1/queue")) return jsonResp(200, { factory_id: "fac_1", filter: url.includes("all") ? "all" : "open", evidence: "available", absence: "no records", entries: [] });
				if (url.startsWith("/api/factories/fac_1/receipts")) return jsonResp(200, { type: "receipt", factory_id: "fac_1", reference: "ref:1", input_id: "i1", queue_position: 1, accepted_at: "t0", bound_version: "v2", current_version: "v2", disposition: "queued", disposition_explanation: "Queued", attempt: { absence: "no records" } });
				if (url === "/api/factories/fac_1/requests") return jsonResp(200, { factory_id: "fac_1", evidence: "available", absence: "no records", records: [] });
				if (url === "/api/factories/fac_1/proposals") return jsonResp(200, { factory_id: "fac_1", evidence: "available", absence: "no records", records: [] });
				if (url === "/api/factories/fac_1/metrics") return jsonResp(200, { report_only: true, schema_version: 1, factory_id: "fac_1", factory_name: "Alpha", generated_at: "2026-12-13T12:00:00.000Z", speed_and_cost_withheld: true, speed_and_cost_withheld_reason: "No quality metric available alongside speed and cost", outcomes: { available: true, settled_count: 0, cleared_count: 0, with_outcome_count: 0, unrecorded_count: 0, coverage_label: "0 settled, 0 with outcome", by_kind: { merged: 0, reverted: 0, abandoned: 0, "escaped-defect": 0 }, records: [] }, metrics: {} });
				return jsonResp(404, { error: "Not found" });
			};

			// 1. Unavailable tabs when no factory is selected
			const appNoFac = bootShellApp(viewer.url, safeCode, appCode, "?view=factories", apiHandler);
			await flushMicrotasks();
			const getTab = (app: ReturnType<typeof bootShellApp>, view: string) =>
				app.viewsNav.querySelectorAll("[data-view]").find((el) => el.getAttribute("data-view") === view)!;

			const facTab0 = getTab(appNoFac, "factories");
			assert.equal(facTab0.getAttribute("href"), "/?view=factories");
			assert.equal(facTab0.classList.contains("active"), true);
			assert.equal(facTab0.getAttribute("aria-current"), "page");
			assert.equal(facTab0.hasAttribute("aria-disabled"), false);
			assert.equal(appNoFac.tabIndicator.style.left, "0px");
			assert.equal(appNoFac.tabIndicator.style.width, "100px");

			for (const view of ["live", "inspect", "queue", "receipts", "requests", "proposals", "metrics"]) {
				const tEl = getTab(appNoFac, view);
				assert.equal(tEl.hasAttribute("href"), false, `Unavailable ${view} tab must have no href`);
				assert.equal(tEl.getAttribute("aria-disabled"), "true", `Unavailable ${view} tab must carry aria-disabled="true"`);
				assert.equal(tEl.classList.contains("active"), false);
				assert.equal(tEl.hasAttribute("aria-current"), false);
				assert.equal(tEl.classList.contains("blue-grey-text"), true);
				assert.equal(tEl.classList.contains("text-lighten-2"), true);
			}

			// Plain click on unavailable tab must not navigate or fetch
			const beforeCount = fetchedUrls.length;
			let preventedUnavailable = false;
			for (const fn of getTab(appNoFac, "live").listeners.get("click") ?? []) {
				fn({ button: 0, preventDefault() { preventedUnavailable = true; } });
			}
			await flushMicrotasks();
			assert.equal(preventedUnavailable, true);
			assert.equal(appNoFac.locationObj.search, "?view=factories");
			assert.equal(appNoFac.pushHistory.length, 0);
			assert.equal(fetchedUrls.length, beforeCount);

			// 2. Tab hrefs per view, including filter=all and receipt reference
			const app = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=queue&filter=all", apiHandler);
			await flushMicrotasks();
			assert.equal(getTab(app, "factories").getAttribute("href"), "/?factory=fac_1&view=factories");
			assert.equal(getTab(app, "live").getAttribute("href"), "/?factory=fac_1&view=live");
			assert.equal(getTab(app, "inspect").getAttribute("href"), "/?factory=fac_1&view=inspect");
			assert.equal(getTab(app, "queue").getAttribute("href"), "/?factory=fac_1&view=queue&filter=all");
			assert.equal(getTab(app, "receipts").getAttribute("href"), "/?factory=fac_1&view=receipts");
			assert.equal(getTab(app, "requests").getAttribute("href"), "/?factory=fac_1&view=requests");
			assert.equal(getTab(app, "proposals").getAttribute("href"), "/?factory=fac_1&view=proposals");

			// .active and aria-current follow the view; indicator tracks active tab & resize
			assert.equal(getTab(app, "queue").classList.contains("active"), true);
			assert.equal(getTab(app, "queue").getAttribute("aria-current"), "page");
			assert.equal(getTab(app, "live").classList.contains("active"), false);
			assert.equal(getTab(app, "live").hasAttribute("aria-current"), false);
			assert.equal(app.tabIndicator.style.left, "330px");
			assert.equal(app.tabIndicator.style.width, "115px");

			app.triggerResize(false, 80);
			assert.equal(app.tabIndicator.style.left, "270px");
			assert.equal(app.tabIndicator.style.width, "80px");

			// Receipt reference reflected in receipts tab href
			const appRec = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=receipts&reference=ref%3A1", apiHandler);
			await flushMicrotasks();
			assert.equal(getTab(appRec, "receipts").getAttribute("href"), "/?factory=fac_1&view=receipts&reference=ref%3A1");
			assert.equal(getTab(appRec, "receipts").classList.contains("active"), true);
			assert.equal(getTab(appRec, "receipts").getAttribute("aria-current"), "page");

			// 3. Plain vs modified and middle clicks on an available tab
			const requestsTab = getTab(appRec, "requests");
			for (const modEvent of [
				{ button: 0, ctrlKey: true },
				{ button: 0, metaKey: true },
				{ button: 0, shiftKey: true },
				{ button: 0, altKey: true },
				{ button: 1 },
			]) {
				let modPrevented = false;
				const pushesBefore = appRec.pushHistory.length;
				for (const fn of requestsTab.listeners.get("click") ?? []) {
					fn({ ...modEvent, preventDefault() { modPrevented = true; } });
				}
				await flushMicrotasks();
				assert.equal(modPrevented, false, `Modified/middle click ${JSON.stringify(modEvent)} must fall through without preventDefault`);
				assert.equal(appRec.pushHistory.length, pushesBefore, `Modified/middle click ${JSON.stringify(modEvent)} must not pushState`);
				assert.equal(getTab(appRec, "receipts").classList.contains("active"), true);
			}

			// Plain click navigates in-page and moves .active, aria-current, and indicator
			let plainPrevented = false;
			for (const fn of requestsTab.listeners.get("click") ?? []) {
				fn({ button: 0, preventDefault() { plainPrevented = true; } });
			}
			await flushMicrotasks();
			assert.equal(plainPrevented, true);
			assert.equal(appRec.locationObj.search, "?factory=fac_1&view=requests");
			assert.equal(requestsTab.classList.contains("active"), true);
			assert.equal(requestsTab.getAttribute("aria-current"), "page");
			assert.equal(getTab(appRec, "receipts").classList.contains("active"), false);
			assert.equal(getTab(appRec, "receipts").hasAttribute("aria-current"), false);
			assert.equal(appRec.tabIndicator.style.left, "550px");

			// popstate also updates active tab & indicator
			appRec.dispatchWindowPopstate("?factory=fac_1&view=proposals");
			await flushMicrotasks();
			assert.equal(getTab(appRec, "proposals").classList.contains("active"), true);
			assert.equal(getTab(appRec, "proposals").getAttribute("aria-current"), "page");
			assert.equal(appRec.tabIndicator.style.left, "660px");

			// 4. Narrow drawer closed state is inert/not focusable; open focuses inside, Escape restores focus
			const appNarrow = bootShellApp(viewer.url, safeCode, appCode, "?view=factories", apiHandler, { narrow: true });
			await flushMicrotasks();
			assert.equal(appNarrow.sidebar.hasAttribute("inert"), true, "Closed narrow drawer must be inert (not focusable)");
			assert.equal(appNarrow.sidebar.classList.contains("open"), false);
			assert.equal(appNarrow.drawerBackdrop.hasAttribute("hidden"), true);

			for (const fn of appNarrow.menuToggle.listeners.get("click") ?? []) fn({});
			assert.equal(appNarrow.sidebar.classList.contains("open"), true);
			assert.equal(appNarrow.sidebar.hasAttribute("inert"), false, "Open narrow drawer must not be inert");
			assert.equal(appNarrow.mainContent.hasAttribute("inert"), true, "Background main must be inert while drawer is open");
			assert.equal(appNarrow.drawerBackdrop.hasAttribute("hidden"), false);
			assert.equal(appNarrow.fakeDocument.activeElement, appNarrow.drawerClose);

			appNarrow.dispatchDocKey("Escape");
			assert.equal(appNarrow.sidebar.classList.contains("open"), false);
			assert.equal(appNarrow.sidebar.hasAttribute("inert"), true);
			assert.equal(appNarrow.mainContent.hasAttribute("inert"), false);
			assert.equal(appNarrow.drawerBackdrop.hasAttribute("hidden"), true);
			assert.equal(appNarrow.fakeDocument.activeElement, appNarrow.menuToggle);

			// Resizing back to wide removes inert from sidebar
			appNarrow.triggerResize(false);
			assert.equal(appNarrow.sidebar.hasAttribute("inert"), false);

			// 5. Tone map: every tone mapped, unknown -> warn (never a reassuring colour), and wired in shell
			const { toneClasses } = appRec.context;
			assert.equal(typeof toneClasses, "function");
			assert.equal(toneClasses("ok"), "green lighten-5 green-text text-darken-4");
			assert.equal(toneClasses("warn"), "amber lighten-5 brown-text text-darken-3");
			assert.equal(toneClasses("error"), "red lighten-5 red-text text-darken-4");
			assert.equal(toneClasses("info"), "blue lighten-5 blue-text text-darken-4");
			assert.equal(toneClasses("muted"), "grey lighten-3 grey-text text-darken-3");
			assert.equal(toneClasses("stale"), "blue-grey lighten-4 blue-grey-text text-darken-4");
			assert.notEqual(toneClasses("stale"), toneClasses("warn"));
			assert.notEqual(toneClasses("stale"), toneClasses("muted"));
			assert.equal(toneClasses("warn").includes("orange"), false);
			for (const prefixed of ["tone-ok", "tone-warn", "tone-error", "tone-info", "tone-muted", "tone-stale"]) {
				assert.equal(toneClasses(prefixed), toneClasses(prefixed.slice(5)));
			}
			for (const unknown of ["bogus", "constructor", "__proto__", "toString", "", null, undefined]) {
				const mapped = toneClasses(unknown);
				assert.equal(mapped, toneClasses("warn"), `Unknown tone ${String(unknown)} must fall back to warn`);
				assert.equal(mapped.includes("green"), false);
				assert.equal(mapped.includes("blue"), false);
			}

			// Shell error wiring uses toneClasses("error") and preserves errorBanner wording & layout
			const appSidebarErr = bootShellApp(viewer.url, safeCode, appCode, "?view=factories", async () => jsonResp(503, { error: "Down" }));
			assert.ok(appSidebarErr.factoriesList.querySelector(".grey"), "Loading sidebar item uses muted palette classes");
			await flushMicrotasks();
			const errEl = appSidebarErr.factoriesList.querySelector(".red");
			assert.ok(errEl, "Error sidebar item uses error palette classes");
			assert.equal(errEl.classList.contains("collection-item"), true);
			assert.equal(errEl.classList.contains("lighten-5"), true);
			assert.equal(errEl.classList.contains("red-text"), true);
			assert.equal(errEl.classList.contains("text-darken-4"), true);
			assert.equal(errEl.getAttribute("role"), "alert");
			const errChip = errEl.querySelector(".chip");
			assert.ok(errChip && errChip.tagName === "span", "Sidebar error must render span.chip");
			assert.equal(errChip.classList.contains("red"), true);
			assert.equal(errChip.classList.contains("lighten-5"), true);
			assert.equal(errChip.classList.contains("red-text"), true);
			assert.equal(errChip.classList.contains("text-darken-4"), true);
			assert.match(errChip.textContent, /! HTTP 503/);
			const errStrong = errEl.querySelector("strong");
			assert.ok(errStrong, "Sidebar error must render strong message element");
			assert.equal(errStrong.textContent, "Down");
			const errReason = errEl.querySelector("p");
			assert.ok(errReason, "Sidebar error must render p reason element");
			assert.match(errReason.textContent, /Request to \/api\/factories failed with HTTP 503\./);

			// Empty-message fallback matches errorBanner's "Request failed" wording
			vm.runInContext('state.factoriesStatus = "error"; state.factoriesError = { status: 500, message: "", detail: "Upstream blank" }; renderSidebarFactories();', appSidebarErr.context);
			const fallbackErrEl = appSidebarErr.factoriesList.querySelector(".red");
			assert.ok(fallbackErrEl);
			const fallbackChip = fallbackErrEl.querySelector(".chip");
			assert.ok(fallbackChip && fallbackChip.tagName === "span");
			assert.match(fallbackChip.textContent, /! HTTP 500/);
			const strongEl = fallbackErrEl.querySelector("strong");
			assert.ok(strongEl);
			assert.equal(strongEl.textContent, "Request failed");
			assert.equal(fallbackErrEl.textContent.includes("Failed to load factories list."), false);
			const fallbackReason = fallbackErrEl.querySelector("p");
			assert.ok(fallbackReason);
			assert.match(fallbackReason.textContent, /Upstream blank/);

			// 6. updateChrome removes stale href and marks unavailable if safeHref rejects href
			const appRejectedHref = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=live", apiHandler);
			await flushMicrotasks();
			const liveTabBefore = getTab(appRejectedHref, "live");
			assert.equal(liveTabBefore.getAttribute("href"), "/?factory=fac_1&view=live");
			assert.equal(liveTabBefore.hasAttribute("aria-disabled"), false);
			appRejectedHref.context.location.origin = "null";
			appRejectedHref.context.updateChrome();
			assert.equal(liveTabBefore.hasAttribute("href"), false, "Rejected safeHref must remove stale href");
			assert.equal(liveTabBefore.getAttribute("aria-disabled"), "true", "Rejected safeHref must mark tab aria-disabled=\"true\"");
			appRejectedHref.dispose();
		},
	);
});

test("Materialize Slice 2 components: chips, card-panel banners, cards, dl.row facts, btn/btn-flat filters, collections, input-field forms, striped highlight tables, collapsible accordions", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);

			const fixtures: Record<string, unknown> = {
				"/api/factories": {
					factories: [{ factory_id: "fac_1", name: "Alpha", current_version: "v2", management: "managed" }],
					deleted: [{ factory_id: "fac_del", name: "Retired", current_version: "v1", management: "managed", deleted: true, deletion: { deleted_at: "2026-11-25T10:00:00Z" } }],
					damaged: [{ factory_id: "fac_dmg", name: "Damaged", current_version: "v1", damaged: true, evidence: "unavailable", status: "uncertain", explanation: "Corrupt" }],
				},
				"/api/factories/fac_1/live": {
					factory_id: "fac_1",
					current_version: "v2",
					checked_at: "2026-11-25T12:00:00Z",
					state: "running",
					reason: "Running",
					run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v1" },
					outcome: "incomplete",
					settlement: "unsettled",
					capacity_release: "held",
					graph: {
						evidence: "available",
						bound_version: "v1",
						topology: "graph",
						nodes: [
							{ id: "left", kind: "agent", status: "succeeded", parked: true, current_attempt: { attempt_id: "left.1", attempt_number: 1, max_attempts: 2, instance_id: "i1", process_state: "idle", resource_state: "open", started_at: "t0", updated_at: "t1" }, configuration_link: { href: "/?factory=fac_1&view=inspect&version=v1&node=left", node_id: "left", version: "v1" } },
						],
						edges: [],
					},
				},
				"/api/factories/fac_del/live": {
					factory_id: "fac_del",
					current_version: "v1",
					checked_at: "2026-11-25T12:00:00Z",
					deleted: true,
					deletion: { deleted_at: "2026-11-25T10:00:00Z" },
					state: "deleted",
					reason: "Deleted",
					run: null,
					graph: { evidence: "not applicable", absence: "not applicable", explanation: "Deleted" },
				},
				"/api/factories/fac_1/inspect": {
					factory_id: "fac_1",
					current_version: "v2",
					inspected_version: "v1",
					evidence: "available",
					attention_summary: { name: "Alpha", management: { state: "managed" }, stop_state: { state: "active" } },
					versions: [{ version: "v1", current: false, inspected: true, restored_from: { absence: "not applicable" }, digest: "abcdef0123456789abcd", created_at: "t0", evidence: "available" }],
					definition: {
						version: "v1",
						topology: "graph",
						restored_from: { absence: "not applicable" },
						nodes: [{
							id: "left",
							anchor: "left",
							kind: "agent",
							dependencies: { items: [{ href: "/?factory=fac_1&view=inspect&version=v1&node=left", node_id: "left", version: "v1" }] },
							join: { absence: "not applicable" },
							decision: { absence: "not applicable" },
							feedback_target: { absence: "not applicable" },
							required_checks: { items: ["test"] },
						}],
						limits: { max_total_attempts: 3, max_total_attempts_source: "built-in" },
					},
				},
				"/api/factories/fac_1/queue?filter=open": {
					factory_id: "fac_1",
					filter: "open",
					evidence: "available",
					explanation: "Open queue",
					entries: [{ queue_position: 1, reference: "ref-1", bound_version: "v1", disposition: "queued", disposition_explanation: "Waiting", uncertain: false, accepted_at: "t0", is_head: true, receipt_url: "/?factory=fac_1&view=receipts&reference=ref-1" }],
				},
				"/api/factories/fac_1/queue?filter=all": {
					factory_id: "fac_1",
					filter: "all",
					evidence: "available",
					explanation: "All queue",
					entries: [],
					absence: "no records",
				},
				"/api/factories/fac_1/receipts?reference=ref-1": {
					type: "receipt",
					factory_id: "fac_1",
					reference: "ref-1",
					input_id: "in-1",
					queue_position: 1,
					accepted_at: "t0",
					bound_version: "v1",
					current_version: "v2",
					disposition: "running",
					disposition_explanation: "Running",
					attempt: { attempt_id: "att-1", state: "released", state_explanation: "Released", bound_version: "v1", task_id: "task-1", request_id: "req-1", release_authorized: true, release_authorized_at: "t0", created_at: "t0", updated_at: "t1", uncertain: true },
				},
				"/api/factories/fac_1/requests": {
					factory_id: "fac_1",
					evidence: "available",
					explanation: "Requests",
					records: [{ request_id: "req-1", kind: "direction", state: "pending", uncertain: true, uncertainty: "Uncertain", question: "Proceed?", node_id: "left", node_attempt_id: "left.1", response_recorded: false, response_consumed: false, reconciliation: "pending", choices: [{ choice_id: "ok", label: "OK", route: "approve" }] }],
				},
				"/api/factories/fac_1/proposals": {
					factory_id: "fac_1",
					evidence: "available",
					explanation: "Proposals",
					records: [{ proposal_id: "prop-1", action: "add", reference: "ref-1", text: "Rule", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e1" }, outcome: "pending", outcome_explanation: "Pending", file_sync_state: { absence: "not applicable" }, uncertain: false }],
				},
				"/api/factories/fac_1/output?node=left": {
					factory_id: "fac_1",
					node_id: "left",
					run_id: "run-1",
					bound_version: "v1",
					evidence: "available",
					latest_attempt: {
						attempt_id: "left.1",
						attempt_number: 1,
						max_attempts: 2,
						status: "succeeded",
						status_text: "Succeeded",
						result_status: "success",
						evidence: "available",
						summary: "Left summary",
						detail: "Line 1\nLine 2",
						verification: {
							items: [
								{ check_id: "tests", result: "pass", applicability: "current", scope_kind: "declared" },
								{ check_id: "lint", result: "fail", applicability: "stale", scope_kind: "declared", reason: "Lint failed" },
								{ check_id: "sec", result: "error", applicability: "unknown", scope_kind: "conservative" },
							],
							total_count: 3,
							omitted_count: 0,
						},
						warnings: { items: ["Warn 1"], total_count: 1, omitted_count: 0 },
						next_steps: { items: ["Step 1"], total_count: 1, omitted_count: 0 },
						command: { exit_code: 0, signal: null, duration_ms: 100, stdout_bytes: 5, stderr_bytes: 0, stdout_excerpt: "ok", stderr_excerpt: "" },
						outputs_text: "{\n  \"ok\": true\n}",
						artifacts: { items: [{ type: "file", action: "created", description: "Bundle", missing: true }], total_count: 1, omitted_count: 0 },
					},
				},
			};

			// 1. Factories view: tables (striped highlight inside .table-wrap, never responsive-table), cards, btn/btn-flat, sidebar collections & collapsible Deleted
			const appFac = bootShellApp(viewer.url, safeCode, appCode, "?view=factories", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();

			const tables = appFac.content.querySelectorAll("table");
			assert.ok(tables.length >= 3);
			for (const tbl of tables) {
				assert.equal(tbl.classList.contains("striped"), true);
				assert.equal(tbl.classList.contains("highlight"), true);
				assert.equal(tbl.classList.contains("responsive-table"), false);
				assert.equal((tbl.parentNode as FakeElement).classList.contains("table-wrap"), true);
			}
			assert.ok(appFac.content.querySelectorAll(".card").length >= 2);
			assert.ok(appFac.content.querySelectorAll(".card-content").length >= 2);
			assert.ok(appFac.content.querySelectorAll(".card-title").length >= 2);
			const primaryBtn = appFac.content.querySelector(".btn");
			assert.ok(primaryBtn && primaryBtn.classList.contains("teal") && primaryBtn.classList.contains("darken-3"));
			const flatBtn = appFac.content.querySelector(".btn-flat");
			assert.ok(flatBtn && flatBtn.classList.contains("teal-text") && flatBtn.classList.contains("text-darken-3"));

			const sidebarCollections = appFac.sidebar.querySelectorAll(".collection");
			assert.equal(sidebarCollections.length, 3, "Sidebar must use .collection for active, damaged, and deleted lists");
			const sidebarDetails = appFac.sidebar.querySelector("details");
			assert.ok(sidebarDetails && sidebarDetails.classList.contains("collapsible"));
			assert.ok(sidebarDetails.querySelector(".collapsible-header"));
			assert.ok(sidebarDetails.querySelector(".collapsible-body"));

			// 2. Live Graph: card-panel banners (including Stale), dl.row + div.col s12 m6 l4, node selection & collapsible details
			const appLive = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=live", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const liveLead = appLive.content.querySelector("dl");
			assert.ok(liveLead && liveLead.classList.contains("row"), "Live Graph leads with a plain dl.row summary");
			const liveEvidence = appLive.content.querySelector("details");
			assert.ok(liveEvidence && liveEvidence.classList.contains("collapsible"), "Live Graph keeps its identifier and evidence facts in a native Details disclosure");
			const liveFacts = liveEvidence.querySelector("dl");
			assert.ok(liveFacts && liveFacts.classList.contains("row"));
			const factCols = liveFacts.children.filter((c): c is FakeElement => c instanceof FakeElement);
			assert.ok(factCols.length >= 5);
			for (const col of factCols) {
				assert.equal(col.classList.contains("col"), true);
				assert.equal(col.classList.contains("s12"), true);
				assert.equal(col.classList.contains("m6"), true);
				assert.equal(col.classList.contains("l4"), true);
			}
			const nodeLeft = appLive.content.querySelectorAll("g").find((g) => g.getAttribute("data-node-id") === "left")!;
			for (const fn of nodeLeft.listeners.get("click") ?? []) fn({});
			const detailDetails = appLive.content.querySelector("details");
			assert.ok(detailDetails && detailDetails.classList.contains("collapsible"));
			assert.ok(detailDetails.querySelector(".collapsible-header"));
			assert.ok(detailDetails.querySelector(".collapsible-body"));
			assert.ok(appLive.content.querySelectorAll(".chip").length >= 4);

			// Stale banner uses card-panel + toneClasses("stale")
			appLive.context.mountOrPatchLiveView(fixtures["/api/factories/fac_1/live"], null, {
				lastCheckedAt: "2026-11-25T12:00:00Z",
				reason: "Refresh failed",
				detail: "",
			});
			const stalePanel = appLive.content.querySelectorAll(".card-panel").find((el) => el.textContent.includes("⟳ Stale"));
			assert.ok(stalePanel, "Stale banner must use card-panel");
			assert.equal(stalePanel.classList.contains("blue-grey"), true);
			assert.equal(stalePanel.classList.contains("lighten-4"), true);
			assert.equal(stalePanel.classList.contains("blue-grey-text"), true);
			assert.equal(stalePanel.classList.contains("text-darken-4"), true);
			appLive.dispose();

			// Deleted banner uses card-panel + toneClasses("deleted" -> muted)
			const appDel = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_del&view=live", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const delPanel = appDel.content.querySelectorAll(".card-panel").find((el) => el.textContent.includes("⊗ Deleted"));
			assert.ok(delPanel && delPanel.classList.contains("grey") && delPanel.classList.contains("lighten-3"));
			appDel.dispose();

			// 3. Inspect: input-field with static active label, select.browser-default, collection link list, collapsible accordions
			const appIns = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=inspect", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const insSelect = appIns.content.querySelector("#inspect-version-select");
			assert.ok(insSelect && insSelect.classList.contains("browser-default"));
			assert.equal((insSelect.parentNode as FakeElement).classList.contains("input-field"), true);
			const insLabel = (insSelect.parentNode as FakeElement).querySelector("label");
			assert.ok(insLabel && insLabel.classList.contains("active"));
			assert.ok(appIns.content.querySelector(".collection-item"));
			assert.ok(appIns.content.querySelectorAll(".collapsible").length >= 2);

			// 4. Queue: pressed filter is btn with aria-pressed="true", unpressed is btn-flat with aria-pressed="false"
			const appQueue = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=queue&filter=open", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const qBtns = appQueue.content.querySelectorAll("button");
			assert.equal(qBtns.length, 2);
			assert.equal(qBtns[0].classList.contains("btn"), true);
			assert.equal(qBtns[0].classList.contains("teal"), true);
			assert.equal(qBtns[0].getAttribute("aria-pressed"), "true");
			assert.equal(qBtns[1].classList.contains("btn-flat"), true);
			assert.equal(qBtns[1].getAttribute("aria-pressed"), "false");

			for (const fn of qBtns[1].listeners.get("click") ?? []) fn({});
			await flushMicrotasks();
			const qBtnsAll = appQueue.content.querySelectorAll("button");
			assert.equal(qBtnsAll[0].classList.contains("btn-flat"), true);
			assert.equal(qBtnsAll[0].getAttribute("aria-pressed"), "false");
			assert.equal(qBtnsAll[1].classList.contains("btn"), true);
			assert.equal(qBtnsAll[1].getAttribute("aria-pressed"), "true");

			// 5. Receipts: input-field with static active label + btn submit
			const appRec = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=receipts&reference=ref-1", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const recInput = appRec.content.querySelector("#receipt-ref-input");
			assert.ok(recInput && (recInput.parentNode as FakeElement).classList.contains("input-field"));
			const recLabel = (recInput.parentNode as FakeElement).querySelector("label");
			assert.ok(recLabel && recLabel.classList.contains("active"));
			const uncertainAttemptBanner = appRec.content.querySelectorAll(".card-panel").find((el) => el.textContent.includes("? Uncertain"));
			assert.ok(uncertainAttemptBanner && uncertainAttemptBanner.classList.contains("amber") && uncertainAttemptBanner.classList.contains("lighten-5"));

			// 6. Requests: card / card-content / card-title, collection choices, collapsible accordion
			const appReq = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=requests", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const reqArticle = appReq.content.querySelector("article");
			assert.ok(reqArticle && reqArticle.classList.contains("card"));
			assert.ok(reqArticle.querySelector(".card-content"));
			assert.ok(reqArticle.querySelector(".card-title"));
			assert.ok(reqArticle.querySelector(".collection-item"));
			assert.ok(reqArticle.querySelector(".collapsible-body"));

			// 7. Proposals: card-panel banners, striped highlight table, chips
			const appProp = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=proposals", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			assert.ok(appProp.content.querySelectorAll(".card-panel").length >= 2);
			assert.ok(appProp.content.querySelector("table")?.classList.contains("highlight"));
			assert.ok(appProp.content.querySelectorAll(".chip").length >= 3);
		},
	);
});

const EXPECTED_TONE_CLASS_SETS: ReadonlyArray<readonly string[]> = [
	["green", "lighten-5", "green-text", "text-darken-4"],
	["amber", "lighten-5", "brown-text", "text-darken-3"],
	["red", "lighten-5", "red-text", "text-darken-4"],
	["blue", "lighten-5", "blue-text", "text-darken-4"],
	["grey", "lighten-3", "grey-text", "text-darken-3"],
	["blue-grey", "lighten-4", "blue-grey-text", "text-darken-4"],
];

function assertEveryChipAndPanelHasToneClassSet(rootEl: FakeElement, viewLabel: string): void {
	const targets = [...rootEl.querySelectorAll(".chip"), ...rootEl.querySelectorAll(".card-panel")];
	assert.ok(targets.length >= 1, `${viewLabel}: expected at least one .chip or .card-panel`);
	for (const node of targets) {
		const matches = EXPECTED_TONE_CLASS_SETS.filter((set) => set.every((cls) => node.classList.contains(cls)));
		assert.equal(
			matches.length,
			1,
			`${viewLabel}: <${node.tagName} class="${node.getAttribute("class") ?? ""}"> (${node.textContent}) must carry exactly one of the six tone class sets`,
		);
	}
}

test("Slice 3: every .chip and .card-panel across all seven views carries a tone class set, and slice 2 wording/wrapping regressions stay fixed", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);

			const longNodeId = "node_with_a_very_long_identifier_that_must_wrap_inside_collection_0123456789";
			const longAttentionLabel = "Direction or exhaustion request";
			const longUncertaintySentence = "Confirmed proposal has a pending durable write to .pi/constraints.json; resume or takeover in Pi completes it.";

			const fixtures: Record<string, unknown> = {
				"/api/factories": {
					factories: [{ factory_id: "fac_1", name: "Alpha Long Factory Name", current_version: "v2", management: "managed" }],
					deleted: [{ factory_id: "fac_del", name: "Retired", current_version: "v1", management: "managed", deleted: true, deletion: { deleted_at: "2026-11-25T10:00:00Z" } }],
					damaged: [{ factory_id: "fac_dmg", name: "Damaged", current_version: "v1", damaged: true, evidence: "unavailable", status: "uncertain", explanation: "Corrupt" }],
				},
				"/api/factories/fac_1/live": {
					factory_id: "fac_1",
					current_version: "v2",
					checked_at: "2026-11-25T12:00:00Z",
					state: "running",
					reason: "Running",
					run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v1" },
					outcome: "incomplete",
					settlement: "unsettled",
					capacity_release: "held",
					graph: {
						evidence: "available",
						bound_version: "v1",
						topology: "graph",
						nodes: [
							{ id: "left", kind: "agent", status: "succeeded", parked: true, current_attempt: { attempt_id: "left.1", attempt_number: 1, max_attempts: 2, instance_id: "i1", process_state: "idle", resource_state: "open", started_at: "t0", updated_at: "t1" }, configuration_link: { href: "/?factory=fac_1&view=inspect&version=v1&node=left", node_id: "left", version: "v1" } },
							{ id: "merge", kind: "agent", status: "partial", join: { policy: "allow_partial", sources: ["left"] } },
						],
						edges: [{ from: "left", to: "merge", kind: "dependency", dependency_policy: "allow_partial", state: "fired" }],
					},
				},
				"/api/factories/fac_1/inspect": {
					factory_id: "fac_1",
					current_version: "v2",
					inspected_version: "v1",
					evidence: "available",
					attention_summary: {
						name: "Alpha",
						management: { state: "managed", explanation: "Managed" },
						stop_state: { state: "active", explanation: "Active" },
						capacity: { queue_used: 1, queue_limit: 4, factory_slot: { state: "held" }, checkout_slot: { state: "free" }, blocking_hold: { explanation: "Active" } },
						attention: {
							items: [
								{ kind: "intervention", label: longAttentionLabel, explanation: "Review in Pi", detail_view: "requests", detail_url: "/api/factories/fac_1/requests" },
								{ kind: "uncertain", label: "Uncertain evidence check", explanation: "Check in Pi", detail_view: "queue", detail_url: "/api/factories/fac_1/queue" },
								{ label: "Ignored missing-kind label", explanation: "Missing kind", detail_view: "inspect", detail_url: "/api/factories/fac_1/inspect" },
							],
						},
					},
					damaged_records: { count: 1, explanation: "One damaged", items: [{ scope: "version", version: "v0", absence: "evidence unavailable", explanation: "Bad JSON" }] },
					versions: [{ version: "v1", current: false, inspected: true, restored_from: { absence: "not applicable" }, digest: "abcdef0123456789abcd", created_at: "t0", evidence: "available" }],
					definition: {
						version: "v1",
						topology: "graph",
						restored_from: { absence: "not applicable" },
						nodes: [
							{
								id: "empty_deps_node",
								anchor: "empty_deps_node",
								kind: "agent",
								dependencies: { items: [] },
								join: { policy: "all_success", sources: [longNodeId] },
								decision: { absence: "not applicable" },
								feedback_target: { absence: "not applicable" },
								required_checks: { items: ["test"] },
							},
							{
								id: longNodeId,
								anchor: longNodeId,
								kind: "command",
								dependencies: { items: [{ href: `/?factory=fac_1&view=inspect&version=v1&node=${longNodeId}`, node_id: longNodeId, version: "v1" }] },
								join: { absence: "not applicable" },
								decision: { absence: "not applicable" },
								feedback_target: { absence: "not applicable" },
								required_checks: { items: [] },
							},
						],
						limits: { max_total_attempts: 3, max_total_attempts_source: "built-in" },
					},
				},
				"/api/factories/fac_1/queue?filter=open": {
					factory_id: "fac_1",
					filter: "open",
					evidence: "available",
					explanation: "Open queue",
					entries: [{ queue_position: 1, reference: "ref-1", bound_version: "v1", bound_version_evidence: "unavailable", disposition: "queued", disposition_explanation: "Waiting", uncertain: false, accepted_at: "t0", is_head: true, receipt_url: "/?factory=fac_1&view=receipts&reference=ref-1" }],
				},
				"/api/factories/fac_1/receipts?reference=ref-1": {
					type: "receipt",
					factory_id: "fac_1",
					reference: "ref-1",
					input_id: "in-1",
					queue_position: 1,
					accepted_at: "t0",
					bound_version: "v1",
					current_version: "v2",
					disposition: "running",
					disposition_explanation: "Running",
					attempt: { attempt_id: "att-1", state: "released", state_explanation: "Released", bound_version: "v1", task_id: "task-1", request_id: "req-1", release_authorized: true, release_authorized_at: "t0", created_at: "t0", updated_at: "t1", uncertain: true },
				},
				"/api/factories/fac_1/requests": {
					factory_id: "fac_1",
					evidence: "available",
					explanation: "Requests",
					records: [{ request_id: "req-1", kind: "direction", state: "pending", uncertain: true, uncertainty: "Uncertain", question: "Proceed?", node_id: "left", node_attempt_id: "left.1", response_recorded: false, response_consumed: false, reconciliation: "pending", choices: [] }],
				},
				"/api/factories/fac_1/proposals": {
					factory_id: "fac_1",
					evidence: "available",
					explanation: "Proposals",
					records: [
						{ proposal_id: "prop-1", action: "add", reference: "ref-1", text: "Rule", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e1" }, outcome: "confirmed", outcome_explanation: "Confirmed", file_sync_state: "pending_write", file_sync_state_explanation: "Pending", uncertain: true, uncertainty: longUncertaintySentence },
						{ proposal_id: "prop-2", action: "add", reference: "ref-2", text: "Rule 2", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e2" }, outcome: "pending", outcome_explanation: "Pending", file_sync_state: { absence: "not applicable" }, uncertain: true },
						{ proposal_id: "prop-3", action: "retire", reference: "ref-3", text: "Rule 3", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e3" }, outcome: "confirmed", outcome_explanation: "Confirmed", file_sync_state: "synced", file_sync_state_explanation: "Synced", uncertain: false },
					],
				},
				"/api/factories/fac_1/output?node=left": {
					factory_id: "fac_1",
					node_id: "left",
					run_id: "run-1",
					bound_version: "v1",
					evidence: "available",
					latest_attempt: {
						attempt_id: "left.1",
						attempt_number: 1,
						max_attempts: 2,
						status: "succeeded",
						status_text: "Succeeded",
						result_status: "success",
						evidence: "available",
						summary: "Left summary",
						detail: "Line 1\nLine 2",
						verification: {
							items: [
								{ check_id: "tests", result: "pass", applicability: "current", scope_kind: "declared" },
								{ check_id: "lint", result: "fail", applicability: "stale", scope_kind: "declared", reason: "Lint failed" },
								{ check_id: "sec", result: "error", applicability: "unknown", scope_kind: "conservative" },
							],
							total_count: 3,
							omitted_count: 0,
						},
						warnings: { items: ["Warn 1"], total_count: 1, omitted_count: 0 },
						next_steps: { items: ["Step 1"], total_count: 1, omitted_count: 0 },
						command: { exit_code: 0, signal: null, duration_ms: 100, stdout_bytes: 5, stderr_bytes: 0, stdout_excerpt: "ok", stderr_excerpt: "" },
						outputs_text: "{\n  \"ok\": true\n}",
						artifacts: { items: [{ type: "file", action: "created", description: "Bundle", missing: true }], total_count: 1, omitted_count: 0 },
					},
				},
			};

			// 1. Tone class sets on every .chip and .card-panel across error state and all 7 views
			const appErr = bootShellApp(viewer.url, safeCode, appCode, "?view=factories", async () => jsonResp(503, { error: "Down" }));
			await flushMicrotasks();
			assertEveryChipAndPanelHasToneClassSet(appErr.body, "error-state");

			for (const [label, search] of [
				["factories", "?view=factories"],
				["live", "?factory=fac_1&view=live"],
				["inspect", "?factory=fac_1&view=inspect"],
				["queue", "?factory=fac_1&view=queue&filter=open"],
				["receipts", "?factory=fac_1&view=receipts&reference=ref-1"],
				["requests", "?factory=fac_1&view=requests"],
				["proposals", "?factory=fac_1&view=proposals"],
			] as const) {
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url) => jsonResp(200, fixtures[url] ?? {}));
				await flushMicrotasks();
				if (label === "live") {
					const nodeLeft = app.content.querySelectorAll("g").find((g) => g.getAttribute("data-node-id") === "left");
					for (const fn of nodeLeft?.listeners.get("click") ?? []) fn({});
					await flushMicrotasks();
					app.context.mountOrPatchLiveView(fixtures["/api/factories/fac_1/live"], null, {
						lastCheckedAt: "2026-11-25T12:00:00Z",
						reason: "Refresh failed",
						detail: "",
					});
				}
				assertEveryChipAndPanelHasToneClassSet(app.body, label);
				app.dispose();
			}

			// 2. Regression C.1: no "None" added for empty dependencies/choices; join retains trailing " — "
			const appIns = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=inspect", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			assert.equal(appIns.content.textContent.includes("None"), false, "Empty dependencies must not render 'None'");
			assert.equal(appIns.content.textContent.includes("policy: all_success — "), true, "Join policy must keep trailing ' — '");

			const appReq = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=requests", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			assert.equal(appReq.content.textContent.includes("None"), false, "Empty choices must not render 'None'");

			// 3. Regression C.2: Inspect attention and Proposals uncertainty keep exact 5aeaa1d wording while keeping long labels outside .chip
			const attnTable = appIns.content.querySelectorAll("table").find((tbl) => tbl.textContent.includes("Outstanding attention items requiring operator review in Pi"));
			assert.ok(attnTable, "Inspect attention table must render");
			const attnRows = attnTable.querySelector("tbody")?.querySelectorAll("tr") ?? [];
			assert.equal(attnRows.length, 3);
			const blockedRowTh = attnRows[0]!.querySelector("th");
			assert.ok(blockedRowTh);
			assert.equal(blockedRowTh.textContent, `⊘ ${longAttentionLabel}`, "Inspect attention blocked item must match old visible wording without added 'Blocked'");
			assert.equal(blockedRowTh.querySelector(".chip")?.textContent, "⊘", "Long attention item.label must stay outside symbol-only .chip");

			const uncertainRowTh = attnRows[1]!.querySelector("th");
			assert.ok(uncertainRowTh);
			assert.equal(uncertainRowTh.textContent, "? Uncertain evidence check", "Inspect attention uncertain item must match old visible wording without added 'Uncertain'");
			assert.equal(uncertainRowTh.querySelector(".chip")?.textContent, "?", "Uncertain attention item.label must stay outside symbol-only .chip");

			const missingKindRowTh = attnRows[2]!.querySelector("th");
			assert.ok(missingKindRowTh);
			assert.equal(missingKindRowTh.textContent, "? Unknown (not provided)", "Missing item.kind must render '? Unknown (not provided)' without appending item.label");

			const appProp = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=proposals", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const propTable = appProp.content.querySelector("table");
			assert.ok(propTable, "Proposals table must render");
			const propRows = propTable.querySelector("tbody")?.querySelectorAll("tr") ?? [];
			assert.equal(propRows.length, 3);
			const uncCell0 = propRows[0]!.querySelectorAll("td").at(-1)!;
			assert.equal(uncCell0.textContent, `? ${longUncertaintySentence}`, "Proposals uncertain cell with p.uncertainty must match old wording without added 'Uncertain'");
			assert.equal(uncCell0.querySelector(".chip")?.textContent, "?", "Long p.uncertainty sentence must stay outside symbol-only .chip");
			const uncCell1 = propRows[1]!.querySelectorAll("td").at(-1)!;
			assert.equal(uncCell1.textContent, "? Uncertain", "Proposals uncertain=true without uncertainty must render '? Uncertain'");
			assert.equal(uncCell1.querySelector(".chip")?.textContent, "? Uncertain");
			const uncCell2 = propRows[2]!.querySelectorAll("td").at(-1)!;
			assert.equal(uncCell2.textContent, "✓ Verified", "Proposals uncertain=false must render '✓ Verified'");
			assert.equal(uncCell2.querySelector(".chip")?.textContent, "✓ Verified");

			const appFac = bootShellApp(viewer.url, safeCode, appCode, "?view=factories", async (url) => jsonResp(200, fixtures[url] ?? {}));
			await flushMicrotasks();
			const facBtn = appFac.content.querySelector(".btn");
			assert.ok(facBtn);
			assert.equal(facBtn.textContent, "Open Live Graph for Alpha Long Factory Name");

			// 4. Regression C.3: node links inside ul.collection carry .mono for wrapping
			const depLink = appIns.content
				.querySelectorAll("ul")
				.filter((ul) => ul.classList.contains("collection"))
				.flatMap((ul) => ul.querySelectorAll("a"))
				.find((a) => a.textContent === longNodeId);
			assert.ok(depLink, "Node link inside ul.collection must render");
			assert.equal(depLink.classList.contains("mono"), true, "Node link inside ul.collection must carry .mono to wrap");
		},
	);
});

/* Ticket 02 (viewer-operator-ux): one label table and a native "Details" disclosure on every existing view. */
test("Plain labels lead every view, with identifiers and evidence under a closed Details that opens itself for trouble", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);
			const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v2", management: "managed" };
			const liveBase = (extra: Record<string, unknown> = {}, bound = "v2") => ({
				factory_id: "fac_1",
				current_version: "v2",
				checked_at: "2026-12-21T12:00:00Z",
				state: "ended",
				reason: "Done",
				run: { run_id: "run-1", attempt_id: "att-1", bound_version: bound },
				outcome: "succeeded",
				settlement: "settled",
				capacity_release: "released",
				graph: { evidence: "available", bound_version: bound, topology: "graph", nodes: [{ id: "left", kind: "agent", status: "succeeded" }], edges: [] },
				...extra,
			});
			const boot = async (search: string, fixtures: Record<string, unknown>) => {
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url) => {
					if (url === "/api/factories") return jsonResp(200, [factory]);
					return jsonResp(200, fixtures[url] ?? {});
				});
				await flushMicrotasks();
				return app;
			};
			const viewDetails = (root: FakeElement) => root.querySelectorAll("details").filter((d) => d.querySelector("summary")?.textContent === "Details");
			const isOpen = (d: FakeElement) => d.open || d.hasAttribute("open");
			const assertNativeDetails = (d: FakeElement, label: string) => {
				assert.equal(d.tagName, "details", `${label}: Details must be a native <details>`);
				assert.equal(d.querySelector("summary")?.textContent, "Details", `${label}: summary reads Details`);
				assert.ok(collectAllElements(d).some((c) => c.tagName === "h4"), `${label}: Details carries a real heading`);
				assert.equal(d.querySelectorAll("button, input, select, a[href]").some((c) => c.tagName !== "a"), false, `${label}: Details adds no controls`);
			};

			// Live Graph
			const live = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": liveBase() });
			assert.match(live.content.textContent, /Running v2/);
			assert.match(live.content.textContent, /Finished cleanly/);
			assert.match(live.content.textContent, /\(Glossary: Factory definition version\)/);
			const [liveDetails] = viewDetails(live.content);
			assertNativeDetails(liveDetails, "live");
			assert.equal(isOpen(liveDetails), false, "healthy live Details starts closed");
			for (const legacy of ["Bound version", "Current version", "Run identity", "Checked at", "Run outcome", "Execution settlement", "Capacity release", "v2 (matches current)"]) {
				assert.ok(liveDetails.textContent.includes(legacy), `live Details keeps "${legacy}"`);
			}
			assert.equal(live.content.textContent.slice(0, live.content.textContent.indexOf("Details")).includes("Execution settlement"), false, "evidence fields are not in the lead");

			// Live: bound version differs, uncertain state, and unconfirmable result all open Details
			const liveDiffers = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": liveBase({}, "v1") });
			assert.match(liveDiffers.content.textContent, /Running v1 \(latest is v2\)/);
			assert.equal(isOpen(viewDetails(liveDiffers.content)[0]), true, "differing bound version opens Details");
			assert.ok(viewDetails(liveDiffers.content)[0].textContent.includes("differs from current v2"));
			const liveUncertain = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": liveBase({ state: "uncertain", reason: "Damaged evidence" }) });
			assert.equal(isOpen(viewDetails(liveUncertain.content)[0]), true, "uncertain live evidence opens Details");
			const liveNoResult = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": liveBase({ outcome: undefined, settlement: undefined }) });
			assert.match(liveNoResult.content.textContent, /Can't confirm: data missing/);

			// Live poll: same Details element, open state survives, auto-open fires once when trouble appears
			const liveEl = viewDetails(live.content)[0];
			liveEl.open = true;
			liveEl.setAttribute("open", "");
			live.context.mountOrPatchLiveView(liveBase({ checked_at: "2026-12-21T12:00:02Z" }), null, null);
			assert.equal(viewDetails(live.content)[0], liveEl, "poll patches the Details element in place");
			assert.equal(isOpen(liveEl), true, "operator-opened Details stays open across a poll");
			liveEl.open = false;
			liveEl.removeAttribute("open");
			live.context.mountOrPatchLiveView(liveBase({ checked_at: "2026-12-21T12:00:04Z" }), null, null);
			assert.equal(isOpen(liveEl), false, "operator-closed Details stays closed across a healthy poll");
			live.context.mountOrPatchLiveView(liveBase({ checked_at: "2026-12-21T12:00:06Z" }, "v1"), null, null);
			assert.equal(viewDetails(live.content)[0], liveEl);
			assert.equal(isOpen(liveEl), true, "Details opens by itself when the bound version starts to differ");
			liveEl.open = false;
			liveEl.removeAttribute("open");
			live.context.mountOrPatchLiveView(liveBase({ checked_at: "2026-12-21T12:00:08Z" }, "v1"), null, null);
			assert.equal(isOpen(liveEl), false, "persisting trouble does not re-open Details the operator closed");
			assert.match(live.content.textContent, /Running v1 \(latest is v2\)/);

			// Inspect
			const inspectBase = (extra: Record<string, unknown> = {}) => ({
				factory_id: "fac_1",
				current_version: "v2",
				inspected_version: "v2",
				evidence: "available",
				attention_summary: { name: "Alpha", management: { state: "managed" }, stop_state: { state: "active" }, current_version: { version: "v2" } },
				versions: [{ version: "v2", current: true, inspected: true, restored_from: { absence: "not applicable" }, digest: "abcdef0123456789abcd", created_at: "t0", evidence: "available" }],
				definition: { version: "v2", topology: "graph", restored_from: { absence: "not applicable" }, nodes: [] },
				operation_evidence: { attempts: { explanation: "none" }, admission: { explanation: "none" }, bound_versions: { explanation: "none" }, capacity: { explanation: "none" }, requests: { explanation: "none" }, proposals: { explanation: "none" }, attention: { explanation: "none" } },
				...extra,
			});
			const inspect = await boot("?factory=fac_1&view=inspect", { "/api/factories/fac_1/inspect": inspectBase() });
			const [inspectDetails] = viewDetails(inspect.content);
			assertNativeDetails(inspectDetails, "inspect");
			assert.equal(isOpen(inspectDetails), false);
			for (const legacy of ["Current version", "Inspected version", "Retained definition versions", "Operation & evidence summary", "Restore provenance"]) {
				assert.ok(inspectDetails.textContent.includes(legacy), `inspect Details keeps "${legacy}"`);
			}
			assert.match(inspect.content.textContent, /\(Glossary: Software factory\)/);
			const inspectDamaged = await boot("?factory=fac_1&view=inspect", { "/api/factories/fac_1/inspect": inspectBase({ damaged_records: { count: 1, explanation: "A record is damaged", items: [{ scope: "version", version: "v1", absence: "evidence unavailable", explanation: "Damaged" }] } }) });
			assert.equal(isOpen(viewDetails(inspectDamaged.content)[0]), true, "damaged inspect records open Details");

			// Queue
			const queueBase = (bound: string, extra: Record<string, unknown> = {}) => ({
				factory_id: "fac_1",
				filter: "open",
				evidence: "available",
				explanation: "Open queue",
				entries: [{ queue_position: 1, reference: "ref-1", input_id: "in-1", bound_version: bound, disposition: "queued", disposition_explanation: "Waiting", uncertain: false, accepted_at: "t0", is_head: true, receipt_url: "/?factory=fac_1&view=receipts&reference=ref-1", ...extra }],
			});
			const queue = await boot("?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": queueBase("v2") });
			const [queueDetails] = viewDetails(queue.content);
			assertNativeDetails(queueDetails, "queue");
			assert.equal(isOpen(queueDetails), false);
			assert.match(queue.content.textContent, /Runs on v2/);
			for (const legacy of ["Bound version", "Accepted at", "Uncertainty", "Submission reference"]) {
				assert.ok(queueDetails.textContent.includes(legacy), `queue Details keeps "${legacy}"`);
			}
			const queueDiffers = await boot("?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": queueBase("v1") });
			assert.equal(isOpen(viewDetails(queueDiffers.content)[0]), true, "queue row bound to a non-current version opens Details");
			const queueUncertain = await boot("?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": queueBase("v2", { uncertain: true }) });
			assert.equal(isOpen(viewDetails(queueUncertain.content)[0]), true, "uncertain queue entry opens Details");

			// Receipts
			const receiptBase = (att: Record<string, unknown>, bound = "v2") => ({
				type: "receipt", factory_id: "fac_1", reference: "ref-1", input_id: "in-1", queue_position: 1, accepted_at: "t0",
				bound_version: bound, current_version: "v2", disposition: "queued", disposition_explanation: "Waiting",
				attempt: { attempt_id: "att-1", state: "released", state_explanation: "Released", bound_version: bound, task_id: "task-1", request_id: "req-1", release_authorized: true, release_authorized_at: "t0", created_at: "t0", updated_at: "t1", uncertain: false, ...att },
			});
			const receipts = await boot("?factory=fac_1&view=receipts&reference=ref-1", { "/api/factories/fac_1/receipts?reference=ref-1": receiptBase({}) });
			const [receiptDetails] = viewDetails(receipts.content);
			assertNativeDetails(receiptDetails, "receipts");
			assert.equal(isOpen(receiptDetails), false);
			assert.ok(receiptDetails.textContent.includes("Receipt evidence is not a run report."), "the not-a-run-report note lives in Details");
			assert.ok(receiptDetails.textContent.includes("Recorded launch attempt"));
			const receiptLead = receipts.content.textContent.slice(0, receipts.content.textContent.indexOf("Receipt evidence"));
			assert.match(receiptLead, /Runs on v2/);
			const receiptUncertain = await boot("?factory=fac_1&view=receipts&reference=ref-1", { "/api/factories/fac_1/receipts?reference=ref-1": receiptBase({ uncertain: true }) });
			assert.equal(isOpen(viewDetails(receiptUncertain.content)[0]), true, "uncertain attempt opens Details");
			assert.ok(receiptUncertain.content.querySelectorAll(".card-panel").some((p) => p.textContent.includes("Attempt evidence is uncertain")), "uncertain attempt banner stays in the lead");
			const receiptDiffers = await boot("?factory=fac_1&view=receipts&reference=ref-1", { "/api/factories/fac_1/receipts?reference=ref-1": receiptBase({}, "v1") });
			assert.equal(isOpen(viewDetails(receiptDiffers.content)[0]), true, "receipt bound to a non-current version opens Details");

			// Requests
			const requestsBase = (extra: Record<string, unknown> = {}) => ({
				factory_id: "fac_1", evidence: "available", explanation: "Requests",
				records: [{ request_id: "req-1", kind: "direction", state: "pending", uncertain: false, question: "Proceed?", node_id: "left", node_attempt_id: "left.1", response_recorded: false, response_consumed: false, reconciliation: "pending", choices: [{ choice_id: "ok", label: "OK", route: "approve" }], ...extra }],
			});
			const requests = await boot("?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": requestsBase() });
			const [requestDetails] = viewDetails(requests.content);
			assertNativeDetails(requestDetails, "requests");
			assert.equal(isOpen(requestDetails), false);
			assert.match(requests.content.textContent, /Waiting for an answer/);
			for (const legacy of ["Node attempt", "Response recorded", "Response consumed", "Reconciliation"]) {
				assert.ok(requestDetails.textContent.includes(legacy), `request Details keeps "${legacy}"`);
			}
			const requestUncertain = await boot("?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": requestsBase({ uncertain: true, uncertainty: "Unsure" }) });
			assert.equal(isOpen(viewDetails(requestUncertain.content)[0]), true, "uncertain request opens Details");
			const requestUnavailable = await boot("?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": requestsBase({ response_recorded: { absence: "evidence unavailable", explanation: "Gone" } }) });
			assert.match(requestUnavailable.content.textContent, /Can't confirm: data missing/);
			assert.equal(isOpen(viewDetails(requestUnavailable.content)[0]), true, "unavailable request evidence opens Details");

			// Proposals
			const proposalsBase = (extra: Record<string, unknown> = {}) => ({
				factory_id: "fac_1", evidence: "available", explanation: "Proposals",
				records: [{ proposal_id: "prop-1", action: "add", reference: "ref-1", text: "Prefer small commits", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e1" }, outcome: "pending", outcome_explanation: "Pending", file_sync_state: { absence: "not applicable" }, uncertain: false, ...extra }],
			});
			const proposals = await boot("?factory=fac_1&view=proposals", { "/api/factories/fac_1/proposals": proposalsBase() });
			const [proposalDetails] = viewDetails(proposals.content);
			assertNativeDetails(proposalDetails, "proposals");
			assert.equal(isOpen(proposalDetails), false);
			assert.match(proposals.content.textContent, /Proposed rules \(not active yet\)/);
			assert.ok(proposalDetails.textContent.includes("Not active constraints"), "the not-active note lives in Details");
			assert.ok(proposalDetails.querySelector("table"), "the full proposals table lives in Details");
			const proposalUncertain = await boot("?factory=fac_1&view=proposals", { "/api/factories/fac_1/proposals": proposalsBase({ uncertain: true, uncertainty: "Pending write" }) });
			assert.equal(isOpen(viewDetails(proposalUncertain.content)[0]), true, "uncertain proposal opens Details");

			// Metrics
			const metricsBase = (firstPass: Record<string, unknown>) => ({
				report_only: true, schema_version: 1, factory_id: "fac_1", factory_name: "Alpha", generated_at: "2026-12-21T12:00:00.000Z", speed_and_cost_withheld: false,
				outcomes: { available: true, settled_count: 2, cleared_count: 0, with_outcome_count: 1, unrecorded_count: 1, coverage_label: "2 settled, 1 with outcome", by_kind: { merged: 1 }, records: [] },
				token_ledger: { available: false, usage_unavailable_count: 0, usage_unavailable_by_reason: {} },
				metrics: {
					cycle_time: { id: "cycle_time", label: "Cycle time", available: true, value: { mean_ms: 5000, min_ms: 5000, max_ms: 5000, total_ms: 5000 }, sample_size: 1, unavailable_count: 0, unavailable_by_reason: {} },
					first_pass_approval_rate: { id: "first_pass_approval_rate", label: "First-pass approval rate", available: true, value: 1, numerator: 1, denominator: 1, sample_size: 1, unavailable_count: 0, unavailable_by_reason: {}, ...firstPass },
				},
			});
			const metrics = await boot("?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metricsBase({}) });
			const [metricsDetails] = viewDetails(metrics.content);
			assertNativeDetails(metricsDetails, "metrics");
			assert.equal(isOpen(metricsDetails), false);
			assert.match(metrics.content.textContent, /Typical cycle time/);
			assert.match(metrics.content.textContent, /First-pass approval/);
			assert.ok(metricsDetails.textContent.includes("Matches /factory metrics --json."), "the CLI-match note lives in Details");
			assert.ok(metricsDetails.querySelector(".metrics-summary-card"), "the metrics tables live in Details");
			const metricsMissing = await boot("?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metricsBase({ available: false, value: null, unavailable_count: 1, unavailable_by_reason: { session_dir_removed: 1 } }) });
			assert.equal(isOpen(viewDetails(metricsMissing.content)[0]), true, "unavailable metric evidence opens Details");
			assert.match(metricsMissing.content.textContent, /Can't confirm: data missing/);

			// Factories
			const factories = await boot("?view=factories", {});
			const [factoryDetails] = viewDetails(factories.content);
			assertNativeDetails(factoryDetails, "factories");
			assert.equal(isOpen(factoryDetails), false);
			assert.ok(factoryDetails.textContent.includes("Factory ID"));
			assert.ok(factories.content.querySelector(".btn")?.textContent.startsWith("Open Live Graph for Alpha"));

			// Typed absences, Stale and Deleted treatments are unchanged beside the new Details
			const deleted = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": { factory_id: "fac_1", current_version: "v2", deleted: true, deletion: { deleted_at: "2026-12-01T00:00:00Z" }, state: "deleted", reason: "Deleted", run: null, graph: { evidence: "not applicable", absence: "not applicable", explanation: "Deleted" } } });
			assert.ok(deleted.content.querySelectorAll(".card-panel").some((p) => p.textContent.includes("⊗ Deleted")));
			assert.match(deleted.content.textContent, /Not applicable/);

			// Every rendered chip and banner keeps its tone class set, and no view gained a control that acts
			for (const [name, app] of Object.entries({ live, inspect, queue, receipts, requests, proposals, metrics, factories })) {
				assertEveryChipAndPanelHasToneClassSet(app.content, `labels:${name}`);
			}
		},
	);
});

/* Behavioural guard for the one label table: swap every table value for a marked value, render every view with rich
   fixtures, and require that all visible text and accessible-name attributes are marked wording or fixture data. */
test("Behavioural: every word a view shows comes from the label table (values swapped for markers)", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);

			// Strings handed to table functions as arguments end up inside a marked result, so they are logged and checked separately.
			let fnArgs: string[] = [];
			const markTable = (context: any) => {
				const safe = context.FactoryViewerSafe;
				const seen = new Set<unknown>();
				const mark = (holder: any) => {
					if (seen.has(holder)) return;
					seen.add(holder);
					for (const key of Object.keys(holder)) {
						const v = holder[key];
						if (typeof v === "string") holder[key] = `«${v}»`;
						else if (typeof v === "function") holder[key] = (...args: unknown[]) => { for (const a of args) if (typeof a === "string") fnArgs.push(a); return `«${v(...args)}»`; };
						else if (v && typeof v === "object") mark(v);
					}
				};
				mark(safe.T);
				mark(safe.LABELS);
			};

			const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v2", management: "managed" };
			const deletedFactory = { factory_id: "fac_del", name: "Retired", current_version: "v1", management: "managed", deleted: true, deletion: { deleted_at: "2026-12-01T00:00:00Z", deleted_by: { pi_session_id: "sess-1", incarnation_id: "inc-1" } } };
			const damagedFactory = { factory_id: "fac_dmg", name: "Damaged", damaged: true, evidence: "unavailable", status: "uncertain", explanation: "Corrupt record" };
			const listPayload = { factories: [factory], deleted: [deletedFactory], damaged: [damagedFactory] };
			const attempt = { attempt_id: "left.1", attempt_number: 1, max_attempts: 2, instance_id: "i1", process_state: "idle", resource_state: "open", started_at: "t0", updated_at: "t1", status: "succeeded", summary: "Did the work", completed_at: "t2" };
			const live = (extra: Record<string, unknown> = {}) => ({
				factory_id: "fac_1", current_version: "v2", checked_at: "t9", state: "running", reason: "Run is active.",
				run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v1" },
				outcome: "incomplete", settlement: "unsettled", capacity_release: "held",
				launch_blocker: { kind: "capacity", explanation: "Waiting for a slot." },
				head_status: { eligible: false, blocking_kind: "capacity", explanation: "Head waits.", input: { reference: "ref-1", bound_version: "v1" } },
				steering: { evidence: "available", task_id: "run-1", attempt_id: "att-1", notes: [{ note_id: "n1", state: "pending", text: "Keep it small", created_at: "t3", node_id: "left" }] },
				graph: {
					evidence: "available", bound_version: "v1", topology: "graph",
					nodes: [
						{ id: "left", kind: "agent", status: "succeeded", parked: true, current_attempt: attempt, configuration_link: { href: "/?factory=fac_1&view=inspect&version=v1&node=left", node_id: "left", version: "v1" } },
						{ id: "right", kind: "command", status: "failed", join: { policy: "all_success" } },
					],
					edges: [{ from: "left", to: "right", kind: "dependency", dependency_policy: "require_success", state: "fired" }],
				},
				...extra,
			});
			const output = {
				factory_id: "fac_1", node_id: "left", run_id: "run-1", bound_version: "v1", evidence: "available",
				latest_attempt: {
					attempt_id: "left.1", attempt_number: 1, max_attempts: 2, status: "succeeded", status_text: "Succeeded", result_status: "success", evidence: "available",
					summary: "Left summary", detail: "Line 1\nLine 2",
					verification: { items: [{ check_id: "tests", result: "pass", applicability: "current", scope_kind: "declared" }], total_count: 1, omitted_count: 0 },
					warnings: { items: ["Warn 1"], total_count: 1, omitted_count: 0 },
					next_steps: { items: ["Step 1"], total_count: 1, omitted_count: 0 },
					command: { exit_code: 0, signal: null, duration_ms: 100, stdout_bytes: 5, stderr_bytes: 0, stdout_excerpt: "ok", stderr_excerpt: "" },
					outputs_text: "{\n  \"ok\": true\n}",
					artifacts: { items: [{ type: "file", action: "created", description: "Bundle", missing: true }], total_count: 1, omitted_count: 0 },
				},
			};
			const inspect = {
				factory_id: "fac_1", current_version: "v2", inspected_version: "v1", evidence: "available",
				attention_summary: {
					name: "Alpha", management: { state: "managed", explanation: "Managed by Pi." }, stop_state: { state: "active" }, current_version: { version: "v2" },
					capacity: { queue_used: 1, queue_limit: 5, factory_slot: { state: "held" }, checkout_slot: { state: "free" }, blocking_hold: { absence: "not applicable" } },
					queue_head: { explanation: "Head is waiting." },
					attention: { items: [{ kind: "blocked", label: "Blocked head", explanation: "Needs you", detail_view: "queue", detail_url: "/?factory=fac_1&view=queue" }] },
				},
				damaged_records: { count: 1, explanation: "A record is damaged.", items: [{ scope: "version", version: "v0", absence: "evidence unavailable", explanation: "Damaged." }] },
				versions: [{ version: "v1", current: false, inspected: true, restored_from: { absence: "not applicable" }, digest: "abcdef0123456789abcd", created_at: "t0", evidence: "available" }, { version: "v2", current: true, restored_from: { version: "v1" }, digest: { absence: "evidence unavailable" }, created_at: "t1", evidence: "unavailable" }],
				definition: {
					version: "v1", topology: "graph", restored_from: { absence: "not applicable" },
					nodes: [
						{ id: "left", anchor: "left", kind: "agent", persona: { name: "builder" }, model: { id: "m1", thinking: "low" }, dependencies: { items: [] }, join: { policy: "all_success", sources: [{ href: "/?factory=fac_1&view=inspect&version=v1&node=right", node_id: "right", version: "v1" }] }, decision: { field: "verdict", approve: "ok", reject: "no", max_revisions: 2, max_revisions_source: "node", on_exhausted: "ask", feedback_target: { absence: "not applicable" } }, feedback_target: { absence: "not applicable" }, required_checks: { items: ["test"] }, policies: {}, limits: {} },
						{ id: "right", anchor: "right", kind: "command", command: { executable: "node", args: ["x.js"] }, dependencies: { absence: "no records" }, join: { absence: "not applicable" }, decision: { absence: "not applicable" }, feedback_target: { absence: "not applicable" }, required_checks: { absence: "not applicable" } },
						{ id: "del", anchor: "del", kind: "delegate", delegate: { harness: "claude", permission_posture: "bypass", revision: "r1", inactivity_s: 30, unbounded_external_effects: true }, dependencies: { items: [] } },
					],
					limits: { max_total_attempts: 3, max_total_attempts_source: "built-in", ready_timeout_ms: 1000 },
					not_frozen: { note: "Some inputs are not frozen.", not_frozen: [{ label: "Clock", explanation: "Time moves." }] },
				},
				operation_evidence: { attempts: { explanation: "none" }, admission: { absence: "no records" }, bound_versions: { explanation: "none" }, capacity: { explanation: "none" }, requests: { explanation: "none", detail_view: "requests", detail_url: "/?factory=fac_1&view=requests" }, proposals: { explanation: "none" }, attention: { explanation: "none" } },
				steering: { evidence: "unavailable", absence: "evidence unavailable", explanation: "Gone." },
			};
			const queue = (entries: unknown[]) => ({ factory_id: "fac_1", filter: "open", evidence: "available", explanation: "Open queue", total_count: entries.length, entries, head_status: { eligible: true, explanation: "Head can launch." } });
			const entry = { queue_position: 1, reference: "ref-1", input_id: "in-1", bound_version: "v1", bound_version_evidence: "unavailable", disposition: "queued", disposition_explanation: "Waiting", uncertain: true, accepted_at: "t0", is_head: true, receipt_url: "/?factory=fac_1&view=receipts&reference=ref-1" };
			const receipt = {
				type: "receipt", factory_id: "fac_1", reference: "ref-1", input_id: "in-1", queue_position: 1, accepted_at: "t0", bound_version: "v1", current_version: { absence: "evidence unavailable", explanation: "Unreadable" },
				disposition: "queued", disposition_explanation: "Waiting",
				attempt: { attempt_id: "att-1", state: "released", state_explanation: "Released", bound_version: "v1", task_id: "task-1", request_id: "req-1", release_authorized: true, release_authorized_at: { absence: "not applicable" }, created_at: "t0", updated_at: "t1", uncertain: true },
			};
			const requests = {
				factory_id: "fac_1", evidence: "available", explanation: "Requests",
				records: [
					{ request_id: "req-1", kind: "direction", state: "pending", uncertain: true, uncertainty: "Unsure", question: "Proceed?", node_id: "left", node_attempt_id: "left.1", response_recorded: true, response_consumed: true, consumption_explanation: "Used", reconciliation: "pending", reconciliation_explanation: "Soon", choices: [{ choice_id: "ok", label: "OK", route: "approve" }], exhaustion: { blocked_by: "x", on_exhausted: "ask" }, verdict: { state: "approved" }, admissions: [{ node_id: "n", kind: "k", state: "s" }], risk_lane: { lane: "wide", requirement: "r", scope: "s" } },
					{ request_id: "req-2", kind: "exhaustion", state: "pending", uncertain: false, question: { absence: "evidence unavailable" }, response_recorded: false, response_consumed: false, choices: [] },
				],
			};
			const proposals = {
				factory_id: "fac_1", evidence: "available", explanation: "Proposals",
				records: [{ proposal_id: "prop-1", action: "add", reference: "ref-1", text: "Prefer small commits", provenance: { source: "agent", run_id: "r1", attempt_id: "a1", evidence_ref: "e1" }, outcome: "confirmed", outcome_explanation: "Confirmed", rejection_reason: "none", conflicting_ids: ["c1"], target_constraint_id: "t1", assigned_constraint_id: "a1", file_sync_state: "pending_write", file_sync_state_explanation: "Pending", uncertain: true, uncertainty: "Pending write" }],
			};
			const metrics = (extra: Record<string, unknown> = {}) => ({
				report_only: true, schema_version: 1, factory_id: "fac_1", factory_name: "Alpha", generated_at: "t0", speed_and_cost_withheld: false,
				outcomes: { available: true, settled_count: 2, cleared_count: 0, with_outcome_count: 1, unrecorded_count: 1, coverage_label: "2 settled, 1 with outcome", by_kind: { merged: 1 }, records: [{ input_id: "in_1", current: { seq: 1, outcome: "merged", note: "ok" }, history_count: 2, history: [] }] },
				token_ledger: { available: true, totals: { input: 1, cache_read: 2, cache_write: 3, output: 4 }, recorded_attempts: 1, usage_unavailable_count: 1, usage_unavailable_by_reason: { pre_ledger_version: 1 }, runs_without_evidence_count: 1, runs_without_evidence_by_reason: { x: 1 }, command_nodes_skipped: 1, models: ["m1"] },
				metrics: {
					queue_wait: { id: "queue_wait", label: "Queue wait", available: true, value: { mean_ms: 1000, min_ms: 1, max_ms: 2, total_ms: 3 }, sample_size: 1, unavailable_count: 0, unavailable_by_reason: {} },
					cycle_time: { id: "cycle_time", label: "Cycle time", available: true, value: { mean_ms: 5000, min_ms: 1, max_ms: 2, total_ms: 3 }, sample_size: 2, unavailable_count: 0, unavailable_by_reason: {} },
					blocked_head_time: { id: "blocked_head_time", label: "Blocked head time", available: false, value: null, sample_size: 0, unavailable_count: 1, unavailable_by_reason: { x: 1 }, by_kind: { cap: { label: "Capacity", available: true, value: { mean_ms: 70000, min_ms: 1, max_ms: 2, total_ms: 3 }, sample_size: 1, unavailable_count: 0, unavailable_by_reason: {} } } },
					first_pass_approval_rate: { id: "first_pass_approval_rate", label: "First-pass approval rate", available: false, value: null, numerator: 0, denominator: 0, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {}, outcome_coverage: { label: "0 settled, 0 with outcome" } },
					rollbacks_per_bound_version: { id: "rb", label: "Rollbacks per bound version", available: true, value: 1.5, total_rollbacks: 3, run_count: 2, sample_size: 2, unavailable_count: 0, unavailable_by_reason: {}, by_version: { v1: { available: true, value: 1, total_rollbacks: 1, run_count: 1, unavailable_count: 0, unavailable_by_reason: {} } }, outcome_coverage: { label: "2 settled" } },
					human_intervention_rate: { id: "h", label: "Human intervention rate", available: true, value: 0.5, numerator: 1, denominator: 2, sample_size: 2, unavailable_count: 0, unavailable_by_reason: {}, steering_note_count: 1, direction_request_count: 0, outcome_coverage: { label: "2 settled" } },
				},
				...extra,
			});

			// Raw status words never count as fixture tokens: every key of the status, absence, view and banner sections of the table,
			// plus "join" and "missing", must reach the page through the table. A fixture value that equals one of these is accepted
			// only as a whole text node or attribute value.
			const renderedWords = (app: ReturnType<typeof bootShellApp>) => {
				const { LABELS } = app.context.FactoryViewerSafe;
				return ["join", "missing", ...["status", "absence", "view", "banner"].flatMap((section) => Object.keys(LABELS[section]))];
			};
			const collectStrings = (v: unknown, out: Set<string>) => {
				if (typeof v === "string") out.add(v);
				else if (typeof v === "number") out.add(String(v));
				else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
				else if (v && typeof v === "object") for (const x of Object.values(v)) collectStrings(x, out);
			};
			// Fixture data is accepted only when it is the whole text node or the whole attribute value; marked wording is removed first.
			const unmarkedWording = (app: ReturnType<typeof bootShellApp>, data: Set<string>, dataTokens: Set<string>) => {
				const residue = (text: string) => {
					let out = text;
					for (let guard = 0; guard < 50 && /«[^«»]*»/.test(out); guard++) out = out.replace(/«[^«»]*»/g, " ");
					return out.trim();
				};
				// Data is accepted as a whole text node / attribute value, or token by token. Words the viewer itself renders
				// (status, absence and view keys, "join") never count as data tokens: they must arrive through the table.
				const tokens = (text: string) => text.split(/[\s·()\[\]\/:,…•●✓⊘→+=<>]+/).filter(Boolean);
				const isBad = (text: string) => {
					const left = residue(text);
					const flat = left.replace(/\s+/g, " ");
					if (!/[A-Za-z]{2}/.test(left) || data.has(text.trim()) || data.has(left) || data.has(flat)) return false;
					return tokens(left).some((t) => /[A-Za-z]{2}/.test(t) && !dataTokens.has(t));
				};
				const bad: string[] = [];
				const walk = (node: FakeNode) => {
					if (node instanceof FakeTextNode) {
						if (isBad(node.textContent)) bad.push(`text "${node.textContent}"`);
					} else if (node instanceof FakeElement) {
						for (const attr of ["title", "aria-label", "placeholder", "alt"]) {
							const val = node.getAttribute(attr);
							if (val && isBad(val)) bad.push(`${attr}="${val}" on <${node.tagName}>`);
						}
						for (const child of node.children) walk(child);
					}
				};
				// The shell markup is static HTML (index.html); the script writes the heading, subtitle, header scope, content and sidebar list.
				walk(app.mainContent);
				walk(app.headerScope);
				walk(app.factoriesList);
				return bad;
			};

			const run = async (name: string, search: string, fixtures: Record<string, unknown>, marked: boolean, drive?: (app: ReturnType<typeof bootShellApp>) => Promise<void>) => {
				fnArgs = [];
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url, init) => {
					if (url === "/api/factories") return jsonResp(200, listPayload);
					const fixture = fixtures[url];
					if (typeof fixture === "function") return (fixture as (init?: { signal?: AbortSignal }) => any)(init);
					return jsonResp(200, fixture ?? {});
				}, marked ? { afterSafe: markTable } : {});
				await flushMicrotasks();
				if (drive) await drive(app);
				const data = new Set<string>();
				collectStrings(fixtures, data);
				collectStrings(listPayload, data);
				for (const url of Object.keys(fixtures)) data.add(url); // request paths
				for (const text of ["socket closed", "Backend said no", "Refresh failed", "Offline"]) data.add(text);
				// Server values the viewer joins with its own punctuation; the raw status word is accepted only inside these whole strings.
				for (const text of ["pending — Soon", "2 settled, 1 with outcome (merged=1, )"]) data.add(text); // message of the Error thrown by the network-error fixture
				for (const k of ["pre_ledger_version"]) data.add(k); // a fixture map key the Metrics view prints verbatim
				const dataTokens = new Set<string>();
				for (const d of data) for (const t of d.split(/[\s·()\[\]\/:,…•●✓⊘→+=<>]+/)) if (t) dataTokens.add(t);
				for (const w of renderedWords(app)) dataTokens.delete(w);
				const bad = unmarkedWording(app, data, dataTokens);
				if (marked) {
					for (const arg of fnArgs) {
						let left = arg;
						for (let guard = 0; guard < 50 && /«[^«»]*»/.test(left); guard++) left = left.replace(/«[^«»]*»/g, " ");
						left = left.trim();
						if (/[A-Za-z]{2}/.test(left) && !data.has(arg.trim()) && !data.has(left)
							&& left.split(/[\s·()\[\]\/:,…•●✓⊘→+=<>]+/).some((t) => /[A-Za-z]{2}/.test(t) && !dataTokens.has(t))) bad.push(`table function argument "${arg}"`);
					}
				}
				return { name, app, bad };
			};

			const selectLeft = async (app: ReturnType<typeof bootShellApp>) => {
				const node = app.content.querySelectorAll("g").find((g) => g.getAttribute("data-node-id") === "left")!;
				for (const fn of node.listeners.get("click") ?? []) fn({});
				await flushMicrotasks();
			};
			const cases: Array<[string, string, Record<string, unknown>, ((app: ReturnType<typeof bootShellApp>) => Promise<void>)?]> = [
				["factories", "?view=factories", {}],
				["live running + selected node", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": live(), "/api/factories/fac_1/output?node=left": output }, selectLeft],
				["live stale", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": live() }, async (app) => {
					app.context.mountOrPatchLiveView(live(), null, { lastCheckedAt: "t5", reason: "Refresh failed", detail: "Offline" });
				}],
				["live deleted", "?factory=fac_del&view=live", { "/api/factories/fac_del/live": { factory_id: "fac_del", current_version: "v1", deleted: true, deletion: { deleted_at: "2026-12-01T00:00:00Z" }, state: "deleted", reason: "Gone", run: null, graph: { evidence: "not applicable", absence: "not applicable", explanation: "Deleted" } } }],
				["live uncertain", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": live({ state: "uncertain", run: { absence: "evidence unavailable", explanation: "Lost" }, graph: { evidence: "unavailable", absence: "evidence unavailable", explanation: "Lost" }, outcome: undefined, settlement: undefined }) }],
				["live idle", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": { factory_id: "fac_1", current_version: "v2", checked_at: "t", state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "Idle" } } }],
				["live ended clean", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": live({ state: "ended", outcome: "succeeded", settlement: "settled", capacity_release: "released", run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v2" } }) }],
				["inspect", "?factory=fac_1&view=inspect&version=v1&node=left", { "/api/factories/fac_1/inspect": { ...inspect, target_node: { verified: true, version: "v1", node: { id: "left", anchor: "left" }, explanation: "Resolved" } } }],
				["inspect unavailable", "?factory=fac_1&view=inspect", { "/api/factories/fac_1/inspect": { factory_id: "fac_1", evidence: "unavailable", explanation: "Cannot inspect" } }],
				["queue", "?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": queue([entry]) }],
				["queue empty", "?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": { ...queue([]), absence: "no records" } }],
				["receipts", "?factory=fac_1&view=receipts&reference=ref-1", { "/api/factories/fac_1/receipts?reference=ref-1": receipt }],
				["receipts blank", "?factory=fac_1&view=receipts", {}],
				["requests", "?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": requests }],
				["requests empty", "?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": { factory_id: "fac_1", evidence: "available", explanation: "Requests", records: [], absence: "no records" } }],
				["proposals", "?factory=fac_1&view=proposals", { "/api/factories/fac_1/proposals": proposals }],
				["proposals empty", "?factory=fac_1&view=proposals", { "/api/factories/fac_1/proposals": { factory_id: "fac_1", evidence: "available", explanation: "Proposals", records: [], absence: "no records" } }],
				["metrics", "?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metrics() }],
				["metrics withheld", "?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metrics({ speed_and_cost_withheld: true, speed_and_cost_withheld_reason: "No quality metric" }) }],
				["output mismatch", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": live(), "/api/factories/fac_1/output?node=left": { evidence: "available" } }, selectLeft],
				["http error", "?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": () => jsonResp(503, { error: "Backend said no" }) }],
				["network error", "?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": () => { throw new Error("socket closed"); } }],
				["timeout", "?factory=fac_1&view=proposals", { "/api/factories/fac_1/proposals": (init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))) }, async (app) => {
					app.fireTimers();
					await flushMicrotasks();
				}],
				["factory mismatch", "?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": { factory_id: "other", filter: "open", entries: [] } }],
				["factory mismatch without id", "?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": { evidence: "available", records: [] } }],
				["boolean values", "?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": { factory_id: "fac_1", evidence: "available", explanation: "R", records: [{ request_id: "req-b", kind: "direction", state: "pending", uncertain: false, question: true, response_recorded: false, response_consumed: false, choices: [] }] } }],
				["metrics unavailable", "?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": { factory_id: "fac_1", evidence: "unavailable", explanation: "Gone" } }],
			];
			const bypasses: Record<string, string[]> = {};
			for (const [name, search, fixtures, drive] of cases) {
				const result = await run(name, search, fixtures, true, drive);
				assert.ok(result.app.content.textContent.includes("«") || result.app.factoriesList.textContent.includes("«"), `${name}: the view renders table wording`);
				if (result.bad.length) bypasses[name] = [...new Set(result.bad)].slice(0, 12);
			}
			assert.deepEqual(bypasses, {}, "wording that bypasses the label table");

			// Negative control: with the table left unmarked, the same check flags the rendered wording.
			const control = await run("control", "?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": queue([entry]) }, false);
			assert.ok(control.bad.length > 5, "the check must flag wording when the table is not marked");

			// The Live poll reducer (safe.js) words a mismatched response through the table too, including the "missing" id placeholder.
			const polled = await run("poll reducer", "?factory=fac_1&view=live", { "/api/factories/fac_1/live": live() }, true);
			const safeApi = polled.app.context.FactoryViewerSafe;
			fnArgs = [];
			const reduced = safeApi.reduceLiveFetchOutcome(safeApi.createLiveSessionState("fac_1"), { kind: "success", data: {} });
			assert.ok(JSON.stringify(reduced).includes("«"), "the reducer words a mismatched response through the table");
			assert.ok(fnArgs.length > 0 && fnArgs.every((a) => a !== "missing"), "the missing-id placeholder comes from the table");

			// "AbortError" is an API name, not wording: with every table value swapped, an aborted request is still treated as an
			// abort (no error banner) while a real HTTP failure is still shown as an error.
			const abortFixture = { "/api/factories/fac_1/queue?filter=open": () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); } };
			const aborted = await run("abort", "?factory=fac_1&view=queue", abortFixture, true);
			const failed = await run("fail", "?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": () => jsonResp(503, { error: "Backend said no" }) }, true);
			assert.ok(failed.app.content.textContent.includes("«"), "a failed request renders its error banner");
			assert.ok(aborted.app.content.textContent.startsWith("«Loading"), "an aborted request renders no error banner when table values are swapped");
			assert.ok(!failed.app.content.textContent.includes("Loading"), "a failed request replaces the loading text");
		},
	);
});

test("Details accessible names, in-progress and no-sample wording, and empty-queue Details", async (t) => {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);
			const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v2", management: "managed" };
			const boot = async (search: string, fixtures: Record<string, unknown>) => {
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url) => (url === "/api/factories" ? jsonResp(200, [factory]) : jsonResp(200, fixtures[url] ?? {})));
				await flushMicrotasks();
				return app;
			};
			const detailsOf = (root: FakeElement) => root.querySelectorAll("details").filter((d) => d.querySelector("summary")?.textContent === "Details");
			const isOpen = (d: FakeElement) => d.open || d.hasAttribute("open");
			const liveBase = (extra: Record<string, unknown>) => ({
				factory_id: "fac_1", current_version: "v2", checked_at: "t", state: "running", reason: "Active",
				run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v2" }, outcome: "incomplete", settlement: "unsettled", capacity_release: "held",
				graph: { evidence: "available", bound_version: "v2", topology: "graph", nodes: [{ id: "left", kind: "agent", status: "running" }], edges: [] },
				...extra,
			});

			// A running run reads as in progress, never as wrapping up; a finished-but-unsettled one does.
			const running = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": liveBase({}) });
			assert.match(running.content.textContent, /Still in progress/);
			assert.doesNotMatch(running.content.textContent, /wrapping up/);
			const wrapping = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": liveBase({ state: "ended", outcome: "succeeded" }) });
			assert.match(wrapping.content.textContent, /Finished, still wrapping up/);

			// Each Details has a visible "Details" word and an accessible name that names its section.
			assert.equal(detailsOf(running.content)[0].querySelector("summary")?.getAttribute("aria-label"), "Details: Run evidence");
			const requests = await boot("?factory=fac_1&view=requests", { "/api/factories/fac_1/requests": {
				factory_id: "fac_1", evidence: "available", explanation: "R",
				records: ["req-a", "req-b"].map((id) => ({ request_id: id, kind: "direction", state: "pending", uncertain: false, question: "Q?", response_recorded: false, response_consumed: false, choices: [] })),
			} });
			const names = detailsOf(requests.content).map((d) => d.querySelector("summary")?.getAttribute("aria-label"));
			assert.equal(names.length, 2);
			assert.equal(new Set(names).size, 2, "repeated Details are distinguishable by accessible name");
			assert.ok(names.every((n) => n?.startsWith("Details: ") && /req-[ab]/.test(n)));

			// Metrics: no usable sample yet is neutral and keeps Details closed; counted unavailable evidence opens it; withheld stays closed.
			const metricsBase = (rate: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
				report_only: true, schema_version: 1, factory_id: "fac_1", factory_name: "Alpha", generated_at: "t", speed_and_cost_withheld: false,
				outcomes: { available: true, settled_count: 0, with_outcome_count: 0, unrecorded_count: 0, coverage_label: "0 settled, 0 with outcome", by_kind: {}, records: [] },
				token_ledger: { available: false },
				metrics: {
					cycle_time: { id: "cycle_time", available: false, value: null, sample_size: 0, unavailable_count: 0, unavailable_by_reason: {} },
					first_pass_approval_rate: { id: "f", label: "First-pass", available: false, value: null, sample_size: 0, unavailable_by_reason: {}, ...rate },
				},
				...extra,
			});
			const noSample = await boot("?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metricsBase({ unavailable_count: 0 }) });
			assert.match(noSample.content.textContent, /No data yet/);
			assert.doesNotMatch(noSample.content.textContent.slice(0, noSample.content.textContent.indexOf("Details")), /Can't confirm/);
			assert.equal(isOpen(detailsOf(noSample.content)[0]), false, "no-sample metrics keep Details closed");
			const damaged = await boot("?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metricsBase({ unavailable_count: 2 }) });
			assert.match(damaged.content.textContent, /Can't confirm: data missing/);
			assert.equal(isOpen(detailsOf(damaged.content)[0]), true, "counted unavailable evidence opens Details");
			const withheld = await boot("?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metricsBase({ unavailable_count: 0 }, { speed_and_cost_withheld: true, speed_and_cost_withheld_reason: "No quality metric" }) });
			assert.match(withheld.content.textContent, /Speed and cost figures are withheld/);
			assert.equal(isOpen(detailsOf(withheld.content)[0]), false, "withheld figures are explained in the lead; Details stays closed");

			// An empty Queue still renders its Details.
			const emptyQueue = await boot("?factory=fac_1&view=queue", { "/api/factories/fac_1/queue?filter=open": { factory_id: "fac_1", filter: "open", evidence: "available", explanation: "Open", entries: [], absence: "no records" } });
			assert.equal(detailsOf(emptyQueue.content).length, 1);
			assert.equal(isOpen(detailsOf(emptyQueue.content)[0]), false);
		},
	);
});
