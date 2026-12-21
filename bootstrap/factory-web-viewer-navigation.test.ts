import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

/* Ticket 05 (viewer-operator-ux): five tabs, the Definition link, the Factories landing and every old ?view= redirect,
   driven through the served assets in the DOM harness. */

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-navigation-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" };
const deletedAt = "2026-12-01T00:00:00Z";
const deletedFactory = { factory_id: "fac_del", name: "Retired", current_version: "v1", management: "managed", deleted: true, deletion: { deleted_at: deletedAt } };

const queueRow = (position: number, reference: string, extra: Record<string, unknown> = {}) => ({
	input_id: `in-${position}`, reference, queue_position: position, bound_version: "v3", disposition: "queued", disposition_explanation: "Waiting",
	uncertain: false, accepted_at: "2026-12-21T10:00:00Z", is_head: position === 1, receipt_url: `/?factory=fac_1&view=receipts&reference=${reference}`, ...extra,
});
const queueOf = (entries: unknown[], extra: Record<string, unknown> = {}) => ({
	factory_id: "fac_1", filter: "open", evidence: "available", total_count: entries.length, entries, explanation: "Open queue", ...extra,
});
const receiptOf = (reference: string, factoryId = "fac_1") => ({
	type: "receipt", factory_id: factoryId, reference, input_id: "in-1", queue_position: 1, accepted_at: "2026-12-21T10:00:00Z",
	bound_version: "v3", current_version: "v3", disposition: "queued", disposition_explanation: "Waiting",
	attempt: { attempt_id: "att-1", state: "released", state_explanation: "Released", bound_version: "v3", task_id: "task-1", request_id: "req-1", release_authorized: true, release_authorized_at: "t0", created_at: "t0", updated_at: "t1", uncertain: false },
});
const requestsOf = (factoryId = "fac_1", extra: Record<string, unknown> = {}) => ({
	factory_id: factoryId, evidence: "available", explanation: "Requests",
	records: [{ request_id: "req-1", kind: "direction", state: "pending", uncertain: false, question: "Proceed with the plan?", response_recorded: false, response_consumed: false, choices: [] }],
	...extra,
});
const proposalsOf = (factoryId = "fac_1", extra: Record<string, unknown> = {}) => ({
	factory_id: factoryId, evidence: "available", explanation: "Proposals", note: "Not active.",
	records: [{ proposal_id: "prop-1", action: "add", reference: "p-1", text: "Prefer small commits", provenance: { source: "agent" }, outcome: "confirmed", outcome_explanation: "Confirmed", file_sync_state: "synced", uncertain: false }],
	...extra,
});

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
					if (url === "/api/factories" && !("/api/factories" in fixtures)) return jsonResp(200, { factories: [factory], deleted: [deletedFactory], damaged: [] });
					const fixture = fixtures[url];
					if (typeof fixture === "function") return (fixture as (init?: { signal?: AbortSignal }) => any)(init);
					return fixture === undefined ? jsonResp(404, { error: "Not found" }) : jsonResp(200, fixture);
				}, options);
				await flushMicrotasks();
				return Object.assign(app, { requested });
			};
			await body(boot);
		},
	);
}

const text = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();
const link = (app: ReturnType<typeof bootShellApp>, view: string) => app.body.querySelectorAll("[data-view]").find((a) => a.getAttribute("data-view") === view)!;
const click = async (el: FakeElement, event: Record<string, unknown> = { button: 0 }) => {
	for (const fn of el.listeners.get("click") ?? []) fn({ preventDefault() {}, ...event });
	await flushMicrotasks();
};
/* A native <details> fires `toggle` after the browser flips `open`; the fake DOM does neither, so the test does both. */
const setRow = async (summary: FakeElement, open: boolean) => {
	const details = summary.parentNode as FakeElement;
	details.open = open;
	if (open) details.setAttribute("open", ""); else details.removeAttribute("open");
	for (const fn of details.listeners.get("toggle") ?? []) fn({});
	await flushMicrotasks();
};
const rowSummaries = (app: ReturnType<typeof bootShellApp>) => app.content.querySelectorAll("summary").filter((s) => !/^Details$/.test(s.textContent));

