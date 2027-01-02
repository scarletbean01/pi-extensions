import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { atomicJson, completionRecord, resultPath } from "./session-store.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, collectAllElements, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

/* Ticket 04 (viewer-operator-ux): Attention items on the Overview, driven through the served assets in the DOM harness. */

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-attention-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" };
const CHECKED_AT = "2026-12-21T12:14:22Z";
const LIVE = "/api/factories/fac_1/live";
const QUEUE = "/api/factories/fac_1/queue?filter=all";

const idleLive = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "None" } };
const noAttention = { count: 0, items: [], absence: "no records", explanation: "No outstanding attention items are recorded." };
const attentionItem = (kind: string, ids: Record<string, string> = {}) => ({
	kind, label: kind, explanation: "Server wording", detail_view: kind === "intervention" ? "requests" : kind === "constraint_proposal" ? "proposals" : "queue",
	detail_url: "/api/factories/fac_1/queue", ...ids,
});
const attentionOf = (...items: unknown[]) => ({ count: items.length, items, explanation: `${items.length} item(s) require operator attention in Pi.` });
const row = (position: number, reference: string, extra: Record<string, unknown> = {}) => ({
	input_id: `in-${position}`, reference, queue_position: position, bound_version: "v3", disposition: "queued", disposition_explanation: "Waiting",
	uncertain: false, accepted_at: "2026-12-21T10:00:00Z", is_head: false, receipt_url: `/?factory=fac_1&view=receipts&reference=${reference}`, ...extra,
});
const queueWith = (extra: Record<string, unknown> = {}) => ({
	factory_id: "fac_1", filter: "all", evidence: "available", total_count: 0, entries: [], explanation: "None",
	head_status: { eligible: false, blocking_kind: "empty", explanation: "Nothing is queued." }, attention: noAttention, ...extra,
});
const blockedHeadQueue = (kind = "stopped", explanation = "The factory stop fence is active.") => queueWith({
	entries: [row(1, "ref-held", { disposition: "queued", is_head: true })],
	head_status: { eligible: false, blocking_kind: kind, input_id: "in-1", reference: "ref-held", bound_version: "v3", explanation },
});

type Boot = (search: string, fixtures: Record<string, unknown>, options?: { narrow?: boolean; afterSafe?: (context: any) => void }) => Promise<Booted>;
type Booted = ReturnType<typeof bootShellApp> & { requested: string[] };
async function withViewer(t: test.TestContext, body: (boot: Boot, viewerUrl: string) => Promise<void>) {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);
			const boot: Boot = async (search, fixtures, options = {}) => {
				const requested: string[] = [];
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url, init) => {
					requested.push(url);
					if (url === "/api/factories") return jsonResp(200, [factory]);
					const fixture = fixtures[url];
					if (typeof fixture === "function") return (fixture as (init?: { signal?: AbortSignal }) => any)(init);
					return jsonResp(200, fixture ?? {});
				}, options);
				await flushMicrotasks();
				return Object.assign(app, { requested });
			};
			await body(boot, viewer.url);
		},
	);
}

const text = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();
const attentionColumn = (app: Booted) => {
	const rowEl = app.content.querySelectorAll("div").find((d) => d.classList.contains("row") && d.children.length === 2 && d.querySelector("section"))!;
	return (rowEl.children as FakeElement[])[1];
};
const cards = (app: Booted) => attentionColumn(app).querySelectorAll("li").filter((li) => li.classList.contains("collection-item"));
const commandOf = (card: FakeElement) => text(card.querySelector("code")!);

test("A blocked queue head is an Attention item with headline, reason, who must act, a link to Work and a command hint", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked", reason: "Stopped." }, [QUEUE]: blockedHeadQueue() });
		const col = attentionColumn(app);
		assert.equal(col.querySelector("h3")?.textContent, "Attention");
		const [card] = cards(app);
		assert.ok(card, "one card");
		assert.equal(cards(app).length, 1);
		assert.equal(card.querySelector("h4")?.textContent, "The next input is held: ref-held");
		assert.match(text(card), /The factory stop fence is active\./, "the reason is the head's own explanation");
		assert.match(text(card), /Who must act: You, in the managing Pi session/);
		assert.match(text(card), /Needs you/, "the tier is a word as well as a symbol");
		const link = card.querySelectorAll("a").find((a) => /Work/.test(a.textContent))!;
		assert.ok(link, "links to Work");
		assert.equal(link.getAttribute("href"), "/?factory=fac_1&view=work&reference=ref-held");
		assert.equal(commandOf(card), "/factory resume fac_1", "docs/factory-guide.md: a stopped head is cleared by /factory resume");
		assert.equal(card.querySelectorAll("button").length, 1, "the only control is the copy button");
		app.dispose();
	});
});

