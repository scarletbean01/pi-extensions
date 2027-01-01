import { readFileSync } from "node:fs";
import { atomicJson, errorMessage } from "../bootstrap/session-store.ts";
import { canonicalStatePath } from "./daemon.ts";
import type { Inspection } from "./operations.ts";
import { deriveRunOutcome } from "./queue.ts";
import { stripTerminalControl } from "./status.ts";
import type { AttentionItem } from "./storage.ts";

export interface DaemonFactoryRunLogEntry {
	ended_attempt_ids: string[];
	needs_you_attempt_ids: string[];
}

export interface DaemonRunLogRecord {
	version: 1;
	factories: Record<string, DaemonFactoryRunLogEntry>;
}

export interface PlannedRunLogLine {
	kind: "ended" | "needs_you";
	attemptId: string;
	outcomeLabel: string;
	level: "info" | "warning";
	message: string;
}

export interface DaemonRunLogStore {
	readonly path: string;
	ensureFactorySeeded(factoryId: string, endedAttemptIds: readonly string[]): DaemonFactoryRunLogEntry;
	hasEnded(factoryId: string, attemptId: string): boolean;
	hasNeedsYou(factoryId: string, attemptId: string): boolean;
	recordEnded(factoryId: string, attemptId: string): void;
	recordNeedsYou(factoryId: string, attemptId: string): void;
}

export function resolveDaemonRunLogPath(statePath: string): string {
	return `${canonicalStatePath(statePath)}.daemon-run-log.json`;
}

function emptyRecord(): DaemonRunLogRecord {
	return { version: 1, factories: {} };
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function parseDaemonRunLog(raw: unknown): DaemonRunLogRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("daemon run log record must be an object");
	}
	const obj = raw as { version?: unknown; factories?: unknown };
	if (obj.version !== 1 || !obj.factories || typeof obj.factories !== "object" || Array.isArray(obj.factories)) {
		throw new Error("daemon run log record has unsupported version or shape");
	}
	const factories: Record<string, DaemonFactoryRunLogEntry> = {};
	for (const [factoryId, value] of Object.entries(obj.factories as Record<string, unknown>)) {
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`daemon run log entry for factory ${factoryId} is invalid`);
		}
		const entry = value as { ended_attempt_ids?: unknown; needs_you_attempt_ids?: unknown };
		if (!isStringArray(entry.ended_attempt_ids) || !isStringArray(entry.needs_you_attempt_ids)) {
			throw new Error(`daemon run log entry arrays for factory ${factoryId} are invalid`);
		}
		factories[factoryId] = {
			ended_attempt_ids: [...new Set(entry.ended_attempt_ids)],
			needs_you_attempt_ids: [...new Set(entry.needs_you_attempt_ids)],
		};
	}
	return { version: 1, factories };
}

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
		? (error as { code: string }).code
		: undefined;
}

export function createDaemonRunLogStore(
	statePath: string,
	onWarning?: (message: string) => void,
	/** `persist: false` keeps the record in memory, for a manager that must not rewrite the daemon's record. */
	{ persist: durable = true }: { persist?: boolean } = {},
): DaemonRunLogStore {
	const logPath = resolveDaemonRunLogPath(statePath);
	let record = emptyRecord();
	let persistWarned = false;
	try {
		const raw = durable ? JSON.parse(readFileSync(logPath, "utf8")) as unknown : emptyRecord();
		record = parseDaemonRunLog(raw);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			onWarning?.(`Cannot read daemon run log ${logPath}; starting with an empty record: ${errorMessage(error)}`);
			record = emptyRecord();
		}
	}

	const endedSets = new Map<string, Set<string>>();
	const needsYouSets = new Map<string, Set<string>>();
	const ensureSets = (factoryId: string): { entry: DaemonFactoryRunLogEntry; ended: Set<string>; needsYou: Set<string> } => {
		let entry = Object.hasOwn(record.factories, factoryId) ? record.factories[factoryId] : undefined;
		if (!entry) {
			entry = { ended_attempt_ids: [], needs_you_attempt_ids: [] };
			record.factories[factoryId] = entry;
		}
		let ended = endedSets.get(factoryId);
		if (!ended) {
			ended = new Set(entry.ended_attempt_ids);
			endedSets.set(factoryId, ended);
		}
		let needsYou = needsYouSets.get(factoryId);
		if (!needsYou) {
			needsYou = new Set(entry.needs_you_attempt_ids);
			needsYouSets.set(factoryId, needsYou);
		}
		return { entry, ended, needsYou };
	};

	const persist = () => {
		if (!durable) return;
		try {
			atomicJson(logPath, record, true);
			persistWarned = false;
		} catch (error) {
			if (!persistWarned) {
				persistWarned = true;
				onWarning?.(`Cannot persist daemon run log ${logPath}: ${errorMessage(error)}`);
			}
		}
	};

	return {
		path: logPath,
		ensureFactorySeeded(factoryId, endedAttemptIds) {
			if (Object.hasOwn(record.factories, factoryId)) {
				return ensureSets(factoryId).entry;
			}
			const unique = [...new Set(endedAttemptIds)];
			const entry: DaemonFactoryRunLogEntry = { ended_attempt_ids: unique, needs_you_attempt_ids: [] };
			record.factories[factoryId] = entry;
			endedSets.set(factoryId, new Set(unique));
			needsYouSets.set(factoryId, new Set());
			persist();
			return entry;
		},
		hasEnded(factoryId, attemptId) {
			return ensureSets(factoryId).ended.has(attemptId);
		},
		hasNeedsYou(factoryId, attemptId) {
			return ensureSets(factoryId).needsYou.has(attemptId);
		},
		recordEnded(factoryId, attemptId) {
			const { entry, ended } = ensureSets(factoryId);
			if (ended.has(attemptId)) return;
			ended.add(attemptId);
			entry.ended_attempt_ids.push(attemptId);
			persist();
		},
		recordNeedsYou(factoryId, attemptId) {
			const { entry, needsYou } = ensureSets(factoryId);
			if (needsYou.has(attemptId)) return;
			needsYou.add(attemptId);
			entry.needs_you_attempt_ids.push(attemptId);
			persist();
		},
	};
}

