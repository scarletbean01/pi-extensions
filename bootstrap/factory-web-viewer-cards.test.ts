import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, collectAllElements, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

/* Ticket 08 (viewer-operator-ux), seam 2: the Factories page cards, the sidebar status dots and the list poll,
   driven through the served assets in the DOM harness. */

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-cards-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

const card = (id: string, name: string, summary: unknown) => ({ factory_id: id, name, current_version: "v2", management: "managed", summary });
const available = (state: string, extra: Record<string, unknown> = {}) => ({ evidence: "available", state, queue_depth: 0, attention_count: 0, ...extra });
const deletedFactory = { factory_id: "fac_del", name: "Retired", current_version: "v1", management: "managed", deleted: true, deletion: { deleted_at: "2026-12-01T00:00:00Z" } };
const damagedFactory = { factory_id: "fac_dmg", name: "Damaged", current_version: "v1", damaged: true, evidence: "unavailable", status: "uncertain", explanation: "Corrupt record" };
const payload = (factories: unknown[], extra: Record<string, unknown> = {}) => ({ factories, deleted: [deletedFactory], damaged: [damagedFactory], ...extra });
const mixed = payload([
	card("fac_run", "Runner", available("running", { queue_depth: 2, attention_count: 1, progress: { total: 3, finished: 1, active: [{ number: 2, id: "review", state_key: "running" }] } })),
	card("fac_blk", "Blocker", available("blocked", { queue_depth: 1, attention_count: 3, reason: "Held by another run." })),
	card("fac_idle", "Idler", available("idle")),
	card("fac_unc", "Unsure", available("uncertain", { attention_count: 1 })),
	card("fac_na", "Unreadable", { evidence: "unavailable", absence: "evidence unavailable", explanation: "Could not be read." }),
]);

type Boot = (search: string, fixtures?: Record<string, unknown>, options?: { narrow?: boolean }) => Promise<ReturnType<typeof bootShellApp> & { requested: string[] }>;
async function withViewer(t: test.TestContext, body: (boot: Boot) => Promise<void>) {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);
			const boot: Boot = async (search, fixtures = {}, options = {}) => {
				const requested: string[] = [];
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url, init) => {
					requested.push(url);
					const fixture = fixtures[url];
					if (typeof fixture === "function") return (fixture as (init?: { signal?: AbortSignal }) => any)(init);
					return jsonResp(200, fixture ?? {});
				}, options);
				await flushMicrotasks();
				return Object.assign(app, { requested });
			};
			await body(boot);
		},
	);
}

const text = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();
const cardsOf = (app: ReturnType<typeof bootShellApp>) => collectAllElements(app.content).filter((e) => e.tagName === "ARTICLE" && e.classList.contains("card") && e.querySelectorAll("h4").length);
const cardNamed = (app: ReturnType<typeof bootShellApp>, name: string) => cardsOf(app).find((c) => c.querySelectorAll("h4")[0]!.textContent === name)!;
const rowNamed = (app: ReturnType<typeof bootShellApp>, id: string) => app.factoriesList.querySelectorAll("a").find((a) => (a.getAttribute("href") ?? "").includes(`factory=${id}&`))!;

test("Factories page shows a card per factory with state, one-line status, queue depth and attention count", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?view=factories", { "/api/factories": mixed });
		assert.equal(cardsOf(app).length, 5, "one card per active factory");
		const running = text(cardNamed(app, "Runner"));
		assert.match(running, /● Running/);
		assert.match(running, /Running, step 2 of 3: review/);
		assert.match(running, /2 in the queue/);
		assert.match(running, /1 item needs attention/);
		const blocked = text(cardNamed(app, "Blocker"));
		assert.match(blocked, /⊘ Blocked/);
		assert.match(blocked, /Blocked: Held by another run\./);
		assert.match(blocked, /3 items need attention/);
		const idle = text(cardNamed(app, "Idler"));
		assert.match(idle, /○ Idle/);
		assert.match(idle, /Idle: nothing is waiting/);
		assert.match(idle, /Nothing waiting in the queue/);
		assert.match(idle, /Nothing needs you/);
		assert.match(text(cardNamed(app, "Unsure")), /\? Uncertain/);
		const unreadable = text(cardNamed(app, "Unreadable"));
		assert.match(unreadable, /Evidence unavailable/i);
		assert.match(unreadable, /Could not be read\./);
		assert.doesNotMatch(unreadable, /in the queue|Nothing needs you/, "no invented summary");
		// Deleted and damaged keep their sections and wording; the sidebar's Deleted section stays collapsed.
		assert.match(text(app.content), /Damaged \/ uncertain factories/);
		assert.match(text(app.content), /Permanently retired \(deleted\) factories/);
		const deletedDetails = app.factoriesList.parentNode!.querySelectorAll("details")[0]!;
		assert.equal(deletedDetails.getAttribute("open"), null);
	});
});

