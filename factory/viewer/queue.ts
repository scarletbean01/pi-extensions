import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isInputFinal } from "../../bootstrap/factory-records.ts";
import { deriveRunOutcome } from "../queue.ts";
import type { AttemptSummary, InputReceipt, Inspection, PendingRestartView, ReceiptRunView, RestartRecordView } from "../operations.ts";
import { formatDispositionExplanation, headSummary, summarizeAttention, type TypedAbsence } from "./inspect.ts";
import { deletionMarkerFields, sanitizeOperatorText, sanitizePendingRestart } from "./sanitize.ts";

export type QueueFilter = "open" | "all";

/** Run results the Overview can word plainly; anything else is reported as uncertain rather than echoed. */
const KNOWN_RUN_OUTCOMES = new Set<string>(["succeeded", "partial", "failed", "cancelled", "blocked", "skipped", "incomplete", "running", "uncertain", "needs_attention", "error"]);

function boundedRunOutcome(attempt: AttemptSummary | undefined): string | undefined {
	const outcome = deriveRunOutcome(attempt ? normalizeAttemptForOutcome(attempt) : attempt);
	if (!outcome) return undefined;
	return KNOWN_RUN_OUTCOMES.has(outcome) ? outcome : "uncertain";
}

/** When a finished input ended: its settlement or clearance time, else its attempt's last update. */
function finishedAt(attempt: AttemptSummary | undefined): string | undefined {
	if (!attempt) return undefined;
	const at = attempt.settlement?.settled_at ?? attempt.clearance?.cleared_at ?? attempt.updated_at;
	return typeof at === "string" && at ? at : undefined;
}

const ATTEMPT_STATE_EXPLANATIONS: Record<string, string> = {
	reserved: "Launch reserved capacity and is preparing to release.",
	released: "Run was released to execute and currently holds capacity until settled or cleared.",
	failed_before_release: "Launch failed before release; non-release has not been settled yet.",
	proven_not_released: "Launch attempt was proven never to have released.",
	settled: "Run execution settled and its capacity holds were released.",
	cleared: "Capacity holds were cleared by an operator while original execution effects remain unresolved.",
};

function normalizeAttemptForOutcome(att: AttemptSummary): AttemptSummary {
	if (att.settlement || !att.clearance) return att;
	return {
		...att,
		settlement: {
			...att.clearance.observations,
			capacity_release: "released",
			released_holds: att.clearance.released_holds,
		},
	};
}

function attemptUncertaintyState(att: AttemptSummary) {
	const normalized = normalizeAttemptForOutcome(att);
	const knownState = Object.hasOwn(ATTEMPT_STATE_EXPLANATIONS, att.state);
	const authContradiction = (att.state === "settled" || att.state === "cleared") && !att.release_authorized
		|| (att.state === "proven_not_released" && att.release_authorized);
	const missingTerminalRecord = (att.state === "settled" && !att.settlement)
		|| (att.state === "cleared" && !att.clearance && !att.settlement);
	const outcomeUncertain = deriveRunOutcome(normalized) === "uncertain";
	return {
		knownState,
		authContradiction,
		uncertain: outcomeUncertain || !knownState || authContradiction || missingTerminalRecord,
	};
}

function receiptLinks(factoryId: string, reference: string) {
	return {
		receipt_url: `/?${new URLSearchParams({ factory: factoryId, view: "receipts", reference })}`,
		receipt_snapshot_url: `/api/factories/${encodeURIComponent(factoryId)}/receipts?${new URLSearchParams({ reference })}`,
	};
}

/** Operator-facing unavailable queue snapshot when store or coordination evidence cannot be read safely. */
export function unavailableQueueSnapshot(factoryId: string) {
	return {
		factory_id: factoryId,
		evidence: "unavailable" as const,
		entries: [] as never[],
		absence: "evidence unavailable" as const,
		explanation: "Queue evidence is unavailable.",
	};
}