test("A blocked head with no single fixing command points to the managing Pi session and offers the read-only inspect command", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked" }, [QUEUE]: blockedHeadQueue("checkout_held", "Another factory holds this checkout.") });
		const [card] = cards(app);
		assert.match(text(card), /Another factory holds this checkout\./);
		assert.match(text(card), /No single command fixes this/);
		assert.equal(commandOf(card), "/factory inspect fac_1");
		app.dispose();
	});
});

test("A factory that is merely busy (head held by its own running run) or has an empty queue raises no Attention item", async (t) => {
	await withViewer(t, async (boot) => {
		const busy = queueWith({
			entries: [row(1, "ref-run", { disposition: "running" }), row(2, "ref-next", { is_head: true })],
			head_status: { eligible: false, blocking_kind: "factory_held", input_id: "in-2", reference: "ref-next", explanation: "A run holds this factory's run slot." },
		});
		const app = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "running" }, [QUEUE]: busy });
		assert.equal(cards(app).length, 0);
		assert.match(text(attentionColumn(app)), /Nothing needs you right now\./);
		const unmanagedEmpty = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queueWith({ head_status: { eligible: false, blocking_kind: "unmanaged", explanation: "Not managed." } }) });
		assert.equal(cards(unmanagedEmpty).length, 0, "an unmanaged factory with nothing queued has no head to be blocked");
		app.dispose();
		unmanagedEmpty.dispose();
	});
});

test("With nothing outstanding the list says plainly that nothing needs the operator", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queueWith() });
		const col = attentionColumn(app);
		assert.equal(col.querySelector("h3")?.textContent, "Attention");
		assert.match(text(col), /Nothing needs you right now\./);
		assert.equal(cards(app).length, 0);
		assert.equal(col.querySelectorAll("button").length, 0);
		app.dispose();
	});
});

test("A queue that could not be read never says nothing needs the operator", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: () => jsonResp(503, { error: "no" }) });
		const col = attentionColumn(app);
		assert.doesNotMatch(text(col), /Nothing needs you/);
		assert.match(text(col), /Attention could not be read just now\./);
		app.dispose();
	});
});

test("A pending Direction request is an Attention item marked waiting for you, with the verified respond command", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ attention: attentionOf(attentionItem("intervention", { request_id: "req-7", input_id: "in-1", attempt_id: "att-1" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const [card] = cards(app);
		assert.equal(card.querySelector("h4")?.textContent, "A request is waiting for your answer");
		assert.match(text(card), /Waiting for you/);
		assert.match(text(card), /Who must act: You, in the managing Pi session/);
		assert.equal(commandOf(card), "/factory respond fac_1 req-7");
		assert.equal(card.querySelectorAll("a").find((a) => /Needs you/.test(a.textContent))?.getAttribute("href"), "/?factory=fac_1&view=needs-you");
		app.dispose();
	});
});

test("A Constraint proposal awaiting review is an Attention item with the verified review command", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ attention: attentionOf(attentionItem("constraint_proposal", { proposal_id: "prop-3" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const [card] = cards(app);
		assert.equal(card.querySelector("h4")?.textContent, "A proposed rule is waiting for review");
		assert.equal(commandOf(card), "/factory review-proposal fac_1 prop-3");
		assert.equal(card.querySelectorAll("a").find((a) => /Needs you/.test(a.textContent))?.getAttribute("href"), "/?factory=fac_1&view=needs-you");
		app.dispose();
	});
});

test("A failed run is a failure item and a failed or partial result among the latest results is one too", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({
			entries: [
				row(1, "ref-bad", { disposition: "settled", run_outcome: "failed", finished_at: "2026-12-21T11:00:00Z" }),
				row(2, "ref-half", { disposition: "settled", run_outcome: "partial", finished_at: "2026-12-21T11:30:00Z", failure_cause: "verify: Checks unfinished" }),
				row(3, "ref-fine", { disposition: "settled", run_outcome: "succeeded", finished_at: "2026-12-21T11:45:00Z" }),
				row(4, "ref-cleared", { disposition: "cleared", run_outcome: "failed", finished_at: "2026-12-21T11:50:00Z" }),
			],
			attention: attentionOf(attentionItem("failed_run", { attempt_id: "att-9", input_id: "in-9", reason: "Launch could not reach the host" })),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const found = cards(app).map((c) => [c.querySelector("h4")?.textContent, commandOf(c)]);
		assert.deepEqual(found, [
			["A run failed and needs a look", "/factory inspect fac_1"],
			["A recent run partly failed: ref-half", "/factory receipt fac_1 ref-half"],
			["A recent run failed: ref-bad", "/factory receipt fac_1 ref-bad"],
		], "failures newest result first; a cleared input and a clean result raise nothing");
		assert.match(text(cards(app)[0]), /Who must act: You: look at it in the managing Pi session/);
		assert.match(text(cards(app)[0]), /Failed/);
		assert.match(text(cards(app)[0]), /Launch could not reach the host/);
		assert.match(text(cards(app)[1]), /verify: Checks unfinished/);
		app.dispose();
	});
});