test("Opening a factory from a card uses a real link to its Overview (Definition for a damaged entry)", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?view=factories", { "/api/factories": mixed });
		const link = cardNamed(app, "Runner").querySelectorAll("a")[0]!;
		assert.equal(link.getAttribute("href"), "/?factory=fac_run&view=overview");
		assert.match(link.textContent, /Open Overview for Runner/);
		let prevented = false;
		const before = app.pushHistory.length;
		for (const fn of link.listeners.get("click") ?? []) fn({ ctrlKey: true, button: 0, preventDefault() { prevented = true; } });
		assert.equal(prevented, false, "a modified click is left to the browser");
		for (const fn of link.listeners.get("click") ?? []) fn({ button: 1, preventDefault() { prevented = true; } });
		assert.equal(prevented, false, "a middle click is left to the browser");
		assert.equal(app.pushHistory.length, before);
		for (const fn of link.listeners.get("click") ?? []) fn({ button: 0, preventDefault() { prevented = true; } });
		await flushMicrotasks();
		assert.equal(prevented, true);
		assert.equal(app.pushHistory.at(-1), "/?factory=fac_run&view=overview");
		const back = await boot("?view=factories", { "/api/factories": mixed });
		const damaged = collectAllElements(back.content).find((e) => e.tagName === "A" && (e.getAttribute("href") ?? "").includes("fac_dmg"))!;
		assert.equal(damaged.getAttribute("href"), "/?factory=fac_dmg&view=definition");
	});
});

test("Each sidebar row carries a status dot with a symbol, a word and a text alternative without duplicating attention wording", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?view=factories", { "/api/factories": mixed });
		const chipOf = (id: string) => rowNamed(app, id).querySelectorAll("span").find((s) => s.getAttribute("role") === "img")!;
		const accessibleText = (node: any): string => {
			if (!node) return "";
			if (typeof node.getAttribute !== "function") return node.textContent ?? "";
			if (node.getAttribute("aria-hidden") === "true") return "";
			if (node.getAttribute("role") === "img" && node.getAttribute("aria-label")) return node.getAttribute("aria-label");
			return (node.children ?? []).map(accessibleText).join(" ");
		};
		const run = chipOf("fac_run");
		assert.match(run.textContent, /^● Running$/, "symbol and word, not colour alone");
		assert.equal(run.getAttribute("aria-label"), "Status: Running");
		assert.match(text(rowNamed(app, "fac_run")), /1 to look at/);
		const runAcc = accessibleText(rowNamed(app, "fac_run")).replace(/\s+/g, " ").trim();
		assert.match(runAcc, /Status: Running/);
		assert.match(runAcc, /1 to look at/);
		assert.doesNotMatch(runAcc, /needs attention|need attention/i, "attention count is not duplicated in the accessible name");
		assert.equal(runAcc.match(/1 to look at/g)?.length, 1);
		assert.equal(chipOf("fac_idle").getAttribute("aria-label"), "Status: Idle");
		assert.match(chipOf("fac_blk").textContent, /^⊘ Blocked$/);
		assert.match(chipOf("fac_na").textContent, /Evidence unavailable/i, "an unreadable summary is not guessed");
		const side = text(app.factoriesList.parentNode as FakeElement);
		assert.match(side, /Damaged \/ uncertain \(1\)/);
		assert.match(side, /Evidence unavailable/i, "the damaged row says so");
		assert.match(side, /⊗ Deleted/);
	});
});

