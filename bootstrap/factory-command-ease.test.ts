import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
import { pinFileHost } from "./test-support/host-pin.ts";
pinFileHost(test);
import {
	buildQueueView,
	formatQueueSection,
	formatQueueTable,
	formatRemovableInputChoice,
	resolveInputTarget,
	sanitizeBriefPreview,
	type InputMatchCandidate,
	type QueueView,
} from "../factory/queue.ts";
import { formatStatusDetail, monitorDetail } from "../factory/status-view.ts";
import {
	applyChooserKey,
	createChooserState,
	filteredIndices,
	renderChooser,
	tokenizeKeyInput,
} from "../factory/chooser.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, _context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, _context);
} });
const { default: registerBootstrap } = await import("../bootstrap.ts");

function setupHandlerHarness(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "factory-ease-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const agentDir = join(root, "agent");
	const stateDir = join(root, "state");
	for (const dir of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), home, bin, agentDir, stateDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(cwd, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read\n---\nImplement carefully.\n");
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	for (const name of ["pi", "herdr"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [cwd]: true }));

	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	};
	process.env.HOME = home;
	process.env.PATH = bin;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	delete process.env.PI_FACTORY_STATE_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "dispatcher";

	const commands = new Map<string, any>();
	const hooks = new Map<string, Function>();
	registerBootstrap({
		sendMessage: () => {},
		registerTool: () => {},
		registerCommand: (name: string, command: any) => commands.set(name, command),
		on: (name: string, handler: Function) => hooks.set(name, handler),
		getThinkingLevel: () => "medium",
		exec: async () => ({ stdout: "", stderr: "", code: 0 }),
	} as any);

	t.after(async () => {
		const shutdown = hooks.get("session_shutdown");
		if (shutdown) await shutdown();
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(root, { recursive: true, force: true });
	});

	const makeCtx = (opts: {
		sessionId?: string;
		hasUI?: boolean;
		confirm?: (title: string, message: string) => Promise<boolean>;
		select?: (title: string, items: string[]) => Promise<string | undefined>;
		editor?: () => Promise<string | undefined>;
		input?: (title: string, placeholder?: string) => Promise<string | undefined>;
	} = {}) => {
		const notifications: Array<[string, string | undefined]> = [];
		const confirmations: Array<[string, string]> = [];
		const sessionId = opts.sessionId ?? "ease-session";
		const ctx = {
			cwd,
			hasUI: opts.hasUI ?? true,
			model: { provider: "test-provider", id: "test-model" },
			thinkingLevel: "medium",
			isProjectTrusted: () => true,
			executeTool: async () => ({ isError: false, content: [{ type: "text", text: JSON.stringify({ status: "sent" }) }] }),
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => join(stateDir, `${sessionId}.jsonl`),
			},
			ui: {
				notify: (msg: string, level?: string) => notifications.push([msg, level]),
				confirm: async (title: string, msg: string) => {
					confirmations.push([title, msg]);
					return opts.confirm ? opts.confirm(title, msg) : false;
				},
				select: async (title: string, items: string[]) => opts.select ? opts.select(title, items) : undefined,
				input: async (title: string, placeholder?: string) => opts.input ? opts.input(title, placeholder) : undefined,
				custom: async () => (opts.editor ? opts.editor() : undefined),
				editor: async () => (opts.editor ? opts.editor() : undefined),
				setTheme: () => ({ success: true }),
				setStatus: () => {},
				setWidget: () => {},
			},
		} as any;
		return { ctx, notifications, confirmations };
	};

	return { cwd, stateDir, commands, makeCtx };
}

test("sanitizeBriefPreview strips Markdown marks and control chars while keeping snake_case", () => {
	const raw = "# **15: run accepts a file**\n\nUse `foo_bar` and **bold** or *italic* with _snake_case_ and __dbl__.\n```\ncode_block()\n```\n\u001b[31mred\u001b[0m";
	const cleaned = sanitizeBriefPreview(raw, 200);
	assert.equal(cleaned, "15: run accepts a file Use foo_bar and bold or italic with snake_case and dbl. code_block() red");
	assert.equal(sanitizeBriefPreview("keep_my_var and _wrap_", 60), "keep_my_var and wrap");
	assert.equal(sanitizeBriefPreview("> quoted line\n## sub heading", 60), "quoted line sub heading");
	assert.equal(sanitizeBriefPreview("\u001b]0;EvilTitle\u0007Clean\u001b]8;;https://x\u001b\\Text", 60), "CleanText");
	// Wide queue display keeps text past 60 chars without changing JSON brief_preview.
	const longBrief = "Start of a very long brief description that definitely goes well past sixty characters for wide terminals";
	const qv = buildQueueView({
		factory: { factory_id: "f-w", name: "wide", current_version: "v1", management: "managed" },
		inspected_version: "v1",
		versions: [],
		runtime_assumptions: { not_frozen: [], note: "" },
		attention: [],
		queue: [{
			factory_id: "f-w", input_id: "in-w", reference: "ref-w", bound_version: "v1",
			disposition: "queued", queue_position: 1, brief: longBrief, brief_bytes: longBrief.length,
			accepted_at: "2027-01-01T17:00:00.000Z",
		}],
		capacity: { queue_used: 1, queue_limit: 32, factory_slot: "free", checkout_slot: "free", canonical_checkout: "/tmp" },
		attempts: [],
		head_status: { eligible: true, input_id: "in-w", reference: "ref-w" },
		uncertainty: [],
	} as any);
	assert.equal(Array.from(qv.inputs[0]!.brief_preview).length, 60);
	assert.match(formatQueueSection(qv, { width: 180 }).tableLines.join("\n"), /well past sixty characters/);
});