test("Five tabs and a secondary Definition link replace the eight tabs, and Factories stays reachable from the sidebar heading", async (t) => {
	await withViewer(t, async (boot) => {
		const none = await boot("");
		assert.deepEqual(
			none.tabsList.querySelectorAll("[data-view]").map((a) => [a.getAttribute("data-view"), text(a)]),
			[["overview", "Overview"], ["graph", "Graph"], ["work", "Work"], ["needs-you", "Needs you"], ["stats", "Stats"]],
			"exactly five tabs, in order",
		);
		assert.equal(text(link(none, "definition")), "Definition");
		assert.equal(none.tabsList.querySelectorAll("[data-view]").includes(link(none, "definition")), false, "Definition is not one of the tabs");
		assert.equal(text(link(none, "factories")), "Factories");
		assert.equal(none.mainContent.querySelector("#view-heading")!.textContent, "Factories", "no factory selected lands on the Factories list");
		for (const view of ["overview", "graph", "work", "needs-you", "stats", "definition"]) {
			assert.equal(link(none, view).getAttribute("aria-disabled"), "true", `${view} stays disabled until a factory is selected`);
			assert.equal(link(none, view).hasAttribute("href"), false);
		}
		assert.equal(link(none, "factories").getAttribute("aria-current"), "page");
		assert.match(none.content.textContent, /Alpha/);
		none.dispose();

		const app = await boot("?factory=fac_1", { "/api/factories/fac_1/live": { factory_id: "fac_1", current_version: "v3", checked_at: "2026-12-21T12:00:00Z", state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "None" } } });
		assert.equal(link(app, "overview").getAttribute("aria-current"), "page", "a selected factory opens the Overview");
		assert.equal(link(app, "overview").classList.contains("active"), true);
		assert.equal(link(app, "factories").hasAttribute("aria-current"), false);
		assert.equal(link(app, "factories").getAttribute("href"), "/?factory=fac_1&view=factories", "the sidebar heading leads back to the Factories list");
		await click(link(app, "factories"));
		assert.equal(app.locationObj.search, "?factory=fac_1&view=factories");
		assert.equal(app.mainContent.querySelector("#view-heading")!.textContent, "Factories");
		assert.equal(link(app, "factories").getAttribute("aria-current"), "page");
		assert.equal(app.tabsList.querySelectorAll("[data-view]").some((a) => a.hasAttribute("aria-current")), false, "no tab is current on the Factories list");
		app.dispose();

		// On a narrow screen the sidebar heading link closes the drawer as it navigates, so the page behind it is not left inert.
		const narrow = await boot("?factory=fac_1&view=stats", {}, { narrow: true });
		for (const fn of narrow.menuToggle.listeners.get("click") ?? []) fn({});
		assert.equal(narrow.sidebar.classList.contains("open"), true);
		await click(link(narrow, "factories"));
		assert.equal(narrow.sidebar.classList.contains("open"), false, "the drawer closes");
		assert.equal(narrow.mainContent.hasAttribute("inert"), false, "the page behind it is no longer inert");
		assert.equal(narrow.locationObj.search, "?factory=fac_1&view=factories");
		narrow.dispose();
	});
});

test("Every old ?view= value redirects to its new home with every other parameter preserved, replacing the history entry", async (t) => {
	await withViewer(t, async (boot) => {
		const homes: Record<string, string> = { live: "graph", inspect: "definition", queue: "work", receipts: "work", requests: "needs-you", proposals: "needs-you", metrics: "stats" };
		const params: Array<[string, string, string]> = [
			["factory", "fac_1", "fac_1"], ["version", "v2", "v2"], ["node", "merge", "merge"], ["filter", "all", "all"], ["reference", "t08:run-v3", "t08%3Arun-v3"],
		];
		let checked = 0;
		for (const [oldView, newView] of Object.entries(homes)) {
			for (let mask = 0; mask < 1 << params.length; mask++) {
				const chosen = params.filter((_p, i) => mask & (1 << i));
				const old = new URLSearchParams([...chosen.map(([k, v]): [string, string] => [k, v]), ["view", oldView]]).toString();
				const app = await boot(`?${old}`);
				const encoded = (name: string) => chosen.filter(([k]) => k === name).map(([k, _v, enc]) => `${k}=${enc}`);
				const want = `?${[...encoded("factory"), `view=${newView}`, ...encoded("version"), ...encoded("node"), ...encoded("filter"), ...encoded("reference")].join("&")}`;
				assert.equal(app.locationObj.search, want, `?${old} redirects to ${want}`);
				assert.equal(app.replaceHistory.length, 1, `?${old} is replaced once`);
				assert.deepEqual(app.pushHistory, [], `?${old} adds no history entry, so Back does not return to it`);
				app.dispose();
				checked++;
			}
		}
		assert.equal(checked, 7 * 32);

		// The Factories list keeps working and is not redirected.
		const factories = await boot("?view=factories");
		assert.equal(factories.locationObj.search, "?view=factories");
		assert.equal(factories.replaceHistory.length, 0);
		factories.dispose();

		// Parameters that make no sense are dropped rather than carried over blindly.
		const bad = await boot("?factory=../x&view=queue&filter=sideways&version=bad&node=a/b&reference=%20%20");
		assert.equal(bad.locationObj.search, "?view=work");
		bad.dispose();
	});
});

