/**
 * Helper to put the executable fake `hc` program on PATH for process-seam tests.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_HC_BIN_MJS = join(dirname(fileURLToPath(import.meta.url)), "fake-hc-bin.mjs");

export interface FakeHcTerminalRecord {
	address: string;
	name: string | null;
	cwd: string;
	argv: string[];
	labels: Record<string, string>;
	state: "live" | "finished";
	parent: string | null;
	notify: boolean;
	pid: number | null;
	wrapper_pid: number | null;
	exit_code: number | null;
	created_ms: number;
	finished_ms: number | null;
}

export interface FakeHcCallRecord {
	ts: string;
	args: string[];
}

export interface FakeHcSentRecord {
	ts: string;
	address: string;
	text: string;
	forced: boolean;
	ifStatus?: string;
	turn: number;
}

export interface FakeHcOnPath {
	binDir: string;
	stateDir: string;
	executablePath: string;
	readTerminals(): FakeHcTerminalRecord[];
	readCalls(): FakeHcCallRecord[];
	readSent(): FakeHcSentRecord[];
	cleanup(): void;
}

function readJsonLines<T>(path: string): T[] {
	if (!existsSync(path)) return [];
	const raw = readFileSync(path, "utf8").trim();
	if (!raw) return [];
	return raw.split("\n").filter(Boolean).map(line => JSON.parse(line) as T);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function setupFakeHcOnPath(root: string, options: { nodePath?: string } = {}): FakeHcOnPath {
	const binDir = join(root, "fake-hc-bin");
	const stateDir = join(root, "fake-hc-state");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(join(stateDir, "terminals"), { recursive: true });
	const nodePath = options.nodePath ?? process.execPath;
	const executablePath = join(binDir, "hc");
	writeFileSync(
		executablePath,
		`#!/bin/sh\nFAKE_HC_STATE_DIR=${shellQuote(stateDir)} exec ${shellQuote(nodePath)} ${shellQuote(FAKE_HC_BIN_MJS)} "$@"\n`,
		"utf8",
	);
	chmodSync(executablePath, 0o755);

	const readTerminals = (): FakeHcTerminalRecord[] => {
		const dir = join(stateDir, "terminals");
		if (!existsSync(dir)) return [];
		const out: FakeHcTerminalRecord[] = [];
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".json")) continue;
			try {
				out.push(JSON.parse(readFileSync(join(dir, file), "utf8")) as FakeHcTerminalRecord);
			} catch { /* ignore concurrent rename */ }
		}
		return out.sort((a, b) => a.address.localeCompare(b.address));
	};

	const cleanup = () => {
		for (const term of readTerminals()) {
			if (term.state !== "live") continue;
			for (const pid of [term.pid, term.wrapper_pid]) {
				if (typeof pid !== "number" || pid <= 0) continue;
				try {
					process.kill(-pid, "SIGTERM");
				} catch {
					try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
				}
			}
		}
	};

	return {
		binDir,
		stateDir,
		executablePath,
		readTerminals,
		readCalls: () => readJsonLines<FakeHcCallRecord>(join(stateDir, "calls.jsonl")),
		readSent: () => readJsonLines<FakeHcSentRecord>(join(stateDir, "sent.jsonl")),
		cleanup,
	};
}