test("resolveInputTarget applies exact-wins, <8 digits queue number, prefix, ambiguity, no-match, and exact mode", () => {
	const inputs: InputMatchCandidate[] = [
		{ input_id: "inp-aaa11111", reference: "2", queue_position: 1, disposition: "queued" },
		{ input_id: "inp-bbb22222", reference: "sub-1111aaaa", queue_position: 2, disposition: "queued" },
		{ input_id: "inp-ccc33333", reference: "sub-1111bbbb", queue_position: 3, disposition: "queued" },
		{ input_id: "12345678-dead", reference: "sub-longdigits", queue_position: 4, disposition: "queued" },
	];

	// Exact input ID wins.
	const byId = resolveInputTarget(inputs, "inp-bbb22222");
	assert.equal(byId.ok, true);
	if (byId.ok) {
		assert.equal(byId.match.input_id, "inp-bbb22222");
		assert.equal(byId.matchKind, "exact_id");
	}

	// Exact reference beats queue number that reads the same ("2" matches ref "2" at #1, NOT queue #2).
	const exactRefBeatsNum = resolveInputTarget(inputs, "2");
	assert.equal(exactRefBeatsNum.ok, true);
	if (exactRefBeatsNum.ok) {
		assert.equal(exactRefBeatsNum.match.input_id, "inp-aaa11111");
		assert.equal(exactRefBeatsNum.matchKind, "exact_reference");
	}

	// Fewer than 8 digits matches permanent queue number.
	const byNum = resolveInputTarget(inputs, "3");
	assert.equal(byNum.ok, true);
	if (byNum.ok) {
		assert.equal(byNum.match.input_id, "inp-ccc33333");
		assert.equal(byNum.matchKind, "queue_number");
	}

	// 8+ digits is treated as a prefix of ID or reference, NOT a queue number.
	const byEightDigits = resolveInputTarget(inputs, "12345678");
	assert.equal(byEightDigits.ok, true);
	if (byEightDigits.ok) {
		assert.equal(byEightDigits.match.input_id, "12345678-dead");
		assert.equal(byEightDigits.matchKind, "id_prefix");
	}

	// Unique prefix of reference or input ID.
	const byRefPrefix = resolveInputTarget(inputs, "sub-1111a");
	assert.equal(byRefPrefix.ok, true);
	if (byRefPrefix.ok) {
		assert.equal(byRefPrefix.match.input_id, "inp-bbb22222");
		assert.equal(byRefPrefix.matchKind, "reference_prefix");
	}
	const byIdPrefix = resolveInputTarget(inputs, "inp-ccc");
	assert.equal(byIdPrefix.ok, true);
	if (byIdPrefix.ok) {
		assert.equal(byIdPrefix.match.input_id, "inp-ccc33333");
		assert.equal(byIdPrefix.matchKind, "id_prefix");
	}

	// Ambiguous prefix lists all candidates.
	const ambig = resolveInputTarget(inputs, "sub-1111");
	assert.equal(ambig.ok, false);
	if (!ambig.ok) {
		assert.match(ambig.error, /ambiguous|multiple|several/i);
		assert.match(ambig.error, /#2 sub-1111aaaa \(inp-bbb22222\)/);
		assert.match(ambig.error, /#3 sub-1111bbbb \(inp-ccc33333\)/);
	}

	// No match states accepted forms.
	const missing = resolveInputTarget(inputs, "does-not-exist");
	assert.equal(missing.ok, false);
	if (!missing.ok) {
		assert.match(missing.error, /queue number/i);
		assert.match(missing.error, /reference/i);
		assert.match(missing.error, /input ID/i);
		assert.match(missing.error, /prefix/i);
	}

	// Exact mode (--yes) accepts full ID and full reference, refuses queue number and prefix.
	assert.equal(resolveInputTarget(inputs, "inp-bbb22222", { exact: true }).ok, true);
	assert.equal(resolveInputTarget(inputs, "sub-1111aaaa", { exact: true }).ok, true);
	const exactNum = resolveInputTarget(inputs, "3", { exact: true });
	assert.equal(exactNum.ok, false);
	if (!exactNum.ok) assert.match(exactNum.error, /--yes/);
	const exactPrefix = resolveInputTarget(inputs, "sub-1111a", { exact: true });
	assert.equal(exactPrefix.ok, false);
	if (!exactPrefix.ok) assert.match(exactPrefix.error, /--yes/);
});

test("formatRemovableInputChoice includes queue number, reference, cleaned brief, and state", () => {
	const label = formatRemovableInputChoice({
		kind: "queued_input",
		input_id: "inp-1",
		reference: "sub-abc",
		queue_position: 7,
		brief_preview: sanitizeBriefPreview("# **Fix** `bug`\u001b[31m"),
		state_label: "queued",
		discardable: true,
	});
	assert.equal(label, "#7 sub-abc — Fix bug [queued]");
});

test("/factory discard and receipt accept short selectors, including receipts after discard", async t => {
	const h = setupHandlerHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "ease-disc",
			draft: {
				topology: "graph",
				task: "Discard ease test",
				project_cwd: h.cwd,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	assert.notEqual(pub.notifications.at(-1)?.[1], "error", pub.notifications.at(-1)?.[0]);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };
	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx().ctx);

	const submit = async (ref: string, brief: string) => {
		const sub = h.makeCtx({ editor: async () => brief });
		await factoryCmd.handler(`submit ${fac.factory_id} ${ref}`, sub.ctx);
		assert.notEqual(sub.notifications.at(-1)?.[1], "error", sub.notifications.at(-1)?.[0]);
		return JSON.parse(sub.notifications.at(-1)![0]) as { input_id: string; queue_position: number };
	};
	const i1 = await submit("ref-alpha-1", "# **First** task brief");
	const i2 = await submit("ref-alpha-2", "Second `clean_var` brief");
	const i3 = await submit("ref-beta-3", "Third brief");
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ confirm: async () => true }).ctx);

	// Ambiguous prefix refuses and changes nothing.
	const ambig = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`discard ${fac.factory_id} ref-alpha`, ambig.ctx);
	assert.equal(ambig.notifications.at(-1)?.[1], "error");
	assert.match(ambig.notifications.at(-1)![0], /ref-alpha-1/);
	assert.match(ambig.notifications.at(-1)![0], /ref-alpha-2/);

	// No match refuses and lists accepted forms.
	const none = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`discard ${fac.factory_id} nope-999`, none.ctx);
	assert.equal(none.notifications.at(-1)?.[1], "error");
	assert.match(none.notifications.at(-1)![0], /queue number/i);

	// Queue number discards #2 and confirmation shows permanent queue number + cleaned brief.
	const byNum = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`discard ${fac.factory_id} 2`, byNum.ctx);
	assert.equal(byNum.confirmations.length, 1);
	assert.match(byNum.confirmations[0]![1], /queue number 2/i);
	assert.match(byNum.confirmations[0]![1], /Second clean_var brief/);
	assert.equal(JSON.parse(byNum.notifications.at(-1)![0]).input_id, i2.input_id);
	assert.equal(JSON.parse(byNum.notifications.at(-1)![0]).disposition, "discarded");

	// Permanent queue number stays 3 for the third input even after #2 is discarded!
	const byNum3 = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`discard ${fac.factory_id} 3`, byNum3.ctx);
	assert.match(byNum3.confirmations[0]![1], /queue number 3/i);
	assert.match(byNum3.confirmations[0]![1], /Third brief/);
	assert.equal(JSON.parse(byNum3.notifications.at(-1)![0]).input_id, i3.input_id);

	// Reference prefix discards #1 and confirmation shows cleaned Markdown brief.
	const byPrefix = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`discard ${fac.factory_id} ref-alpha-1`, byPrefix.ctx);
	assert.match(byPrefix.confirmations[0]![1], /queue number 1/i);
	assert.match(byPrefix.confirmations[0]![1], /First task brief/);
	assert.equal(JSON.parse(byPrefix.notifications.at(-1)![0]).input_id, i1.input_id);

	// Receipt uses those same selectors after work leaves the open queue.
	for (const token of ["2", "ref-alpha-2", i2.input_id, i2.input_id.slice(0, 12)]) {
		const result = h.makeCtx();
		await factoryCmd.handler(`receipt ${fac.factory_id} ${token}`, result.ctx);
		assert.equal(result.notifications.at(-1)?.[1], "info", result.notifications.at(-1)?.[0]);
		const receipt = JSON.parse(result.notifications.at(-1)![0]);
		assert.equal(receipt.input_id, i2.input_id);
		assert.equal(receipt.disposition, "discarded");
		assert.equal(receipt.brief, "Second `clean_var` brief");
		assert.equal(result.confirmations.length, 0);
	}
	const ambiguousReceipt = h.makeCtx();
	await factoryCmd.handler(`receipt ${fac.factory_id} ref-alpha`, ambiguousReceipt.ctx);
	assert.equal(ambiguousReceipt.notifications.at(-1)?.[1], "error");
	assert.match(ambiguousReceipt.notifications.at(-1)![0], /#1 ref-alpha-1[\s\S]*#2 ref-alpha-2/);
});