test("Back never returns to an old URL: in-page navigation and popstate both land on the new URL", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=queue&filter=all", { "/api/factories/fac_1/queue?filter=all": queueOf([queueRow(1, "ref-1")], { filter: "all" }) });
		assert.equal(app.locationObj.search, "?factory=fac_1&view=work&filter=all");
		assert.deepEqual(app.replaceHistory, ["/?factory=fac_1&view=work&filter=all"]);
		assert.deepEqual(app.pushHistory, []);

		// A link to an old URL (any href already shown anywhere) is pushed as its new URL, never as the old one.
		app.context.navigateToUrl("/?factory=fac_1&view=receipts&reference=ref-1", true);
		await flushMicrotasks();
		assert.deepEqual(app.pushHistory, ["/?factory=fac_1&view=work&reference=ref-1"]);
		assert.equal(app.locationObj.search, "?factory=fac_1&view=work&reference=ref-1");
		assert.equal(link(app, "work").classList.contains("active"), true);

		// Going back lands on the entry that was replaced, which is already the new URL.
		app.dispatchWindowPopstate("?factory=fac_1&view=work&filter=all");
		await flushMicrotasks();
		assert.equal(app.locationObj.search, "?factory=fac_1&view=work&filter=all");
		assert.equal(app.pushHistory.length, 1, "Back adds nothing");

		// A fragment on the old URL survives the redirect.
		(app.locationObj as { hash?: string }).hash = "#proposals";
		app.dispatchWindowPopstate("?factory=fac_1&view=proposals");
		await flushMicrotasks();
		assert.equal(app.replaceHistory.at(-1), "/?factory=fac_1&view=needs-you#proposals");
		(app.locationObj as { hash?: string }).hash = "";

		// A history entry written by an older viewer is rewritten in place, not pushed.
		app.dispatchWindowPopstate("?factory=fac_1&view=metrics");
		await flushMicrotasks();
		assert.equal(app.locationObj.search, "?factory=fac_1&view=stats");
		assert.equal(app.pushHistory.length, 1);
		assert.equal(app.replaceHistory.at(-1), "/?factory=fac_1&view=stats");
		assert.equal(link(app, "stats").getAttribute("aria-current"), "page");
		app.dispose();
	});
});