test("A failed run's card names the failing node's cause instead of the run-level reason", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({
			entries: [row(1, "ref-bad", { disposition: "settled", run_outcome: "failed", attempt_id: "att-9", finished_at: "2026-12-21T11:00:00Z", failure_cause: "build: Compile error in module" })],
			attention: attentionOf(attentionItem("failed_run", { attempt_id: "att-9", input_id: "in-1", reason: "run outcome is failed" })),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const shown = text(cards(app)[0]);
		assert.match(shown, /build: Compile error in module/);
		assert.doesNotMatch(shown, /run outcome is failed|could not finish cleanly/);
		app.dispose();
	});
});

test("A finished result links to its receipt row; a failed run maps its input to a reference, else keeps the plain link", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({
			entries: [
				row(1, "ref-bad", { disposition: "settled", run_outcome: "failed", finished_at: "2026-12-21T11:00:00Z" }),
				row(2, "ref-half", { disposition: "settled", run_outcome: "partial", finished_at: "2026-12-21T11:30:00Z" }),
			],
			attention: attentionOf(attentionItem("failed_run", { attempt_id: "att-1", input_id: "in-1" }), attentionItem("failed_run", { attempt_id: "att-x", input_id: "in-unknown" })),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const hrefOf = (c: FakeElement) => c.querySelectorAll("a").find((a) => /Work/.test(a.textContent))?.getAttribute("href");
		const byHeadline = Object.fromEntries(cards(app).map((c) => [c.querySelector("h4")?.textContent, hrefOf(c)]));
		assert.equal(byHeadline["A recent run partly failed: ref-half"], "/?factory=fac_1&view=work&reference=ref-half", "a result opens its receipt row");
		const failedHrefs = cards(app).filter((c) => c.querySelector("h4")?.textContent === "A run failed and needs a look").map(hrefOf).sort();
		assert.deepEqual(failedHrefs, ["/?factory=fac_1&view=work&filter=open", "/?factory=fac_1&view=work&reference=ref-bad"], "a known input maps to its reference; an unknown one keeps the plain link");
		app.dispose();
	});
});

test("A failed result already reported as a failed run is listed once", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({
			entries: [row(1, "ref-bad", { disposition: "settled", run_outcome: "failed", finished_at: "2026-12-21T11:00:00Z" })],
			attention: attentionOf(attentionItem("failed_run", { attempt_id: "att-1", input_id: "in-1" })),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		assert.equal(cards(app).length, 1);
		app.dispose();
	});
});

test("Evidence that cannot be confirmed is one notice item and its Details opens by itself", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ evidence: "uncertain", attention: attentionOf(attentionItem("uncertain"), attentionItem("uncertain"), attentionItem("report_notice", { attempt_id: "att-2" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const found = cards(app);
		assert.equal(found.length, 1, "several unconfirmed records read as one notice");
		assert.equal(found[0].querySelector("h4")?.textContent, "Can't confirm some of the evidence");
		assert.match(text(found[0]), /Who must act: You: check the evidence/);
		assert.equal(commandOf(found[0]), "/factory inspect fac_1");
		const details = found[0].querySelectorAll("details").find((d) => d.querySelector("summary")?.textContent === "Details")!;
		assert.ok(details, "the item has a Details disclosure");
		assert.ok(details.open || details.hasAttribute("open"), "uncertain evidence opens Details by itself");
		app.dispose();
	});
});

test("Details on an item that is not about evidence stays closed and holds the identifiers", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ attention: attentionOf(attentionItem("intervention", { request_id: "req-7", input_id: "in-1", attempt_id: "att-1" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const details = cards(app)[0].querySelector("details")!;
		assert.ok(!(details.open || details.hasAttribute("open")));
		assert.match(text(details), /req-7/);
		assert.match(text(details), /Attention item/, "the glossary term is in the hint");
		app.dispose();
	});
});