test("/factory retry accepts short input forms, explains why when nothing is retryable, and enforces attempt ID in exact mode", async t => {
	const h = setupHandlerHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "ease-retry",
			draft: {
				topology: "graph",
				task: "Retry ease test",
				project_cwd: h.cwd,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };
	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx().ctx);
	const sub1 = h.makeCtx({ editor: async () => "First retry brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} retry-one`, sub1.ctx);
	const sub2 = h.makeCtx({ editor: async () => "Second retry brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} retry-two`, sub2.ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ confirm: async () => true }).ctx);

	// Ambiguous prefix refuses and lists candidates.
	const ambig = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`retry ${fac.factory_id} retry-`, ambig.ctx);
	assert.equal(ambig.notifications.at(-1)?.[1], "error");
	assert.match(ambig.notifications.at(-1)![0], /retry-one/);
	assert.match(ambig.notifications.at(-1)![0], /retry-two/);

	// No match lists accepted forms.
	const missing = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`retry ${fac.factory_id} nope-999`, missing.ctx);
	assert.equal(missing.notifications.at(-1)?.[1], "error");
	assert.match(missing.notifications.at(-1)![0], /queue number/i);

	// Valid queue number with no launch attempts explains why.
	const noAttempt = h.makeCtx({ confirm: async () => true });
	await factoryCmd.handler(`retry ${fac.factory_id} 2`, noAttempt.ctx);
	assert.equal(noAttempt.notifications.at(-1)?.[1], "error");
	assert.match(noAttempt.notifications.at(-1)![0], /no launch attempt|nothing to retry|has not been launched/i);
});

test("chooser state machine supports arrows, typing filter, scrolling, control-char stripping, Enter, Esc, Ctrl-C, EOF", () => {
	const labels = Array.from({ length: 12 }, (_, i) => `#${i + 1} ref-${i + 1} — item ${i === 9 ? "needle\u001b[31m" : `work ${i + 1}`}`);
	let state = createChooserState("Pick one\u001b[2J", labels, { width: 60, rows: 10 });
	// rows=10 -> maxVisible=4
	assert.equal(state.maxVisible, 4);
	assert.equal(state.title, "Pick one");
	assert.equal(filteredIndices(state).length, 12);

	// Down arrows scroll the window cleanly.
	for (let i = 0; i < 6; i++) {
		const ev = applyChooserKey(state, "\x1b[B");
		assert.equal(ev.type, "none");
		state = ev.state;
	}
	assert.equal(state.cursor, 6);
	assert.ok(state.scrollOffset > 0);
	const rendered = renderChooser(state);
	assert.match(rendered.join("\n"), /more above/);
	assert.match(rendered.join("\n"), /more below/);
	assert.match(rendered.join("\n"), /> #7 ref-7/);
	assert.ok(rendered.every(line => line.length <= 60), "every line must fit width");

	// Up arrow moves back, Home jumps to 0, End jumps to 11.
	state = applyChooserKey(state, "\x1b[A").state;
	assert.equal(state.cursor, 5);
	state = applyChooserKey(state, "\x1b[H").state;
	assert.equal(state.cursor, 0);
	state = applyChooserKey(state, "\x1b[F").state;
	assert.equal(state.cursor, 11);

	// Typing filters case-insensitively on full plain label; control chars stripped.
	for (const ch of "NEEDLE") state = applyChooserKey(state, ch).state;
	assert.deepEqual(filteredIndices(state), [9]);
	const picked = applyChooserKey(state, "\r");
	assert.equal(picked.type, "select");
	if (picked.type === "select") assert.equal(picked.index, 9);
	assert.doesNotMatch(renderChooser(state).join("\n"), /\u001b/);

	// Esc, Ctrl-C, and EOF cancel.
	for (const key of ["\x1b", "\x03", "\x04"]) {
		assert.equal(applyChooserKey(state, key).type, "cancel");
	}

	// Tokenization buffers incomplete trailing escape sequences across chunks.
	const part1 = tokenizeKeyInput("ab\x1b");
	assert.deepEqual(part1.tokens, ["a", "b"]);
	assert.equal(part1.rest, "\x1b");
	const part2 = tokenizeKeyInput(part1.rest + "[B\r");
	assert.deepEqual(part2.tokens, ["\x1b[B", "\r"]);
	assert.equal(part2.rest, "");

	// Trailing [state] tag stays intact when truncating a long input choice at 80 columns.
	const longChoice = "#1 stuck-ref — very long brief description text that exceeds eighty columns [running — cannot settle; needs operator clearance]";
	const tagState = createChooserState("Pick", [longChoice], { width: 80, rows: 10 });
	const tagRendered = renderChooser(tagState).find(line => line.startsWith("> "))!;
	assert.ok(tagRendered.length <= 80, `expected <=80 chars, got ${tagRendered.length}: ${tagRendered}`);
	assert.match(tagRendered, /\[running — cannot settle; needs operator clearance\]$/);
});

test("runChooser works in a real PTY on stderr and restores terminal state on Enter, Esc, and Ctrl-C", async () => {
	const { spawnSync } = await import("node:child_process");
	const script = `
import { runChooser } from "./factory/chooser.ts";
const idx = await runChooser("Pick item", ["alpha", "beta needle", "gamma"]);
process.stdout.write(JSON.stringify({ picked: idx, isRaw: process.stdin.isRaw === true }));
`;
	const py = `
import json, os, pty, select, subprocess, sys, termios, time
def run_case(send_bytes):
    master, slave = pty.openpty()
    orig = termios.tcgetattr(slave)
    proc = subprocess.Popen(
        [${JSON.stringify(process.execPath)}, "--experimental-strip-types", "-e", sys.argv[1]],
        stdin=slave, stdout=subprocess.PIPE, stderr=slave, close_fds=True,
    )
    os.close(slave)
    buf = b""
    deadline = time.time() + 10
    while b"Filter:" not in buf and time.time() < deadline:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            buf += os.read(master, 4096)
    assert b"Filter:" in buf, f"chooser never rendered: {buf!r}"
    os.write(master, send_bytes)
    while time.time() < deadline:
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 4096)
                if not chunk: break
                buf += chunk
            except OSError:
                break
        if proc.poll() is not None:
            break
    out, _ = proc.communicate(timeout=5)
    os.close(master)
    return {"rc": proc.returncode, "stdout": out.decode(), "stderr_has_show_cursor": b"\\x1b[?25h" in buf}
print(json.dumps({
    "down_enter": run_case(b"\\x1b[B\\r"),
    "filter_enter": run_case(b"needle\\r"),
    "esc": run_case(b"\\x1b"),
    "ctrl_c": run_case(b"\\x03"),
}))
`;
	const res = spawnSync("python3", ["-c", py, script], { encoding: "utf8", cwd: REPO_ROOT, timeout: 30_000 });
	assert.equal(res.status, 0, res.stderr);
	const results = JSON.parse(res.stdout) as Record<string, { rc: number; stdout: string; stderr_has_show_cursor: boolean }>;
	for (const [name, r] of Object.entries(results)) {
		assert.equal(r.rc, 0, name);
		assert.equal(r.stderr_has_show_cursor, true, `${name} must restore cursor`);
		assert.equal(JSON.parse(r.stdout).isRaw, false, `${name} must restore raw mode`);
	}
	assert.equal(JSON.parse(results.down_enter!.stdout).picked, 1);
	assert.equal(JSON.parse(results.filter_enter!.stdout).picked, 1);
	assert.equal(JSON.parse(results.esc!.stdout).picked, undefined);
	assert.equal(JSON.parse(results.ctrl_c!.stdout).picked, undefined);
});

test("Ticket 07: readable queue table drops TIME then RUN on narrow width, omits closed inputs, formats Slots and Last run", () => {
	const baseQueue: QueueView = {
		factory: {
			factory_id: "fac-1",
			name: "pi-dev",
			current_version: "v1",
			management: "managed",
			deleted: false,
			deletion: null,
			stopped: false,
			control_error: null,
			current_error: null,
		},
		filter: "all",
		total_inputs: 6,
		shown_inputs: 6,
		uncertainty: [],
		inputs: [
			{
				queue_position: 1, input_id: "in-1", reference: "sub-done", disposition: "settled",
				bound_version: "v1", is_head: false, attempt_count: 1, earlier_attempts: 0,
				attempt_state: "settled", run_outcome: "succeeded", task_id: "run-11112222", short_task_id: "run-11112222",
				accepted_at: "2027-01-01T17:00:00.000Z", brief_preview: "Done brief", uncertainty: null,
			},
			{
				queue_position: 2, input_id: "in-2", reference: "sub-66e3b05f", disposition: "running",
				bound_version: "v1", is_head: false, attempt_count: 1, earlier_attempts: 0,
				attempt_state: "released", run_outcome: "running", task_id: "run-abcdef01-2345-6789-abcd-a9935372", short_task_id: "run-abcdef01…",
				accepted_at: "2027-01-01T17:09:00.000Z", brief_preview: "Run accepts a file brief text", uncertainty: null,
			},
			{
				queue_position: 3, input_id: "in-3", reference: "sub-wait-1", disposition: "queued",
				bound_version: "v1", is_head: true, attempt_count: 0, earlier_attempts: 0,
				attempt_state: null, run_outcome: null, task_id: null, short_task_id: null,
				accepted_at: "2027-01-01T17:19:00.000Z", brief_preview: "Wait one brief", uncertainty: null,
			},
			{
				queue_position: 4, input_id: "in-4", reference: "sub-wait-2", disposition: "queued",
				bound_version: "v1", is_head: false, attempt_count: 0, earlier_attempts: 0,
				attempt_state: null, run_outcome: null, task_id: null, short_task_id: null,
				accepted_at: "2027-01-01T17:20:00.000Z", brief_preview: "Wait two brief", uncertainty: null,
			},
			{
				queue_position: 5, input_id: "in-5", reference: "sub-wait-3", disposition: "queued",
				bound_version: "v1", is_head: false, attempt_count: 0, earlier_attempts: 0,
				attempt_state: null, run_outcome: null, task_id: null, short_task_id: null,
				accepted_at: "2027-01-01T17:21:00.000Z", brief_preview: "Wait three brief", uncertainty: null,
			},
			{
				queue_position: 6, input_id: "in-6", reference: "sub-wait-4", disposition: "queued",
				bound_version: "v1", is_head: false, attempt_count: 0, earlier_attempts: 0,
				attempt_state: null, run_outcome: null, task_id: null, short_task_id: null,
				accepted_at: "2027-01-01T17:22:00.000Z", brief_preview: "Wait four brief", uncertainty: null,
			},
		],
		head_status: { eligible: false, input_id: "in-3", reference: "sub-wait-1", blocking_kind: "factory_held", reason: "held", without_control_fence: null },
		capacity: {
			queue_used: 4,
			queue_limit: 32,
			factory_slot: "held",
			checkout_slot: "held",
			blocking_hold: {
				scope: "both",
				factory_id: "fac-1",
				input_id: "in-2",
				attempt_id: "att-fce2484d-1234-5678-9abc-def012345678",
				task_id: "run-abcdef01-2345-6789-abcd-a9935372",
				state: "released",
			},
		},
	};

	const wide = formatQueueSection(baseQueue, { width: 120, maxWaiting: 3 });
	assert.match(wide.heading, /^Queue \(1 active · 4\/32 queued · 1 closed omitted\)$/);
	assert.match(wide.tableLines[0]!, /#\s+REFERENCE\s+STATE\s+RUN\s+TIME\s+BRIEF/);
	assert.match(wide.tableLines.join("\n"), /…a9935372/);
	assert.doesNotMatch(wide.tableLines.join("\n"), /sub-done/);
	assert.equal(wide.moreLine, "  +1 more waiting");
	assert.equal(wide.slotsLine, "Slots: factory + checkout held by …a9935372 (att-fce2484d)");

	// Narrower width drops TIME first, then RUN.
	const medium = formatQueueSection(baseQueue, { width: 56, maxWaiting: 3 });
	assert.doesNotMatch(medium.tableLines[0]!, /\bTIME\b/);
	assert.match(medium.tableLines[0]!, /\bRUN\b/);
	const narrow = formatQueueSection(baseQueue, { width: 46, maxWaiting: 3 });
	assert.doesNotMatch(narrow.tableLines[0]!, /\bTIME\b/);
	assert.doesNotMatch(narrow.tableLines[0]!, /\bRUN\b/);
	assert.ok(narrow.tableLines.every(line => line.length <= 46));

	// Stopped / open / other-factory Slots lines.
	assert.equal(formatQueueSection({ ...baseQueue, factory: { ...baseQueue.factory, stopped: true }, capacity: { ...baseQueue.capacity, blocking_hold: null, factory_slot: "free", checkout_slot: "free" } }).slotsLine, "Slots: stopped");
	assert.equal(formatQueueSection({ ...baseQueue, capacity: { ...baseQueue.capacity, blocking_hold: null, factory_slot: "free", checkout_slot: "free" }, head_status: { ...baseQueue.head_status, blocking_kind: null } }).slotsLine, "Slots: open");
	assert.match(formatQueueSection({ ...baseQueue, capacity: { ...baseQueue.capacity, blocking_hold: { ...baseQueue.capacity.blocking_hold!, factory_id: "fac-other" } } }).slotsLine, /checkout held by another factory/);

	// Empty queue is one line.
	const empty = formatQueueSection({ ...baseQueue, total_inputs: 0, shown_inputs: 0, inputs: [], capacity: { ...baseQueue.capacity, queue_used: 0, blocking_hold: null, factory_slot: "free", checkout_slot: "free" } });
	assert.match(empty.heading, /Queue \(0 active · 0\/32 queued\) — empty/);
	assert.equal(empty.tableLines.length, 0);

	// /factory queue --all still lists closed inputs and keeps factory header.
	const allTable = formatQueueTable({ ...baseQueue, filter: "all" });
	assert.match(allTable, /^Factory pi-dev \(fac-1\)/m);
	assert.match(allTable, /sub-done/);

	// status detail: drops repeated factory header, Head:, Capacity:; says "none finished yet" during first run.
	const detail: any = {
		factory: { factory_id: "fac-1", name: "pi-dev", current_version: "v1", management: "managed", stopped: false, deleted: false },
		state: "running",
		reason: "running",
		needs_you: false,
		needs_you_items: [],
		uncertain: false,
		damaged: false,
		evidence: "available",
		uncertainty: [],
		last_run: null,
		graph: { evidence: "not_applicable", explanation: "n/a", edges: [] },
		nodes: [],
		node_errors: [],
		pending_requests: [],
		attention: { readable: true, deleted: false, total: 0, items: [] },
		queue: baseQueue,
	};
	const rendered = formatStatusDetail(detail, { width: 100 });
	assert.match(rendered, /Last run: none finished yet/);
	assert.doesNotMatch(rendered, /^Factory pi-dev \(fac-1\)/m);
	assert.doesNotMatch(rendered, /^Head:/m);
	assert.doesNotMatch(rendered, /^Capacity:/m);
	assert.match(rendered, /Queue \(1 active · 4\/32 queued · 1 closed omitted\)/);
	assert.match(rendered, /Slots: factory \+ checkout held by …a9935372/);

	// monitor keeps queue heading and Slots: line even when height is short.
	const shortMonitor = monitorDetail(detail, { width: 80 }, 7).join("\n");
	assert.match(shortMonitor, /Queue \(/);
	assert.match(shortMonitor, /Slots:/);
});

async function startFakeDaemonServer(t: test.TestContext, handler: (req: any) => any) {
	const net = await import("node:net");
	const dir = mkdtempSync(join(tmpdir(), "pi-ease-sock-"));
	const socketPath = join(dir, "daemon.sock");
	const seen: any[] = [];
	const server = net.createServer(socket => {
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			const req = JSON.parse(line);
			seen.push(req);
			const res = handler(req);
			socket.end(`${JSON.stringify(res)}\n`);
		});
	});
	await new Promise<void>(resolve => server.listen(socketPath, resolve));
	t.after(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	});
	return { socketPath, seen, dir };
}

async function runCliPty(args: string[], env: NodeJS.ProcessEnv, steps: Array<{ expect: string; send: string }>): Promise<{ status: number | null; output: string }> {
	const bin = join(REPO_ROOT, "pi-factory");
	const py = `
import json, os, pty, select, subprocess, sys, time
cmd = json.loads(sys.argv[1])
steps = json.loads(sys.argv[2])
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = bytearray()
pos = 0
deadline = time.time() + 15
for step in steps:
    target = step["expect"].encode()
    while out.find(target, pos) == -1:
        if time.time() > deadline:
            proc.kill()
            sys.stdout.buffer.write(out)
            sys.stderr.write(f"\\nTIMED OUT waiting for {step['expect']!r}\\n")
            sys.exit(98)
        r, _, _ = select.select([master], [], [], 0.1)
        if r:
            try:
                chunk = os.read(master, 4096)
                if not chunk: break
                out.extend(chunk)
            except OSError:
                break
        elif proc.poll() is not None:
            break
    idx = out.find(target, pos)
    if idx == -1:
        break
    pos = idx + len(target)
    os.write(master, step["send"].encode("latin1"))
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk: break
            out.extend(chunk)
        except OSError:
            break
    if proc.poll() is not None:
        while select.select([master], [], [], 0.05)[0]:
            try:
                chunk = os.read(master, 4096)
                if not chunk: break
                out.extend(chunk)
            except OSError:
                break
        break
os.close(master)
sys.stdout.buffer.write(out)
proc.wait(timeout=5)
sys.exit(proc.returncode if proc.returncode is not None else 99)
`;
	return await new Promise((resolve, reject) => {
		const child = spawn("python3", ["-c", py, JSON.stringify([bin, ...args]), JSON.stringify(steps)], {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
		child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
		child.on("error", reject);
		child.on("close", status => resolve({ status, output: `${stdout}${stderr}`.replaceAll("\r", "") }));
	});
}

async function runCliNoTty(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
	const bin = join(REPO_ROOT, "pi-factory");
	return await new Promise((resolve, reject) => {
		const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
		child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
		child.on("error", reject);
		child.on("close", status => resolve({ status, stdout, stderr }));
	});
}

test("pi-factory CLI Tickets 03-06: choosers, single-factory skip, resume always-prompt, respond, and guided clear", async t => {
	const { spawnSync } = await import("node:child_process");
	const bin = join(REPO_ROOT, "pi-factory");
	const briefPath = join(mkdtempSync(join(tmpdir(), "pi-ease-brief-")), "new-brief.txt");
	writeFileSync(briefPath, "Replacement brief content\n", "utf8");
	t.after(() => rmSync(join(briefPath, ".."), { recursive: true, force: true }));

	const daemon = await startFakeDaemonServer(t, req => {
		const id = req.id;
		const ok = (data: any, messages: any[] = []) => ({ version: 1, id, ok: true, data, messages });
		const fail = (error: string) => ({ version: 1, id, ok: false, error, messages: [] });
		const confirm = (title: string, message: string, digest: string) => ({
			version: 1, id, ok: false, error: "confirmation required", messages: [],
			confirmation_required: { title, message, digest },
		});

		if (req.action === "discard" && req.args.length === 0) {
			return ok({
				factories: [{
					factory_id: "f-1", factory_name: "alpha",
					entries: [{ kind: "queued_input", input_id: "in-1", reference: "ref-1", queue_position: 1, brief_preview: "Brief one", state_label: "queued", discardable: true }],
				}],
				empty_message: "Nothing",
			});
		}
		if (req.action === "discard" && req.args[0] === "old-daemon") {
			return fail("Discard input not found");
		}
		if (req.action === "retry" && req.args.length === 0) {
			return ok({
				factories: [{
					factory_id: "f-1", factory_name: "alpha",
					entries: [{ input_id: "in-2", reference: "ref-boom", queue_position: 2, brief_preview: "Failed launch brief", attempt_id: "att-11112222-3333-4444-5555-666677778888", task_id: "run-1", state_label: "failed launch, not released" }],
				}],
				empty_message: "Nothing retryable",
			});
		}
		if (req.action === "retry" && req.args.length === 3) {
			if (!req.confirmed) return confirm("Retry?", `input ${req.args[1]} attempt ${req.args[2]}`, "d-retry");
			return ok({ retried: true });
		}
		if (req.action === "respond" && req.answers?.list_choices) {
			if (req.args[0] === "exhausted") {
				return ok({
					requests: [{
						factory_id: "f-ex", factory_name: "exfac", request_id: "req-ex", node_id: "reviewer",
						question: "Loop exhausted", reason: "limit hit",
						choices: [{ choice_id: "retry", label: "Retry with new brief" }, { choice_id: "stop", label: "Stop" }],
						exhaustion: true, can_decline: false,
					}],
					empty_message: "No pending",
				});
			}
			return ok({
				requests: [{
					factory_id: "f-1", factory_name: "alpha", request_id: "req-1", node_id: "reviewer",
					question: "Approve change?", reason: "policy",
					choices: [{ choice_id: "approve", label: "Approve" }, { choice_id: "reject", label: "Reject" }],
					recommendation: { choice_id: "approve" },
					exhaustion: false, can_decline: true,
				}],
				empty_message: "No pending",
			});
		}
		if (req.action === "respond" && !req.answers?.list_choices) {
			if (!req.confirmed) return confirm("Respond?", `choice=${req.answers?.choice_id} guidance=${req.answers?.guidance ?? ""} brief=${req.answers?.brief ?? ""}`, "d-resp");
			return ok({ responded: true });
		}
		if (req.action === "stop" && req.args.length === 0) {
			return ok({ factories: [{ factory_id: "f-1", factory_name: "alpha", detail: "active" }], empty_message: "None" });
		}
		if (req.action === "stop" && req.args.length === 1) {
			if (!req.confirmed) return confirm("Stop?", `Stop ${req.args[0]}`, "d-stop");
			return ok({ stopped: true });
		}
		if (req.action === "resume" && req.args.length === 0) {
			return ok({ factories: [{ factory_id: "f-1", factory_name: "alpha", detail: "stopped" }], empty_message: "None" });
		}
		if (req.action === "resume" && req.args.length === 1) {
			return ok({ resumed: true });
		}
		if (req.action === "clear" && req.args.length === 0) {
			return ok({
				factories: [{ factory_id: "f-el", factory_name: "eligible-fac", detail: "eligible hold" }],
				ineligible: [{ factory_id: "f-in", factory_name: "busy-fac", reason: "worker still running" }],
				empty_message: "No eligible holds",
			});
		}
		if (req.action === "clear" && req.args[0] === "busy-fac") {
			return fail("Clearance refused for busy-fac (f-in): worker still running");
		}
		if (req.action === "clear" && req.answers?.check_only) {
			return ok({ eligible: true, factory_id: "f-el", factory_name: "eligible-fac" });
		}
		if (req.action === "clear" && req.args[0] === "f-el") {
			if (!req.confirmed) return confirm("Clear?", `Clear ${req.args[0]}`, "d-clear");
			return ok({ cleared: true });
		}
		if (req.action === "version-skew") {
			return ok({ wrong: true });
		}
		return fail(`unexpected ${req.action} ${JSON.stringify(req.args)}`);
	});

	const env: NodeJS.ProcessEnv = { ...process.env, PI_FACTORY_DAEMON_SOCKET: daemon.socketPath, PATH: process.env.PATH ?? "/usr/bin:/bin" };

	// Ticket 03: single-factory discard skips factory chooser and names it; Esc cancels.
	const disc = await runCliPty(["discard"], env, [{ expect: "Filter:", send: "\x1b" }]);
	assert.equal(disc.status, 1, disc.output);
	assert.match(disc.output, /Selected factory: alpha \(f-1\)/);
	assert.match(disc.output, /#1 ref-1 — Brief one \[queued\]/);
	assert.match(disc.output, /Cancelled; nothing changed/);

	// Ticket 01: old daemon "Discard input not found" produces restart message.
	const skew = await runCliNoTty(["discard", "old-daemon", "1"], env);
	assert.equal(skew.status, 1);
	assert.match(skew.stderr, /restart it so it runs the same version/i);

	// Ticket 04: retry bare skips single factory, shows retryable launch, and confirms.
	const retryRes = await runCliPty(["retry"], env, [{ expect: "Filter:", send: "\r" }, { expect: "Proceed? [y/N]", send: "y\n" }]);
	assert.equal(retryRes.status, 0, retryRes.output);
	assert.match(retryRes.output, /Selected factory: alpha \(f-1\)/);
	assert.match(retryRes.output, /#2 ref-boom/);

	// Ticket 04: respond bare selects request, choice, prompts for guidance, confirms.
	const respRes = await runCliPty(["respond"], env, [
		{ expect: "Filter:", send: "\r" },
		{ expect: "Guidance (optional, Enter for none):", send: "Ship it\n" },
		{ expect: "Proceed? [y/N]", send: "y\n" },
	]);
	assert.equal(respRes.status, 0, respRes.output);
	assert.match(respRes.output, /choice=approve guidance=Ship it/);

	// Ticket 04: respond on exhaustion retry prompts for replacement brief file path.
	const exRes = await runCliPty(["respond", "exhausted"], env, [
		{ expect: "Filter:", send: "\r" },
		{ expect: "Replacement brief file path", send: `${briefPath}\n` },
		{ expect: "Proceed? [y/N]", send: "y\n" },
	]);
	assert.equal(exRes.status, 0, exRes.output);
	assert.match(exRes.output, /Replacement brief content/);

	// Ticket 04: no-TTY retry and respond fail with usage text.
	assert.equal((await runCliNoTty(["retry"], env)).status, 2);
	assert.equal((await runCliNoTty(["respond"], env)).status, 2);

	// Ticket 05: single-factory stop skips chooser and names factory; bare resume ALWAYS shows chooser!
	const stopRes = await runCliPty(["stop"], env, [{ expect: "Proceed? [y/N]", send: "y\n" }]);
	assert.equal(stopRes.status, 0, stopRes.output);
	assert.match(stopRes.output, /Selected factory: alpha \(f-1\)/);
	const resumeCancel = await runCliPty(["resume"], env, [{ expect: "Filter:", send: "\x1b" }]);
	assert.equal(resumeCancel.status, 1, resumeCancel.output);
	assert.match(resumeCancel.output, /Select a stopped factory to resume/);
	assert.match(resumeCancel.output, /Cancelled; nothing changed/);

	// Ticket 06: ineligible hold refused BEFORE any prompt even when flags are passed.
	const inelig = await runCliPty(["clear", "busy-fac", "--reason", "r", "--evidence", "e", "--acknowledge-unknown-effects"], env, []);
	assert.equal(inelig.status, 1, inelig.output);
	assert.match(inelig.output, /worker still running/);
	assert.doesNotMatch(inelig.output, /Reason for clearing|Proceed\?/);

	// Ticket 06: wrong factory name at acknowledgement cancels with nothing changed.
	const badAck = await runCliPty(["clear"], env, [
		{ expect: "Reason for clearing this hold:", send: "Verified dead\n" },
		{ expect: "Evidence that the original work cannot resume:", send: "ps empty\n" },
		{ expect: 'Type the factory name "eligible-fac"', send: "wrong-name\n" },
	]);
	assert.equal(badAck.status, 1, badAck.output);
	assert.match(badAck.output, /Ineligible: busy-fac.*worker still running/);
	assert.match(badAck.output, /Factory name did not match; clearance cancelled and nothing changed/);

	// Ticket 06: passing --reason only asks for missing evidence and factory-name acknowledgement, then confirms!
	const guidedOk = await runCliPty(["clear", "--reason", "Already given"], env, [
		{ expect: "Evidence that the original work cannot resume:", send: "checked pid\n" },
		{ expect: 'Type the factory name "eligible-fac"', send: "eligible-fac\n" },
		{ expect: "Proceed? [y/N]", send: "y\n" },
	]);
	assert.equal(guidedOk.status, 0, guidedOk.output);
	assert.doesNotMatch(guidedOk.output, /Reason for clearing this hold:/);

	// Ticket 06: non-TTY requires all flags; --yes alone never clears.
	const noTtyClear = await runCliNoTty(["clear", "f-el", "--yes"], env);
	assert.equal(noTtyClear.status, 2, noTtyClear.stderr);
	assert.match(noTtyClear.stderr, /--reason/);
	const noTtyNoAck = await runCliNoTty(["clear", "f-el", "--reason", "r", "--evidence", "e", "--yes"], env);
	assert.equal(noTtyNoAck.status, 2, noTtyNoAck.stderr);
	assert.match(noTtyNoAck.stderr, /--acknowledge-unknown-effects/);
});