test("Work rows expand to their receipt, read only when a row first opens, and a receipt deep link opens its row", async (t) => {
	await withViewer(t, async (boot) => {
		const fixtures = {
			"/api/factories/fac_1/queue?filter=open": queueOf([queueRow(1, "ref-1"), queueRow(2, "ref-2", { is_head: false })]),
			"/api/factories/fac_1/receipts?reference=ref-1": receiptOf("ref-1"),
			"/api/factories/fac_1/receipts?reference=ref-2": receiptOf("ref-2"),
		};
		const app = await boot("?factory=fac_1&view=work", fixtures);
		const rows = rowSummaries(app);
		assert.equal(rows.length, 2, "one expandable row per queue entry");
		assert.match(text(rows[0]), /ref-1/);
		assert.equal(app.requested.some((u) => u.includes("/receipts")), false, "no receipt is read before a row opens");
		assert.equal(rows[0].parentNode instanceof Object && (rows[0].parentNode as FakeElement).tagName, "DETAILS", "rows are native disclosures");

		await setRow(rows[0], true);
		assert.equal(app.requested.filter((u) => u.includes("/receipts")).length, 1);
		const first = rows[0].parentNode as FakeElement;
		assert.match(first.textContent, /Receipt evidence is not a run report\./, "the receipt facts sit inside the row");
		assert.match(first.textContent, /Recorded launch attempt/);
		assert.equal((rows[1].parentNode as FakeElement).textContent.includes("not a run report"), false, "other rows stay unread");
		await setRow(rows[0], true);
		assert.equal(app.requested.filter((u) => u.includes("/receipts")).length, 1, "opening a row again does not read it again");
		assert.equal(app.content.querySelectorAll("form").length, 1, "the lookup form is the only form (a read-only lookup, no control that acts)");
		app.dispose();

		// Old receipt deep link: lands in Work with that row open, and only that receipt is read.
		const deep = await boot("?factory=fac_1&view=receipts&reference=ref-2&filter=open", fixtures);
		assert.equal(deep.locationObj.search, "?factory=fac_1&view=work&filter=open&reference=ref-2");
		const deepRows = rowSummaries(deep);
		assert.equal((deepRows[1].parentNode as FakeElement).hasAttribute("open"), true, "the referenced row is open");
		assert.equal((deepRows[0].parentNode as FakeElement).hasAttribute("open"), false);
		assert.deepEqual(deep.requested.filter((u) => u.includes("/receipts")), ["/api/factories/fac_1/receipts?reference=ref-2"]);
		assert.match((deepRows[1].parentNode as FakeElement).textContent, /Receipt evidence is not a run report\./);
		assert.equal(link(deep, "work").classList.contains("active"), true);
		deep.dispose();

		// A reference that is not in the list (a finished input under the open filter) opens on its own above the rows.
		const outside = await boot("?factory=fac_1&view=work&reference=ref-9", { ...fixtures, "/api/factories/fac_1/receipts?reference=ref-9": receiptOf("ref-9") });
		const outsideRows = rowSummaries(outside);
		assert.equal(outsideRows.length, 3);
		assert.match(text(outsideRows[0]), /ref-9/);
		assert.equal((outsideRows[0].parentNode as FakeElement).hasAttribute("open"), true);
		assert.match((outsideRows[0].parentNode as FakeElement).textContent, /Receipt evidence is not a run report\./);
		outside.dispose();

		// An unreadable receipt is an error inside its row, and the rest of Work stays usable.
		const broken = await boot("?factory=fac_1&view=work", { ...fixtures, "/api/factories/fac_1/receipts?reference=ref-1": () => jsonResp(404, { error: "No such receipt" }) });
		await setRow(rowSummaries(broken)[0], true);
		assert.match((rowSummaries(broken)[0].parentNode as FakeElement).textContent, /No such receipt/);
		assert.equal(rowSummaries(broken).length, 2);
		broken.dispose();

		// The lookup form opens a receipt by reference inside Work.
		const lookup = await boot("?factory=fac_1&view=work", fixtures);
		const input = lookup.content.querySelector("#receipt-ref-input")!;
		input.value = "ref-2";
		const form = lookup.content.querySelector("form")!;
		for (const fn of form.listeners.get("submit") ?? []) fn({ preventDefault() {} });
		await flushMicrotasks();
		assert.deepEqual(lookup.pushHistory, ["/?factory=fac_1&view=work&filter=open&reference=ref-2"]);
		assert.equal((rowSummaries(lookup)[1].parentNode as FakeElement).hasAttribute("open"), true);
		lookup.dispose();
	});
});