test("An Uncertain live snapshot or an unavailable queue shows the same single notice", async (t) => {
	await withViewer(t, async (boot) => {
		const uncertainLive = { ...idleLive, state: "uncertain", reason: "Evidence lost.", run: { absence: "evidence unavailable", explanation: "Lost" }, graph: { evidence: "unavailable", absence: "evidence unavailable", explanation: "Lost" } };
		const a = await boot("?factory=fac_1", { [LIVE]: uncertainLive, [QUEUE]: queueWith() });
		assert.deepEqual(cards(a).map((c) => c.querySelector("h4")?.textContent), ["Can't confirm some of the evidence"]);
		const b = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: { factory_id: "fac_1", evidence: "unavailable", entries: [], absence: "evidence unavailable", explanation: "Queue evidence is unavailable." } });
		assert.deepEqual(cards(b).map((c) => c.querySelector("h4")?.textContent), ["Can't confirm some of the evidence"]);
		a.dispose();
		b.dispose();
	});
});

test("Items are ordered needs-a-person, then failures, then notices, whatever order the server lists them", async (t) => {
	await withViewer(t, async (boot) => {
		const items = [
			attentionItem("uncertain"),
			attentionItem("failed_run", { attempt_id: "att-1", input_id: "in-8" }),
			attentionItem("constraint_proposal", { proposal_id: "prop-1" }),
			attentionItem("intervention", { request_id: "req-1" }),
		];
		let served = items;
		const queue = () => jsonResp(200, queueWith({
			evidence: "uncertain",
			entries: [row(1, "ref-held", { is_head: true }), row(2, "ref-bad", { disposition: "settled", run_outcome: "failed", finished_at: "2026-12-21T11:00:00Z" })],
			head_status: { eligible: false, blocking_kind: "stopped", input_id: "in-1", reference: "ref-held", explanation: "Stopped." },
			attention: attentionOf(...served),
		}));
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const order = () => cards(app).map((c) => c.querySelector("h4")?.textContent);
		const expected = [
			"The next input is held: ref-held",
			"A request is waiting for your answer",
			"A proposed rule is waiting for review",
			"A run failed and needs a look",
			"A recent run failed: ref-bad",
			"Can't confirm some of the evidence",
		];
		assert.deepEqual(order(), expected);
		const tiers = cards(app).map((c) => c.querySelector("span")?.textContent);
		assert.deepEqual(tiers, ["⚑ Needs you", "⚑ Waiting for you", "⚑ Needs you", "✕ Failed", "✕ Failed", "◦ Notice"]);
		served = [...items].reverse();
		app.fireTimers();
		await flushMicrotasks();
		assert.deepEqual(order(), expected, "stable across polls even when the server lists the items in another order");
		app.dispose();
	});
});

test("A Deleted factory shows no live Attention items, says so and reads no queue", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_del", { "/api/factories/fac_del/live": { factory_id: "fac_del", current_version: "v1", deleted: true, deletion: { deleted_at: "2026-12-01T00:00:00Z" }, state: "deleted", reason: "Gone", run: null, graph: { evidence: "not applicable", absence: "not applicable", explanation: "Deleted" } } });
		const col = attentionColumn(app);
		assert.match(text(col), /This factory was permanently retired, so it has no live Attention items\./);
		assert.equal(cards(app).length, 0);
		assert.doesNotMatch(text(col), /Nothing needs you/);
		assert.ok(!app.requested.some((u) => u.includes("/queue")));
		app.dispose();
	});
});

test("Copy control: a native keyboard-operable button copies the exact command and announces Copied politely", async (t) => {
	await withViewer(t, async (boot) => {
		const copied: string[] = [];
		const app = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked" }, [QUEUE]: blockedHeadQueue() }, {
			afterSafe: (context) => { context.navigator = { clipboard: { writeText: async (s: string) => { copied.push(s); } } }; },
		});
		const [card] = cards(app);
		const button = card.querySelector("button")!;
		assert.equal(button.tagName, "BUTTON", "a native button, so Enter and Space work without script");
		assert.equal(button.getAttribute("type"), "button");
		assert.equal(button.getAttribute("aria-label"), "Copy command: /factory resume fac_1");
		assert.equal(button.textContent, "Copy command");
		for (const fn of button.listeners.get("click") ?? []) fn({});
		await flushMicrotasks();
		assert.deepEqual(copied, ["/factory resume fac_1"]);
		const status = card.querySelectorAll("span").find((s) => s.getAttribute("aria-live") === "polite")!;
		assert.ok(status, "a polite live region sits beside the button");
		assert.equal(text(status), "Copied");
		app.fireTimers();
		assert.equal(text(status), "", "the confirmation clears itself");
		assert.equal(text(card.querySelector("code")!), "/factory resume fac_1", "the command stays as selectable text");
		app.dispose();
	});
});

