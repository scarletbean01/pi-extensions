/* Shared fake-DOM + node:vm harness for the Factory Web Viewer client tests (served safe.js and app.js run unchanged inside it). */
import vm from "node:vm";
/* ---------- DOM Test Harness (reusing existing fake-DOM + node:vm seam) ---------- */

export class FakeNode {
	parentNode: FakeNode | null = null;
	protected ownerDoc: { activeElement: FakeNode; body: FakeNode } | null = null;
	protected blurIfContainsActive() {
		if (this instanceof FakeElement && this.ownerDoc && this.contains(this.ownerDoc.activeElement)) {
			this.ownerDoc.activeElement = this.ownerDoc.body;
		}
	}
	remove() {
		if (this.parentNode && "children" in this.parentNode) {
			this.blurIfContainsActive();
			const parent = this.parentNode as FakeElement;
			parent.children = parent.children.filter((c) => c !== this);
			this.parentNode = null;
		}
	}
}

export class FakeTextNode extends FakeNode {
	nodeType = 3;
	#text: string;
	constructor(text: string) {
		super();
		this.#text = String(text);
	}
	get textContent() { return this.#text; }
	set textContent(v: string) { this.#text = String(v); }
}

export class FakeElement extends FakeNode {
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
	classList: {
		add: (...cls: string[]) => void;
		remove: (...cls: string[]) => void;
		toggle: (cls: string, force?: boolean) => boolean;
		contains: (cls: string) => boolean;
	};
	dataset: Record<string, string>;

	constructor(tagName: string, namespaceURI: string | null = null, ownerDoc: { activeElement: FakeNode; body: FakeNode } | null = null) {
		super();
		this.tagName = namespaceURI ? tagName : tagName.toUpperCase();
		this.namespaceURI = namespaceURI;
		this.ownerDoc = ownerDoc;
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
		for (const ch of this.children) {
			if (ch instanceof FakeElement) (ch as any).blurIfContainsActive();
			ch.parentNode = null;
		}
		if (v === "") {
			this.children = [];
		} else {
			const text = new FakeTextNode(String(v));
			text.parentNode = this;
			this.children = [text];
		}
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
		for (const ch of this.children) {
			if (ch instanceof FakeElement) (ch as any).blurIfContainsActive();
			ch.parentNode = null;
		}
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
		if (this.ownerDoc) this.ownerDoc.activeElement = this;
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

export function matchesSelector(el: FakeElement, sel: string): boolean {
	for (const part of sel.split(",")) {
		const s = part.trim();
		if (s.startsWith("#") && el.id === s.slice(1)) return true;
		if (s.startsWith(".") && el.classList.contains(s.slice(1))) return true;
		if (s === "[data-view]" && el.hasAttribute("data-view")) return true;
		if (s === "a[href]" && el.tagName.toLowerCase() === "a" && el.hasAttribute("href")) return true;
		if (s === "button:not([disabled])" && el.tagName.toLowerCase() === "button" && !el.disabled && !el.hasAttribute("disabled")) return true;
		if (/^[a-z][a-z0-9]*$/i.test(s) && el.tagName.toLowerCase() === s.toLowerCase()) return true;
	}
	return false;
}

export function collectAllElements(rootEl: FakeElement): FakeElement[] {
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

export type FetchHandler = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

export function bootShellApp(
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

	const viewNames = ["overview", "graph", "work", "needs-you", "stats"];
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
	/* The secondary Definition link sits beside the tabs, not among them. */
	const definitionList = new FakeElement("ul", null, fakeDocument);
	definitionList.setAttribute("class", "right");
	const definitionItem = new FakeElement("li", null, fakeDocument);
	const definitionLink = new FakeElement("a", null, fakeDocument);
	definitionLink.setAttribute("data-view", "definition");
	definitionItem.append(definitionLink);
	definitionList.append(definitionItem);
	viewsNav.append(menuToggle, definitionList, headerScope, tabsList);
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
	/* The sidebar heading is the way back to the factories list. */
	const factoriesHeading = new FakeElement("h2", null, fakeDocument);
	const factoriesLink = new FakeElement("a", null, fakeDocument);
	factoriesLink.setAttribute("data-view", "factories");
	factoriesHeading.append(factoriesLink);
	sidebar.append(drawerClose, factoriesHeading, factoriesNav);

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
	const replaceHistory: string[] = [];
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
			replaceState(_s: unknown, _t: string, nextUrl: string) {
				replaceHistory.push(nextUrl);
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
		replaceHistory,
		definitionLink,
		factoriesLink,
		triggerResize,
		dispatchDocKey,
		dispatchWindowPopstate,
		dispose,
		fireTimers: () => {
			for (const [id, fn] of [...timers.entries()]) {
				timers.delete(id);
				fn();
			}
		},
		activeTimers: () => timers.size,
		setHidden: (hidden: boolean) => {
			fakeDocument.hidden = hidden;
			for (const fn of docListeners.get("visibilitychange") ?? []) fn({});
		},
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

export const jsonResp = (status: number, bodyObj: unknown) => ({
	ok: status >= 200 && status < 300,
	status,
	text: async () => JSON.stringify(bodyObj),
});

export const flushMicrotasks = async () => {
	for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};