function sanitizeRestartRecords(
	restarts: readonly RestartRecordView[] | undefined,
	blockedPaths: readonly string[],
): RestartRecordView[] | undefined {
	if (!restarts?.length) return undefined;
	return restarts.map(r => ({
		...r,
		reason: sanitizeOperatorText(r.reason, 512, blockedPaths),
	}));
}

function sanitizeReceiptRuns(
	runs: readonly ReceiptRunView[] | undefined,
	blockedPaths: readonly string[],
): ReceiptRunView[] | undefined {
	if (!runs?.length) return undefined;
	return runs.map(run => ({
		...run,
		...(run.nodes ? { nodes: run.nodes.map(node => {
			if (!node.failure) return node;
			const failure = { ...node.failure };
			for (const key of ["summary", "detail", "provider_error", "last_response", "error_class"] as const) {
				if (failure[key]) failure[key] = sanitizeOperatorText(failure[key], key === "detail" || key === "last_response" ? 2048 : 1024, blockedPaths);
			}
			return { ...node, failure };
		}) } : {}),
		...(run.restart ? {
			restart: {
				...run.restart,
				reason: sanitizeOperatorText(run.restart.reason, 512, blockedPaths),
			},
		} : {}),
	}));
}

const MAX_CAUSE_CACHE_ENTRIES = 200;
const MAX_FINGERPRINT_FILES = 5000;