test("Copy control degrades to selectable text when the clipboard is unavailable or refuses", async (t) => {
	await withViewer(t, async (boot) => {
		const none = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked" }, [QUEUE]: blockedHeadQueue() });
		const button = cards(none)[0].querySelector("button")!;
		for (const fn of button.listeners.get("click") ?? []) fn({});
		await flushMicrotasks();
		const status = cards(none)[0].querySelectorAll("span").find((s) => s.getAttribute("aria-live") === "polite")!;
		assert.match(text(status), /Could not copy\. Select the command text and copy it yourself\./);
		assert.equal(commandOf(cards(none)[0]), "/factory resume fac_1");
		const refused = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked" }, [QUEUE]: blockedHeadQueue() }, {
			afterSafe: (context) => { context.navigator = { clipboard: { writeText: async () => { throw new Error("denied"); } } }; },
		});
		for (const fn of cards(refused)[0].querySelector("button")!.listeners.get("click") ?? []) fn({});
		await flushMicrotasks();
		assert.match(text(cards(refused)[0]), /Could not copy/);
		none.dispose();
		refused.dispose();
	});
});

test("A command is only built from safe identifiers: an unsafe id falls back to the list command", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ attention: attentionOf(attentionItem("intervention", { request_id: "req 7; rm -rf /" }), attentionItem("constraint_proposal", { proposal_id: "$(x)" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		assert.deepEqual(cards(app).map(commandOf), ["/factory requests fac_1", "/factory proposals fac_1"]);
		app.dispose();
	});
});

test("No Attention item offers anything but the copy button and links to read-only views", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({
			evidence: "uncertain",
			entries: [row(1, "ref-held", { is_head: true })],
			head_status: { eligible: false, blocking_kind: "stopped", input_id: "in-1", reference: "ref-held", explanation: "Stopped." },
			attention: attentionOf(attentionItem("intervention", { request_id: "req-1" }), attentionItem("constraint_proposal", { proposal_id: "p-1" }), attentionItem("failed_run", { input_id: "in-2" }), attentionItem("uncertain")),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const col = attentionColumn(app);
		assert.equal(col.querySelectorAll("button").length, cards(app).length, "one copy button per item and nothing else");
		assert.equal(col.querySelectorAll("button").filter((b) => !/^Copy command$/.test(b.textContent)).length, 0);
		assert.equal(col.querySelectorAll("form, input, select, textarea").length, 0);
		for (const a of col.querySelectorAll("a")) assert.match(a.getAttribute("href") ?? "", /^\/\?factory=fac_1&view=(work&filter=open|work&reference=[a-z0-9-]+|needs-you)$/);
		assert.ok(!app.requested.some((u) => /method=|POST/.test(u)));
		app.dispose();
	});
});

test("A poll patches the list in place: the copy button keeps focus, an open Details stays open, and nothing is rebuilt when nothing changed", async (t) => {
	await withViewer(t, async (boot) => {
		let live: any = { ...idleLive, state: "blocked" };
		let queue: any = queueWith({
			entries: [row(1, "ref-held", { is_head: true })],
			head_status: { eligible: false, blocking_kind: "stopped", input_id: "in-1", reference: "ref-held", explanation: "Stopped." },
			attention: attentionOf(attentionItem("intervention", { request_id: "req-1" })),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, live), [QUEUE]: async () => jsonResp(200, queue) });
		const before = cards(app);
		const listBefore = attentionColumn(app).querySelector("ul");
		assert.equal(before.length, 2);
		const button = before[0].querySelector("button")!;
		button.focus();
		const requestCard = before[1];
		const details = requestCard.querySelector("details")!;
		(details as any).open = true;
		details.setAttribute("open", "");
		app.fireTimers();
		await flushMicrotasks();
		const after = cards(app);
		assert.equal(after[0], before[0], "the card node is reused");
		assert.equal(after[1], requestCard);
		assert.equal(app.fakeDocument.activeElement, button, "focus stays on the copy button");
		assert.ok(after[1].querySelector("details")!.open, "an open Details survives");
		assert.equal(attentionColumn(app).querySelector("ul"), listBefore, "the list element is kept");

		// A new item arrives: existing cards keep their nodes, order is preserved.
		queue = { ...queue, attention: attentionOf(attentionItem("intervention", { request_id: "req-1" }), attentionItem("constraint_proposal", { proposal_id: "p-2" })) };
		app.fireTimers();
		await flushMicrotasks();
		const grown = cards(app);
		assert.equal(grown.length, 3);
		assert.equal(grown[0], before[0]);
		assert.equal(grown[1], requestCard);
		assert.equal(app.fakeDocument.activeElement, button);

		// An item goes away: the rest keep their nodes.
		queue = { ...queue, attention: attentionOf(attentionItem("constraint_proposal", { proposal_id: "p-2" })) };
		app.fireTimers();
		await flushMicrotasks();
		const shrunk = cards(app);
		assert.equal(shrunk.length, 2);
		assert.equal(shrunk[0], before[0]);
		assert.ok(!collectAllElements(app.content).includes(requestCard));
		app.dispose();
	});
});