test("A failed queue read still shows a deep-linked receipt and the lookup form, and a failed receipt is read again when reopened", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=receipts&reference=ref-1", {
			"/api/factories/fac_1/queue?filter=open": () => jsonResp(503, { error: "Queue is down" }),
			"/api/factories/fac_1/receipts?reference=ref-1": receiptOf("ref-1"),
		});
		assert.match(app.content.textContent, /Queue is down/);
		assert.match(app.content.textContent, /Receipt evidence is not a run report\./, "the receipt is read independently of the queue");
		assert.ok(app.requested.includes("/api/factories/fac_1/receipts?reference=ref-1"));
		assert.equal(app.content.querySelectorAll("form").length, 1, "the lookup form stays");
		app.dispose();

		let calls = 0;
		const retry = await boot("?factory=fac_1&view=work", {
			"/api/factories/fac_1/queue?filter=open": queueOf([queueRow(1, "ref-1")]),
			"/api/factories/fac_1/receipts?reference=ref-1": () => (++calls === 1 ? jsonResp(503, { error: "Flaky" }) : jsonResp(200, receiptOf("ref-1"))),
		});
		await setRow(rowSummaries(retry)[0], true);
		assert.match(text(retry.content), /Flaky/);
		await setRow(rowSummaries(retry)[0], false);
		assert.equal(calls, 1, "closing a failed row does not read it again");
		await setRow(rowSummaries(retry)[0], true);
		assert.equal(calls, 2, "reopening a failed row reads it again");
		assert.match(text(retry.content), /not a run report/);
		await setRow(rowSummaries(retry)[0], false);
		await setRow(rowSummaries(retry)[0], true);
		assert.equal(calls, 2, "a read that worked is not repeated");
		retry.dispose();
	});
});

test("Needs you shows Requests and Proposals as two read-only sections, each failing on its own", async (t) => {
	await withViewer(t, async (boot) => {
		const both = {
			"/api/factories/fac_1/requests": requestsOf(),
			"/api/factories/fac_1/proposals": proposalsOf(),
		};
		const app = await boot("?factory=fac_1&view=needs-you", both);
		assert.equal(app.mainContent.querySelector("#view-heading")!.textContent, "Needs you");
		assert.deepEqual(app.content.querySelectorAll("h3").map((h) => text(h)), ["Requests", "Proposals"]);
		assert.match(app.content.textContent, /Proceed with the plan\?/);
		assert.match(app.content.textContent, /Prefer small commits/);
		assert.deepEqual(app.requested.filter((u) => u.startsWith("/api/factories/fac_1/")).sort(), ["/api/factories/fac_1/proposals", "/api/factories/fac_1/requests"]);
		assert.equal(app.content.querySelectorAll("button, input, select, textarea, form").length, 0, "no control that acts");
		assert.equal(link(app, "needs-you").getAttribute("aria-current"), "page");
		app.dispose();

		// Old Requests and Proposals URLs land in the same tab.
		for (const old of ["requests", "proposals"]) {
			const redirected = await boot(`?factory=fac_1&view=${old}`, both);
			assert.equal(redirected.locationObj.search, "?factory=fac_1&view=needs-you");
			assert.deepEqual(redirected.content.querySelectorAll("h3").map((h) => text(h)), ["Requests", "Proposals"]);
			redirected.dispose();
		}

		// One section failing leaves the other readable.
		const partial = await boot("?factory=fac_1&view=needs-you", { ...both, "/api/factories/fac_1/requests": () => jsonResp(503, { error: "Requests are down" }) });
		assert.match(partial.content.textContent, /Requests are down/);
		assert.match(partial.content.textContent, /Prefer small commits/);
		partial.dispose();

		// A Deleted factory keeps its banner (once) and its readable records.
		const deleted = await boot("?factory=fac_del&view=needs-you", {
			"/api/factories/fac_del/requests": requestsOf("fac_del", { deleted: true, deletion: { deleted_at: deletedAt } }),
			"/api/factories/fac_del/proposals": proposalsOf("fac_del", { deleted: true, deletion: { deleted_at: deletedAt } }),
		});
		assert.ok(deleted.content.textContent.includes(deletedAt), "the deletion time is shown");
		assert.equal(deleted.content.textContent.split(deletedAt).length - 1, 1, "the Deleted banner appears once");
		assert.match(deleted.content.textContent, /Proceed with the plan\?/);
		assert.match(deleted.content.textContent, /Prefer small commits/);
		deleted.dispose();
	});
});