test("Factories page keeps #content aria-live off across polls while error state uses role=alert", async (t) => {
	await withViewer(t, async (boot) => {
		let list: unknown = mixed;
		const app = await boot("?view=factories", {
			"/api/factories": () => jsonResp(200, list),
			"/api/factories/fac_run/queue?filter=open": { factory_id: "fac_run", filter: "open", evidence: "available", total_count: 0, entries: [], explanation: "None", absence: "no records" },
		});
		assert.equal(app.content.getAttribute("aria-live"), "off", "Factories page must not poll inside a polite live region");
		list = payload([card("fac_run", "Runner", available("blocked", { reason: "Held." }))]);
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(app.content.getAttribute("aria-live"), "off", "aria-live stays off across list polls");

		// Switching to a tab that expects polite restores it cleanly.
		const link = cardNamed(app, "Runner").querySelectorAll("a")[0]!;
		for (const fn of link.listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		const workTab = app.tabsList.querySelectorAll("a").find((a) => a.getAttribute("data-view") === "work")!;
		assert.ok(workTab, "Work tab exists");
		for (const fn of workTab.listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.equal(app.content.getAttribute("aria-live"), "polite", "switching to Work restores aria-live=polite");

		// Initial load failure on Factories keeps #content aria-live="off" and surfaces the error via role="alert".
		const failing = await boot("?view=factories", { "/api/factories": () => jsonResp(503, { error: "Backend said no" }) });
		assert.equal(failing.content.getAttribute("aria-live"), "off");
		const alert = collectAllElements(failing.content).find((e) => e.getAttribute("role") === "alert");
		assert.ok(alert, "error state must expose role=alert");
		assert.match(text(alert), /Backend said no/);
	});
});

test("Renaming a factory across a poll updates both the card heading and its action link label", async (t) => {
	await withViewer(t, async (boot) => {
		let list: unknown = mixed;
		const app = await boot("?view=factories", { "/api/factories": () => jsonResp(200, list) });
		const cardBefore = cardNamed(app, "Runner");
		const linkBefore = cardBefore.querySelectorAll("a")[0]!;
		assert.equal(linkBefore.textContent, "Open Overview for Runner");
		list = payload([
			card("fac_run", "RunnerRenamed", available("running", { queue_depth: 2, attention_count: 1, progress: { total: 3, finished: 1, active: [{ number: 2, id: "review", state_key: "running" }] } })),
			card("fac_blk", "Blocker", available("blocked", { queue_depth: 1, attention_count: 3, reason: "Held by another run." })),
			card("fac_idle", "Idler", available("idle")),
			card("fac_unc", "Unsure", available("uncertain", { attention_count: 1 })),
			card("fac_na", "Unreadable", { evidence: "unavailable", absence: "evidence unavailable", explanation: "Could not be read." }),
		]);
		app.fireTimers();
		await flushMicrotasks();
		const cardAfter = cardNamed(app, "RunnerRenamed");
		assert.equal(cardAfter, cardBefore, "card is patched in place");
		const linkAfter = cardAfter.querySelectorAll("a")[0]!;
		assert.equal(linkAfter, linkBefore, "link node is preserved in place");
		assert.equal(linkAfter.textContent, "Open Overview for RunnerRenamed");
	});
});

test("The list poll patches rows in place: focus, the open drawer and selection survive, and nothing overlaps", async (t) => {
	await withViewer(t, async (boot) => {
		let list: unknown = mixed;
		let release: ((r: unknown) => void) | undefined;
		let calls = 0;
		const app = await boot("?factory=fac_run&view=work", {
			"/api/factories/fac_run/queue?filter=open": { factory_id: "fac_run", filter: "open", evidence: "available", total_count: 0, entries: [], explanation: "None", absence: "no records" },
			"/api/factories": () => { calls++; return release === undefined && calls > 1 ? new Promise((r) => { release = r; }) : jsonResp(200, list); },
			"/api/factories/fac_run/live": { factory_id: "fac_run", current_version: "v2", checked_at: "2026-12-21T12:00:00Z", state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "None" } },
			"/api/factories/fac_run/queue?filter=all": { factory_id: "fac_run", filter: "all", evidence: "available", total_count: 0, entries: [], explanation: "None", head_status: { eligible: false, blocking_kind: "empty", explanation: "None" } },
		}, { narrow: true });
		assert.equal(calls, 1);
		app.menuToggle.focus();
		for (const fn of app.menuToggle.listeners.get("click") ?? []) fn({});
		assert.equal(app.sidebar.classList.contains("open"), true, "the drawer is open");
		const row = rowNamed(app, "fac_blk");
		row.focus();
		const rowsBefore = app.factoriesList.children.slice();
		// A tick starts a request; a second tick while it is in flight starts none.
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(calls, 2);
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(calls, 2, "requests never overlap");
		await app.context.loadFactoriesList({ poll: true });
		assert.equal(calls, 2, "a tick that finds a read in flight starts nothing");
		// The poll answers with a changed list.
		list = payload([
			card("fac_run", "Runner", available("running", { queue_depth: 4 })),
			card("fac_blk", "Blocker", available("idle")),
			card("fac_idle", "Idler", available("idle")),
			card("fac_unc", "Unsure", available("uncertain", { attention_count: 1 })),
			card("fac_na", "Unreadable", available("waiting")),
		]);
		release!(jsonResp(200, list));
		await flushMicrotasks();
		assert.equal(app.factoriesList.children.length, rowsBefore.length);
		app.factoriesList.children.forEach((child, i) => assert.equal(child, rowsBefore[i], "rows are reused, not rebuilt"));
		assert.equal(app.fakeDocument.activeElement, row, "keyboard focus stays on the row");
		assert.match(text(row), /○ Idle/, "the dot refreshed");
		assert.match(text(rowNamed(app, "fac_na")), /◷ Waiting/);
		assert.equal(app.sidebar.classList.contains("open"), true, "the drawer was not reset");
		assert.equal(rowNamed(app, "fac_run").getAttribute("aria-current"), "page", "the selected row keeps its marker");
		assert.equal(app.activeTimers(), 1, "the next tick is armed after the read");
	});
});

test("The list poll pauses while the page is hidden and refreshes at once when it is visible again", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?view=factories", { "/api/factories": mixed });
		assert.equal(app.requested.filter((u) => u === "/api/factories").length, 1);
		assert.equal(app.activeTimers(), 1);
		app.setHidden(true);
		assert.equal(app.activeTimers(), 0, "hiding the page cancels the tick");
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(app.requested.filter((u) => u === "/api/factories").length, 1, "no request while hidden");
		app.setHidden(false);
		await flushMicrotasks();
		assert.equal(app.requested.filter((u) => u === "/api/factories").length, 2, "visible again refreshes at once");
		assert.equal(app.activeTimers(), 1);
	});
});