test("Nit 3: When live state is uncertain and /queue fails, Attention shows both the uncertain notice and unreadable message", async (t) => {
	await withViewer(t, async (boot) => {
		const uncertain = { ...idleLive, state: "uncertain", reason: "Release record damaged." };
		const app = await boot("?factory=fac_1", {
			[LIVE]: uncertain,
			[QUEUE]: () => jsonResp(503, { error: "queue unavailable" }),
		});
		const colText = text(attentionColumn(app));
		assert.match(colText, /uncertain|unconfirmed/i, "uncertain notice is still rendered");
		assert.match(colText, /Attention could not be read just now\./, "unreadable queue notice is not masked by uncertain item");
		app.dispose();
	});
});

test("A failed result ages out of the list once five newer results have finished", async (t) => {
	await withViewer(t, async (boot) => {
		const finished = (n: number, outcome: string) => row(n, `ref-${n}`, { disposition: "settled", run_outcome: outcome, finished_at: `2026-12-21T1${n}:00:00Z` });
		const queue = queueWith({ entries: [finished(0, "failed"), finished(1, "succeeded"), finished(2, "succeeded"), finished(3, "succeeded"), finished(4, "succeeded"), finished(5, "succeeded")] });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		assert.equal(cards(app).length, 0, "the oldest failure is the sixth result, so it is no longer listed");
		assert.match(text(attentionColumn(app)), /Nothing needs you right now\./);
		app.dispose();
	});
});

test("A request whose answer is saved says so and offers wake; an uncertain one is a notice that claims nothing must be answered", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ attention: attentionOf(
			attentionItem("intervention", { request_id: "req-a", request_state: "awaiting_answer" }),
			attentionItem("intervention", { request_id: "req-b", request_state: "awaiting_consumption" }),
			attentionItem("intervention", { request_id: "req-c", request_state: "uncertain" }),
		) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		assert.deepEqual(cards(app).map((c) => [c.querySelector("h4")?.textContent, commandOf(c), c.querySelector("span")?.textContent]), [
			["A request is waiting for your answer", "/factory respond fac_1 req-a", "⚑ Waiting for you"],
			["Your answer is saved and waiting to be picked up", "/factory wake fac_1 req-b", "◦ Notice"],
			["A request cannot be confirmed", "/factory requests fac_1", "◦ Notice"],
		]);
		assert.doesNotMatch(text(cards(app)[2]), /factory respond|answer it/i);
		app.dispose();
	});
});

test("A stopped head says to resume only if launches should continue, and an unmanaged head points at an interactive session", async (t) => {
	await withViewer(t, async (boot) => {
		const stopped = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked" }, [QUEUE]: blockedHeadQueue() });
		assert.match(text(cards(stopped)[0]), /Resume it only if you want launches to continue\./);
		const unmanaged = await boot("?factory=fac_1", { [LIVE]: { ...idleLive, state: "blocked" }, [QUEUE]: blockedHeadQueue("unmanaged", "Not managed.") });
		assert.match(text(cards(unmanaged)[0]), /Who must act: You, in an interactive Pi session/);
		assert.match(text(cards(unmanaged)[0]), /\/factory resume or \/factory takeover/);
		assert.equal(commandOf(cards(unmanaged)[0]), "/factory resume fac_1");
		stopped.dispose();
		unmanaged.dispose();
	});
});