test("Definition shows the Inspect content, keeps version and node, and reads as the current page without a tab indicator", async (t) => {
	await withViewer(t, async (boot) => {
		const inspect = {
			factory_id: "fac_1", current_version: "v3", inspected_version: "v1", evidence: "available",
			attention_summary: { name: "Alpha", management: { state: "managed" }, stop_state: { state: "active" }, current_version: { version: "v3" } },
			versions: [{ version: "v1", current: false, inspected: true, restored_from: { absence: "not applicable" }, digest: "abcdef0123456789abcd", created_at: "t0", evidence: "available" }],
			definition: { version: "v1", topology: "graph", restored_from: { absence: "not applicable" }, nodes: [] },
			operation_evidence: {},
		};
		const app = await boot("?factory=fac_1&view=inspect&version=v1&node=merge", { "/api/factories/fac_1/inspect?version=v1&node=merge": inspect });
		assert.equal(app.locationObj.search, "?factory=fac_1&view=definition&version=v1&node=merge");
		assert.ok(app.requested.includes("/api/factories/fac_1/inspect?version=v1&node=merge"), "the Inspect API route is unchanged");
		assert.equal(app.mainContent.querySelector("#view-heading")!.textContent, "Definition");
		assert.equal(link(app, "definition").getAttribute("aria-current"), "page");
		assert.equal(link(app, "definition").classList.contains("active"), true);
		assert.equal(app.tabIndicator.style.width, "0px", "Definition is not a tab, so the indicator is hidden");
		assert.equal((link(app, "definition").parentNode as FakeElement).classList.contains("active"), true, "the Definition list item carries the current-page cue (tag names are upper-case, as in a real DOM)");
		assert.equal(app.tabsList.querySelectorAll("[data-view]").some((a) => a.hasAttribute("aria-current")), false);
		app.dispose();
	});
});

test("Stats and Graph keep their content under the new names, and the Overview's links use the new homes", async (t) => {
	await withViewer(t, async (boot) => {
		const metrics = { factory_id: "fac_1", evidence: "unavailable", explanation: "Metrics are gone" };
		const stats = await boot("?factory=fac_1&view=metrics", { "/api/factories/fac_1/metrics": metrics });
		assert.equal(stats.locationObj.search, "?factory=fac_1&view=stats");
		assert.equal(stats.mainContent.querySelector("#view-heading")!.textContent, "Stats");
		assert.ok(stats.requested.includes("/api/factories/fac_1/metrics"));
		stats.dispose();

		const live = { factory_id: "fac_1", current_version: "v3", checked_at: "2026-12-21T12:00:00Z", state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "None" } };
		const graph = await boot("?factory=fac_1&view=live", { "/api/factories/fac_1/live": live });
		assert.equal(graph.locationObj.search, "?factory=fac_1&view=graph");
		assert.equal(graph.mainContent.querySelector("#view-heading")!.textContent, "Graph");
		assert.ok(graph.requested.includes("/api/factories/fac_1/live"));
		graph.dispose();

		// A server-supplied old page link (a queue entry's receipt_url) is shown as its new URL.
		const work = await boot("?factory=fac_1&view=work", { "/api/factories/fac_1/queue?filter=open": queueOf([queueRow(1, "ref-1")]) });
		const hrefs = work.content.querySelectorAll("a").map((a) => a.getAttribute("href") ?? "");
		assert.ok(hrefs.includes("/?factory=fac_1&view=work&reference=ref-1"), "the receipt link in Queue evidence points into Work");
		assert.equal(hrefs.some((h) => /view=(live|inspect|queue|receipts|requests|proposals|metrics)\b/.test(h)), false, "no link shown uses a retired view name");
		work.dispose();
	});
});