/** Names, sizes and times of every file of a run's session directory; undefined when that cannot be told cheaply. */
function sessionFingerprint(sessionDir: string): string | undefined {
	const hash = createHash("sha256");
	let count = 0;
	const walk = (dir: string): boolean => readdirSync(dir).sort().every(name => {
		if (++count > MAX_FINGERPRINT_FILES) return false;
		const path = join(dir, name);
		const stat = lstatSync(path);
		hash.update(`${path}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.ino}\n`);
		return !stat.isDirectory() || walk(path);
	});
	try {
		return walk(sessionDir) ? hash.digest("hex") : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Recent failure causes, so a poll re-reads a settled run's evidence only after its attempt record or any file in its
 * session directory changed. A retry is a new attempt and so a new key; only causes read from available evidence are kept.
 */
export function createFailureCauseCache(maxEntries = MAX_CAUSE_CACHE_ENTRIES) {
	const entries = new Map<string, string>();
	return (attempt: AttemptSummary | undefined, identity: string, load: () => { cause?: string; keep: boolean }): string | undefined => {
		const fingerprint = attempt && sessionFingerprint(join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id));
		const key = fingerprint && JSON.stringify([identity, attempt.attempt_id, attempt.updated_at, attempt.settlement?.settled_at, fingerprint]);
		const cached = key ? entries.get(key) : undefined;
		const loaded = cached === undefined ? load() : { cause: cached, keep: true };
		if (key && loaded.keep && loaded.cause) {
			entries.delete(key);
			entries.set(key, loaded.cause);
			if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
		}
		return loaded.cause;
	};
}

export type FailureCauseCache = ReturnType<typeof createFailureCauseCache>;

/** Operator-facing queue snapshot projected from a verified read-only Inspection. */
export function queueSnapshot(
	inspection: Inspection,
	factoryId: string,
	filter: QueueFilter,
	blockedPaths: readonly string[] = [],
	readReceipt?: (reference: string) => InputReceipt,
	causeCache: FailureCauseCache = createFailureCauseCache(),
) {
	const damagedVersions = new Set(
		inspection.versions.filter(v => Boolean(v.corrupt_reason)).map(v => v.version),
	);
	const allRows = inspection.queue.map(entry => {
		const attemptUncertain = entry.attempt ? attemptUncertaintyState(entry.attempt).uncertain : false;
		const boundDamaged = damagedVersions.has(entry.bound_version);
		const missingAttemptForFinished = (entry.disposition === "settled" || entry.disposition === "cleared")
			&& !entry.attempt;
		const uncertain = attemptUncertain
			|| boundDamaged
			|| missingAttemptForFinished;
		const runOutcome = boundedRunOutcome(entry.attempt);
		const isFinal = isInputFinal(entry);
		const endedAt = isFinal ? finishedAt(entry.attempt) : undefined;
		const pendingRestart = sanitizePendingRestart(entry.pending_restart, blockedPaths);
		return {
			input_id: entry.input_id,
			reference: entry.reference,
			queue_position: entry.queue_position,
			bound_version: entry.bound_version,
			...(boundDamaged ? { bound_version_evidence: "unavailable" as const } : {}),
			disposition: entry.disposition,
			disposition_explanation: formatDispositionExplanation(entry.disposition, entry),
			...(entry.has_pending_restart ? { has_pending_restart: true } : {}),
			...(pendingRestart ? { pending_restart: pendingRestart } : {}),
			...(entry.restart_called_off ? { restart_called_off: true } : {}),
			is_final: isFinal,
			uncertain,
			accepted_at: entry.accepted_at,
			...(runOutcome ? { run_outcome: runOutcome, attempt_id: entry.attempt?.attempt_id } : {}),
			...(endedAt ? { finished_at: endedAt } : {}),
			is_head: inspection.head_status.input_id === entry.input_id,
			...receiptLinks(factoryId, entry.reference),
		};
	});

	const recentCauses = new Map<string, string>();
	if (readReceipt && filter === "all" && !inspection.deleted) {
		const stamp = (row: typeof allRows[number]) => Date.parse(row.finished_at ?? row.accepted_at) || 0;
		const recent = allRows.filter(row => row.is_final).sort((a, b) => stamp(b) - stamp(a) || b.queue_position - a.queue_position).slice(0, 5);
		for (const row of recent) {
			if (row.disposition !== "settled" || (row.run_outcome !== "failed" && row.run_outcome !== "partial")) continue;
			try {
				const attempt = inspection.queue.find(entry => entry.input_id === row.input_id)?.attempt;
				const identity = JSON.stringify([factoryId, row.input_id, row.uncertain]);
				const cause = causeCache(attempt, identity, () => {
					const run = readReceipt(row.reference).runs?.find(item => item.attempt_id === row.attempt_id);
					if (!run) return { keep: false };
					const node = run.nodes?.find(node => node.failure && ["failed", "partial", "needs_attention"].includes(node.state));
					const raw = node?.failure ? `${node.node_id}: ${node.failure.summary}` : run.error;
					return { keep: run.evidence !== "unavailable", ...(raw ? { cause: sanitizeOperatorText(raw, 240, blockedPaths) } : {}) };
				});
				if (cause) recentCauses.set(row.input_id, cause);
			} catch { /* Unavailable diagnostics do not make the queue unreadable. */ }
		}
	}
	const entries = filter === "all" ? allRows.map(row => {
		const cause = recentCauses.get(row.input_id);
		return cause ? { ...row, failure_cause: cause } : row;
	}) : allRows.filter(row => row.uncertain || !row.is_final);

	const anyUncertain = Boolean(
		inspection.uncertainty.length
		|| inspection.current_error
		|| inspection.head_status.blocking_kind === "uncertain"
		|| allRows.some(row => row.uncertain),
	);

	let absence: TypedAbsence | undefined;
	let explanation: string;
	if (entries.length === 0) {
		if (inspection.factory.management === "unmanaged") {
			absence = "not applicable";
			explanation = "Queue admission applies only to a managed factory.";
		} else if (allRows.length === 0) {
			absence = "no records";
			explanation = "No factory inputs have been admitted.";
		} else {
			absence = "no records";
			explanation = `No open inputs in the queue (${allRows.length} finished input(s) hidden by the open filter).`;
		}
	} else {
		explanation = `${entries.length} of ${allRows.length} admitted input(s) shown (${filter} filter).`;
	}

	return {
		factory_id: factoryId,
		...deletionMarkerFields(inspection, blockedPaths),
		filter,
		evidence: anyUncertain ? ("uncertain" as const) : ("available" as const),
		total_count: allRows.length,
		entries,
		...(absence ? { absence } : {}),
		explanation,
		head_status: headSummary(inspection.head_status, inspection),
		/* The Overview's Attention list reads the same items Inspect reports, so it needs no further request. */
		attention: summarizeAttention(inspection, factoryId, blockedPaths),
	};
}

function projectReceiptAttempt(receipt: InputReceipt, inspectedAttempt?: AttemptSummary) {
	const att = receipt.attempt;
	if (!att) {
		if (receipt.disposition === "discarded") {
			return {
				absence: "not applicable" as const,
				explanation: "Input was discarded without launching.",
			};
		}
		if (receipt.disposition === "queued" || receipt.disposition === "blocked" || receipt.disposition === "retryable") {
			return {
				absence: "no records" as const,
				explanation: "No launch attempt has been recorded for this input.",
			};
		}
		return {
			evidence: "unavailable" as const,
			absence: "evidence unavailable" as const,
			explanation: "Recorded launch attempt evidence is unavailable for this input disposition.",
		};
	}
	const effectiveAttempt = inspectedAttempt && inspectedAttempt.attempt_id === att.attempt_id
		? { ...att, ...inspectedAttempt }
		: att;
	const { knownState, authContradiction, uncertain } = attemptUncertaintyState(effectiveAttempt);
	const stateExplanation = !knownState || authContradiction
		? "Launch attempt state is unrecognized or inconsistent with release authorization."
		: uncertain
			? `${ATTEMPT_STATE_EXPLANATIONS[att.state]!} Associated run or settlement evidence is uncertain.`
			: ATTEMPT_STATE_EXPLANATIONS[att.state]!;
	return {
		attempt_id: att.attempt_id,
		state: att.state,
		state_explanation: stateExplanation,
		bound_version: att.bound_version,
		task_id: att.task_id,
		request_id: att.request_id,
		release_authorized: att.release_authorized,
		release_authorized_at: att.release_authorized_at ?? {
			absence: "not applicable" as const,
			explanation: "Release authorization was not committed for this attempt.",
		},
		created_at: att.created_at,
		updated_at: att.updated_at,
		...(uncertain ? { uncertain: true } : {}),
	};
}

/** Operator-facing receipt snapshot projected from a verified read-only InputReceipt. */
export function receiptSnapshot(
	receipt: InputReceipt,
	factoryId: string,
	inspectedAttempt?: AttemptSummary,
	blockedPaths: readonly string[] = [],
) {
	const pendingRestart = sanitizePendingRestart(receipt.pending_restart, blockedPaths);
	const restarts = sanitizeRestartRecords(receipt.restarts, blockedPaths);
	const runs = sanitizeReceiptRuns(receipt.runs, blockedPaths);
	const latestAttemptId = receipt.attempt?.attempt_id ?? receipt.runs?.[receipt.runs.length - 1]?.attempt_id;
	const restartCalledOff = receipt.restart_called_off ?? (
		!receipt.has_pending_restart
		&& latestAttemptId !== undefined
		&& Boolean(restarts?.some(r => r.state === "discarded" && r.from_attempt_id === latestAttemptId))
	);
	return {
		type: "receipt" as const,
		is_run_report: false as const,
		note: "Receipt evidence is not a run report.",
		factory_id: factoryId,
		...deletionMarkerFields(receipt, blockedPaths),
		input_id: receipt.input_id,
		reference: receipt.reference,
		queue_position: receipt.queue_position,
		accepted_at: receipt.accepted_at,
		bound_version: receipt.bound_version,
		current_version: receipt.current_version ?? {
			absence: "evidence unavailable" as const,
			explanation: "Current factory version could not be verified; receipt bound version is shown independently.",
		},
		disposition: receipt.disposition,
		disposition_explanation: formatDispositionExplanation(receipt.disposition, { ...receipt, restart_called_off: restartCalledOff }),
		...(receipt.has_pending_restart ? { has_pending_restart: true } : {}),
		...(pendingRestart ? { pending_restart: pendingRestart } : {}),
		...(restartCalledOff ? { restart_called_off: true } : {}),
		...(restarts ? { restarts } : {}),
		...(runs ? { runs } : {}),
		attempt: projectReceiptAttempt(receipt, inspectedAttempt),
	};
}