test("Failed runs Inspect reports for old, cleared or discarded inputs are not listed; one for a recent or unknown input is", async (t) => {
	await withViewer(t, async (boot) => {
		const done = (n: number, disposition: string, outcome = "failed") => row(n, `ref-${n}`, { disposition, run_outcome: outcome, finished_at: `2026-12-21T1${n}:00:00Z` });
		const entries = [done(0, "settled"), done(1, "cleared"), done(2, "discarded"), done(3, "settled", "succeeded"), done(4, "settled", "succeeded"), done(5, "settled", "succeeded"), done(6, "settled", "succeeded"), done(7, "settled", "succeeded")].map((e, i) => ({ ...e, input_id: `in-${i}` }));
		const reported = ["in-0", "in-1", "in-2"].map((input_id) => attentionItem("failed_run", { input_id, attempt_id: `att-${input_id}` }));
		const queue = queueWith({ entries, attention: attentionOf(...reported, attentionItem("failed_run", { input_id: "in-unknown", attempt_id: "att-x" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		assert.deepEqual(cards(app).map((c) => c.querySelector("h4")?.textContent), ["A run failed and needs a look"], "only the item with no matching input is kept (conservative)");
		app.dispose();
	});
});

test("The count chip says 50+ when more items exist than are shown", async (t) => {
	await withViewer(t, async (boot) => {
		const many = Array.from({ length: 60 }, (_, i) => attentionItem("constraint_proposal", { proposal_id: `p-${i}` }));
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queueWith({ attention: attentionOf(...many) }) });
		assert.equal(cards(app).length, 50);
		assert.match(text(attentionColumn(app)), /50\+ open/);
		app.dispose();
	});
});

test("Through the real queue endpoint: one failed run is listed, and five newer successes age it out so Nothing-needs-you shows", async (t) => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = { project_cwd: f.cwd, topology: "graph", task: "PRIVATE_TASK", agents: [{ node_id: "build", persona: "builder", sub_task: "PRIVATE_SUBTASK" }] };
	const fac = ops({ action: "publish", name: "attention-fac", draft, sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" } });
	const auth = createManagerAuthority({ pi_session_id: "sess-attention" });
	t.after(() => revokeManagerAuthority(auth));
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const runOne = async (n: number, status: "success" | "failure") => {
		ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: `ref-${n}`, brief: "PRIVATE_BRIEF" });
		await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
		const w = f.configs[n]!;
		atomicJson(resultPath(w.session_dir, w.instance_id), completionRecord(w, { agent_name: "builder", status, summary: "Done", detail: "" }, "none", new Date().toISOString()));
		await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	};
	/* Reads the real queue endpoint and renders the Overview from it in the DOM harness. */
	const overview = async () => {
		let result: { queue: any; cards: unknown[]; text: string } | undefined;
		await verifyReadOnlyViewer(
			{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home } },
			async (viewer) => {
				const queue = await (await fetch(`${viewer.url}/api/factories/${fac.factory_id}/queue?filter=all`)).json() as any;
				const [safeCode, appCode] = await Promise.all([fetch(`${viewer.url}/safe.js`).then((r) => r.text()), fetch(`${viewer.url}/app.js`).then((r) => r.text())]);
				const id = fac.factory_id;
				const app = bootShellApp(viewer.url, safeCode, appCode, `?factory=${id}`, async (url) => {
					if (url === "/api/factories") return jsonResp(200, [{ factory_id: id, name: "attention-fac", current_version: "v1", management: "managed" }]);
					if (url === `/api/factories/${id}/live`) return jsonResp(200, { ...idleLive, factory_id: id });
					if (url === `/api/factories/${id}/queue?filter=all`) return jsonResp(200, queue);
					return jsonResp(200, {});
				});
				await flushMicrotasks();
				const col = attentionColumn(app as any);
				result = { queue, cards: col.querySelectorAll("li").filter((li) => li.classList.contains("collection-item")).map((c) => c.querySelector("h4")?.textContent), text: text(col) };
				app.dispose();
			},
		);
		return result!;
	};
	await runOne(0, "failure");
	const one = await overview();
	assert.ok(one.queue.attention.items.some((item: any) => item.kind === "failed_run"), "the real server reports the settled failure as a failed_run item");
	assert.ok(one.cards.includes("A run failed and needs a look"), `a single recent failure is listed: ${JSON.stringify(one.cards)}`);
	for (let n = 1; n <= 5; n++) await runOne(n, "success");
	const aged = await overview();
	assert.ok(aged.queue.attention.items.some((item: any) => item.kind === "failed_run"), "the server still reports the old failure (Inspect keeps it)");
	assert.deepEqual(aged.cards, [], "five newer results push the failure out of the Overview list");
	assert.match(aged.text, /Nothing needs you right now\./);
});

test("More than 50 old failed runs never hide a fresh item, and the count chip counts relevant items only", async (t) => {
	await withViewer(t, async (boot) => {
		const old = Array.from({ length: 60 }, (_, i) => row(i + 1, `ref-old-${i}`, { disposition: "settled", run_outcome: "failed", finished_at: `2026-12-01T10:${String(i).padStart(2, "0")}:00Z` }));
		const fresh = row(70, "ref-fresh", { disposition: "settled", run_outcome: "needs_attention", finished_at: "2026-12-21T11:00:00Z" });
		const blockedRun = row(71, "ref-blocked", { disposition: "settled", run_outcome: "blocked", finished_at: "2026-12-21T11:10:00Z" });
		const oldItems = old.map((e) => attentionItem("failed_run", { input_id: e.input_id, attempt_id: `att-${e.input_id}` }));
		const queue = queueWith({
			entries: [...old, fresh, blockedRun],
			attention: attentionOf(
				...oldItems,
				attentionItem("failed_run", { input_id: fresh.input_id, attempt_id: "att-fresh" }),
				attentionItem("failed_run", { input_id: blockedRun.input_id, attempt_id: "att-blocked" }),
				attentionItem("uncertain"),
				attentionItem("intervention", { request_id: "req-late", request_state: "awaiting_answer" }),
			),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const headlines = cards(app).map((c) => c.querySelector("h4")?.textContent);
		assert.deepEqual(headlines, [
			"A request is waiting for your answer",
			...Array(5).fill("A run failed and needs a look"),
			"Can't confirm some of the evidence",
		], "the late items show; of the 60 old failures only the 3 inside the five-result window remain");
		assert.equal(cards(app).filter((c) => /att-fresh|att-blocked/.test(text(c))).length, 2, "the fresh needs_attention and blocked results are among them");
		const col = text(attentionColumn(app));
		assert.match(col, /7 open/);
		assert.doesNotMatch(col, /50\+ open/);
		assert.doesNotMatch(col, /Nothing needs you/);
		app.dispose();
	});
});

test("Count chip element is absent when there are 0 Attention items and appears when items arrive", async (t) => {
	await withViewer(t, async (boot) => {
		let queue: any = queueWith({});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: async () => jsonResp(200, queue) });
		const headingRowChips = () => {
			const h = attentionColumn(app).querySelector("h3")!;
			const parent = h.parentNode as FakeElement;
			const countSlot = parent.children[parent.children.indexOf(h) + 1] as FakeElement;
			return countSlot.querySelectorAll(".chip");
		};
		assert.equal(headingRowChips().length, 0, "no .chip element exists in the count slot at 0 items");
		queue = queueWith({ attention: attentionOf(attentionItem("intervention", { request_id: "req-1" })) });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(headingRowChips().length, 1, "one .chip element appears when count > 0");
		assert.equal(text(headingRowChips()[0]), "1 open");
		queue = queueWith({});
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(headingRowChips().length, 0, "the .chip element is removed again when count drops to 0");
		app.dispose();
	});
});

test("Disconnecting the focused card resets activeElement to body (matching real browsers)", async (t) => {
	await withViewer(t, async (boot) => {
		let queue: any = queueWith({
			attention: attentionOf(attentionItem("intervention", { request_id: "req-1" }), attentionItem("constraint_proposal", { proposal_id: "p-2" })),
		});
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: async () => jsonResp(200, queue) });
		const firstBtn = cards(app)[0].querySelector("button")!;
		firstBtn.focus();
		assert.equal(app.fakeDocument.activeElement, firstBtn);
		queue = queueWith({ attention: attentionOf(attentionItem("constraint_proposal", { proposal_id: "p-2" })) });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(app.fakeDocument.activeElement, app.body, "removing the focused card blurs activeElement to body");
		app.dispose();
	});
});