test("Cold-load race on Work: /queue resolving before /api/factories auto-opens Queue evidence on version mismatch unless operator toggled it", async (t) => {
	await withViewer(t, async (boot) => {
		let releaseFactories!: (r: unknown) => void;
		const app = await boot("?factory=fac_1&view=work", {
			"/api/factories": () => new Promise((r) => { releaseFactories = r; }),
			"/api/factories/fac_1/queue?filter=open": queueOf([queueRow(1, "ref-1", { bound_version: "v1" })]),
		});
		const evDetails = app.content.querySelectorAll("details").find((d) => d.querySelector("h3") && text(d.querySelector("h3")!) === "Queue evidence")!;
		assert.ok(evDetails, "Work Evidence disclosure uses h3 (no h2 -> h4 skip)");
		assert.equal(evDetails.hasAttribute("open"), false, "closed before /api/factories supplies current_version");
		releaseFactories(jsonResp(200, [{ factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" }]));
		await flushMicrotasks();
		assert.equal(evDetails.hasAttribute("open"), true, "auto-opens once /api/factories reports a differing current_version");
		app.dispose();
	});

	// Operator manually toggles before /api/factories resolves: choice is preserved.
	await withViewer(t, async (boot) => {
		let releaseFactories!: (r: unknown) => void;
		const app = await boot("?factory=fac_1&view=work", {
			"/api/factories": () => new Promise((r) => { releaseFactories = r; }),
			"/api/factories/fac_1/queue?filter=open": queueOf([queueRow(1, "ref-1", { bound_version: "v1" })]),
		});
		const evDetails = app.content.querySelectorAll("details").find((d) => d.querySelector("h3") && text(d.querySelector("h3")!) === "Queue evidence")!;
		evDetails.open = true;
		evDetails.setAttribute("open", "");
		for (const fn of evDetails.listeners.get("toggle") ?? []) fn({});
		evDetails.open = false;
		evDetails.removeAttribute("open");
		for (const fn of evDetails.listeners.get("toggle") ?? []) fn({});
		releaseFactories(jsonResp(200, [{ factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" }]));
		await flushMicrotasks();
		assert.equal(evDetails.hasAttribute("open"), false, "preserves operator-closed state");
		app.dispose();
	});
});

test("Opening a Work row without a reference shows a plain message instead of an empty box", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=work", {
			"/api/factories/fac_1/queue?filter=open": queueOf([queueRow(1, "", { reference: undefined, input_id: "in-no-ref" })]),
		});
		const rowDetails = app.content.querySelectorAll("details").find((d) => text(d.querySelector("summary")!).includes("in-no-ref"))!;
		rowDetails.open = true;
		rowDetails.setAttribute("open", "");
		for (const fn of rowDetails.listeners.get("toggle") ?? []) fn({});
		await flushMicrotasks();
		assert.match(text(rowDetails), /Receipt reference was not recorded for this queue entry\./);
		assert.equal(app.requested.some((u) => u.includes("/receipts")), false, "no /receipts fetch without reference");
		app.dispose();
	});
});

test("SF-4: Work rows and expanded Receipts call out bound-version drift in plain words when current differs from bound", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=work", {
			"/api/factories/fac_1/queue?filter=open": queueOf([
				queueRow(1, "ref-old", { bound_version: "v2" }),
				queueRow(2, "ref-cur", { bound_version: "v3" }),
			]),
			"/api/factories/fac_1/receipts?reference=ref-old": {
				type: "receipt", factory_id: "fac_1", reference: "ref-old", input_id: "in-1", queue_position: 1,
				accepted_at: "2026-12-21T08:00:00Z", bound_version: "v2", current_version: "v3",
				disposition: "queued", disposition_explanation: "Queued", attempt: { absence: "no records", explanation: "Not yet" },
			},
			"/api/factories/fac_1/receipts?reference=ref-cur": {
				type: "receipt", factory_id: "fac_1", reference: "ref-cur", input_id: "in-2", queue_position: 2,
				accepted_at: "2026-12-21T08:01:00Z", bound_version: "v3", current_version: "v3",
				disposition: "queued", disposition_explanation: "Queued", attempt: { absence: "no records", explanation: "Not yet" },
			},
		});
		const oldRow = app.content.querySelectorAll("details").find((d) => text(d.querySelector("summary")!).includes("ref-old"))!;
		const curRow = app.content.querySelectorAll("details").find((d) => text(d.querySelector("summary")!).includes("ref-cur"))!;
		assert.match(text(oldRow.querySelector("summary")!), /Runs on v2 \(latest is v3\)/, "Work row lead calls out drift");
		assert.doesNotMatch(text(curRow.querySelector("summary")!), /latest is/, "no drift callout when bound equals current");

		oldRow.open = true;
		oldRow.setAttribute("open", "");
		for (const fn of oldRow.listeners.get("toggle") ?? []) fn({});
		curRow.open = true;
		curRow.setAttribute("open", "");
		for (const fn of curRow.listeners.get("toggle") ?? []) fn({});
		await flushMicrotasks();

		const oldLead = oldRow.querySelectorAll("dl")[0];
		const curLead = curRow.querySelectorAll("dl")[0];
		assert.match(text(oldLead), /Runs on v2 \(latest is v3\)/, "expanded Receipt lead calls out drift");
		assert.doesNotMatch(text(curLead), /latest is/, "expanded Receipt omits drift when bound equals current");
		app.dispose();
	});
});