export function endedRunLogOutcome(attempt: Inspection["attempts"][number]): { label: string; level: "info" | "warning" } {
	if (attempt.state === "cleared") return { label: "cleared", level: "warning" };
	switch (deriveRunOutcome(attempt)) {
		case "succeeded":
			return { label: "succeeded", level: "info" };
		case "skipped":
			return { label: "skipped", level: "info" };
		case "cancelled":
			return { label: "cancelled", level: "info" };
		case "needs_attention":
			return { label: "needs you", level: "warning" };
		case "failed":
			return { label: "failed", level: "warning" };
		case "partial":
			return { label: "partial", level: "warning" };
		case "blocked":
			return { label: "blocked", level: "warning" };
		default:
			return { label: "uncertain", level: "warning" };
	}
}

export function formatRunLogPrefix(
	view: Inspection,
	factoryId: string,
	attempt: Inspection["attempts"][number],
	queueByInputId: ReadonlyMap<string, Inspection["queue"][number]>,
): string {
	const factoryName = stripTerminalControl(view.factory.name) || view.factory.factory_id;
	const reference = queueByInputId.get(attempt.input_id)?.reference;
	const cleanRef = reference ? stripTerminalControl(reference) : "";
	const inputLabel = cleanRef && cleanRef !== attempt.input_id
		? `${cleanRef} (${attempt.input_id})`
		: attempt.input_id;
	return `Factory ${factoryName} (${factoryId}): run ${attempt.task_id} for input ${inputLabel}`;
}

export function planDaemonRunLogLines(
	view: Inspection,
	factoryId: string,
	active: Inspection["attempts"][number] | undefined,
	store: DaemonRunLogStore,
	queueByInputId: ReadonlyMap<string, Inspection["queue"][number]>,
): { lines: PlannedRunLogLine[]; alreadyLoggedEndedIds: string[] } {
	const endedAttempts = view.attempts.filter(
		item => item.release_authorized && (item.state === "settled" || item.state === "cleared"),
	);
	store.ensureFactorySeeded(factoryId, endedAttempts.map(item => item.attempt_id));

	const lines: PlannedRunLogLine[] = [];
	const alreadyLoggedEndedIds: string[] = [];
	for (const attempt of endedAttempts) {
		if (store.hasEnded(factoryId, attempt.attempt_id)) continue;
		const { label, level } = endedRunLogOutcome(attempt);
		if (label === "needs you" && store.hasNeedsYou(factoryId, attempt.attempt_id)) {
			alreadyLoggedEndedIds.push(attempt.attempt_id);
			continue;
		}
		lines.push({
			kind: "ended",
			attemptId: attempt.attempt_id,
			outcomeLabel: label,
			level,
			message: `${formatRunLogPrefix(view, factoryId, attempt, queueByInputId)} ended: ${label}`,
		});
	}

	if (
		active
		&& active.release_authorized
		&& active.state === "released"
		&& deriveRunOutcome(active) === "needs_attention"
		&& !store.hasNeedsYou(factoryId, active.attempt_id)
	) {
		lines.push({
			kind: "needs_you",
			attemptId: active.attempt_id,
			outcomeLabel: "needs you",
			level: "warning",
			message: `${formatRunLogPrefix(view, factoryId, active, queueByInputId)} needs you`,
		});
	}

	return { lines, alreadyLoggedEndedIds };
}

export function classifyRunAttentionForDaemon(
	item: AttentionItem,
	attempt: Inspection["attempts"][number] | undefined,
	viewUncertaintyCount: number,
	factoryId: string,
	store: DaemonRunLogStore,
): { isNeedsYou: boolean; suppress: boolean } {
	if (item.kind !== "failed_run") {
		return { isNeedsYou: false, suppress: false };
	}
	if (attempt && !attempt.release_authorized) {
		return { isNeedsYou: false, suppress: false };
	}
	const attemptOutcome = attempt ? deriveRunOutcome(attempt) : null;
	const settledOutcome = attempt?.settlement?.outcome;
	const isNeedsYou = item.reason === "run outcome is needs_attention";
	const isRunOutcomeAlert = isNeedsYou
		|| (attemptOutcome !== null && item.reason === `run outcome is ${attemptOutcome}`)
		|| (settledOutcome !== undefined && item.reason === `run outcome is ${settledOutcome}`);
	if (!isRunOutcomeAlert) {
		return { isNeedsYou: false, suppress: false };
	}
	if (isNeedsYou) {
		const suppress = item.attempt_id !== undefined && (
			store.hasNeedsYou(factoryId, item.attempt_id)
			|| store.hasEnded(factoryId, item.attempt_id)
		);
		return { isNeedsYou: true, suppress };
	}
	const loggedEnded = item.attempt_id !== undefined && store.hasEnded(factoryId, item.attempt_id);
	const willSettleThisPass = attempt?.state === "released"
		&& attempt.release_authorized
		&& attempt.settlement?.execution_settlement.state === "settled"
		&& !attempt.uncertainty?.length
		&& viewUncertaintyCount === 0;
	return { isNeedsYou: false, suppress: loggedEnded || willSettleThisPass };
}