test("copyAttentionCommand invokes clipboard.writeText synchronously and cancels the prior clear timer on double-click", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueWith({ attention: attentionOf(attentionItem("intervention", { request_id: "req-1" })) });
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		const copied: string[] = [];
		app.context.navigator = { clipboard: { writeText: (cmd: string) => { copied.push(cmd); return Promise.resolve(); } } };
		const btn = cards(app)[0].querySelector("button")!;
		const status = btn.parentNode!.querySelectorAll("span").find((s) => s.getAttribute("aria-live") === "polite")!;
		for (const fn of btn.listeners.get("click") ?? []) fn({});
		assert.equal(copied.length, 1, "clipboard.writeText runs synchronously inside the click handler");
		await flushMicrotasks();
		assert.equal(text(status), "Copied");
		const timersAfterFirst = app.activeTimers();
		// Second click cancels the previous 3s clear timer instead of stacking a second one.
		for (const fn of btn.listeners.get("click") ?? []) fn({});
		assert.equal(copied.length, 2);
		await flushMicrotasks();
		assert.equal(text(status), "Copied");
		assert.equal(app.activeTimers(), timersAfterFirst, "double-click cancels the prior confirmation clear timer");
		app.dispose();
	});
});

test("A corrupt q.attention absence object triggers an unconfirmed notice even when q.evidence is available", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = {
			...queueWith({}),
			evidence: "available",
			attention: { absence: "evidence unavailable", explanation: "Attention store corrupt." },
		};
		const app = await boot("?factory=fac_1", { [LIVE]: idleLive, [QUEUE]: queue });
		assert.deepEqual(cards(app).map((c) => c.querySelector("h4")?.textContent), ["Can't confirm some of the evidence"]);
		assert.doesNotMatch(text(attentionColumn(app)), /Nothing needs you right now\./);
		app.dispose();
	});
});