test("A failed poll keeps the last list under the Stale banner and recovers; a failed first read keeps retrying", async (t) => {
	await withViewer(t, async (boot) => {
		let mode: "ok" | "fail" = "ok";
		const app = await boot("?view=factories", { "/api/factories": () => (mode === "ok" ? jsonResp(200, mixed) : jsonResp(503, { error: "Backend said no" })) });
		mode = "fail";
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(cardsOf(app).length, 5, "the last good cards stay");
		assert.match(text(app.content), /Stale/);
		assert.match(text(app.factoriesList.parentNode as FakeElement), /Stale/);
		assert.ok(rowNamed(app, "fac_run"), "the sidebar keeps its rows");
		mode = "ok";
		app.fireTimers();
		await flushMicrotasks();
		assert.doesNotMatch(text(app.content), /Stale/);
		assert.equal(cardsOf(app).length, 5);

		mode = "fail";
		const failing = await boot("?view=factories", { "/api/factories": () => (mode === "ok" ? jsonResp(200, mixed) : jsonResp(503, { error: "Backend said no" })) });
		assert.match(text(failing.content), /Backend said no/);
		mode = "ok";
		failing.fireTimers();
		await flushMicrotasks();
		assert.equal(cardsOf(failing).length, 5, "a later poll recovers a failed first read");
	});
});

test("A poll that is in flight when the user navigates lands without disturbing the new view", async (t) => {
	await withViewer(t, async (boot) => {
		let release: ((r: unknown) => void) | undefined;
		let calls = 0;
		const live = { factory_id: "fac_run", current_version: "v2", checked_at: "2026-12-21T12:00:00Z", state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "None" } };
		const app = await boot("?view=factories", {
			"/api/factories": () => (++calls === 2 ? new Promise((r) => { release = r; }) : jsonResp(200, mixed)),
			"/api/factories/fac_run/live": live,
			"/api/factories/fac_run/queue?filter=all": { factory_id: "fac_run", filter: "all", evidence: "available", total_count: 0, entries: [], explanation: "None", head_status: { eligible: false, blocking_kind: "empty", explanation: "None" } },
		});
		app.fireTimers();
		await flushMicrotasks();
		const link = cardNamed(app, "Runner").querySelectorAll("a")[0]!;
		for (const fn of link.listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.equal(app.locationObj.search, "?factory=fac_run&view=overview");
		const overviewText = text(app.content);
		release!(jsonResp(200, payload([card("fac_run", "Runner", available("blocked", { reason: "Held." }))])));
		await flushMicrotasks();
		assert.equal(text(app.content), overviewText, "the Overview is untouched by the late list");
		assert.match(text(rowNamed(app, "fac_run")), /⊘ Blocked/, "the sidebar took the new status");
		assert.equal(app.activeTimers(), 2, "both the live poll and list poll timers are armed");
	});
});

test("Status dot and card chip colours keep their text readable (the viewer has no dark mode, so light only)", async (t0) => {
	const { readFileSync } = await import("node:fs");
	const css = readFileSync(new URL("../factory/viewer/assets/vendor/materialize/materialize.min.css", import.meta.url), "utf8");
	const app = readFileSync(new URL("../factory/viewer/assets/app.js", import.meta.url), "utf8");
	const tones = Object.fromEntries([...app.matchAll(/^\s+(ok|warn|error|info|muted|stale): "([^"]+)",$/gm)].map((m) => [m[1]!, m[2]!]));
	const hex = (selector: string) => {
		const m = css.match(new RegExp(`${selector.replace(/\./g, "\\.")}\\{(?:background-)?color:#([0-9a-fA-F]{3,6})[ ;}]`));
		assert.ok(m, `${selector} is in the vendored CSS`);
		return m![1]!.length === 3 ? [...m![1]!].map((c) => c + c).join("") : m![1]!;
	};
	const lum = (h: string) => {
		const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
		return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
	};
	const ratio = (a: string, b: string) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };
	assert.equal(Object.keys(tones).length, 6);
	for (const [tone, classes] of Object.entries(tones)) {
		const [bgBase, bgShade, fgBase, fgShade] = classes.split(" ");
		const bg = hex(`.${bgBase}.${bgShade}`);
		const fg = hex(`.${fgBase}.${fgShade}`);
		t0.diagnostic(`${tone} ${ratio(bg, fg).toFixed(2)}:1`); assert.ok(ratio(bg, fg) >= 4.5, `${tone}: chip text ${fg} on ${bg} is ${ratio(bg, fg).toFixed(2)}:1`);
	}
});

test("Nit 4: Operator-closed Factories identifiers Details stays closed across unrelated metadata changes", async (t) => {
	await withViewer(t, async (boot) => {
		let current = payload([
			{ ...card("fac_a", "Alpha", available("idle")), current_version: "", management: "managed" },
			{ ...card("fac_b", "Beta", available("idle")), current_version: "v1", management: "managed" },
		]);
		const app = await boot("?view=factories", {
			"/api/factories": () => jsonResp(200, current),
		});
		const details = app.content.querySelectorAll("details").find((d) => d.querySelector("summary")?.textContent === "Details")!;
		assert.equal(details.hasAttribute("open"), true, "auto-opens when a factory lacks current_version");

		// Operator closes Details manually.
		details.open = false;
		details.removeAttribute("open");
		for (const fn of details.listeners.get("toggle") ?? []) fn({});

		// Unrelated factory changes name/version while fac_a still lacks current_version.
		current = payload([
			{ ...card("fac_a", "Alpha", available("idle")), current_version: "", management: "managed" },
			{ ...card("fac_b", "Beta Renamed", available("idle")), current_version: "v2", management: "managed" },
		]);
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(details.hasAttribute("open"), false, "operator-closed Details stays closed after unrelated metadata update");
		app.dispose();
	});
});
