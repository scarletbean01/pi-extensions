/**
 * Pure types, bounds, validation, and formatting for the carried-over previous run report
 * delivered to a **Restart** run in the shared brief, strictly separate from the operator's brief.
 */
import { createHash } from "node:crypto";
import { RESTART_MAX_LIMIT, RESTART_MIN_LIMIT } from "./factory-records.ts";

export const PREVIOUS_RUN_REPORT_MAX_BYTES = 8192;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PREVIOUS_RUN_REPORT_KEYS = new Set([
	"restart_id",
	"restart_seq",
	"max_restarts",
	"from_attempt_id",
	"from_task_id",
	"outcome",
	"truncated",
	"report_text",
	"report_digest",
]);

export interface PreviousRunReport {
	restart_id: string;
	restart_seq: number;
	max_restarts: number;
	from_attempt_id: string;
	from_task_id: string;
	outcome: string;
	truncated: boolean;
	report_text: string;
	report_digest: string;
}

export function previousRunReportDigest(reportText: string): string {
	return createHash("sha256").update(reportText, "utf8").digest("hex");
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean; keptBytes: number; totalBytes: number } {
	const buf = Buffer.from(text, "utf8");
	const totalBytes = buf.length;
	if (totalBytes <= maxBytes) return { text, truncated: false, keptBytes: totalBytes, totalBytes };
	let end = Math.max(0, maxBytes);
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true, keptBytes: end, totalBytes };
}

/**
 * Truncate report text cleanly at a UTF-8 character boundary within `maxBytes`,
 * appending a visible marker showing the byte cap and kept/total byte counts.
 */
export function truncatePreviousRunReport(
	text: string,
	maxBytes = PREVIOUS_RUN_REPORT_MAX_BYTES,
): { text: string; truncated: boolean } {
	const totalBytes = Buffer.byteLength(text, "utf8");
	if (totalBytes <= maxBytes) return { text, truncated: false };
	const probeMarker = `\n… [truncated, previous run report capped at ${maxBytes} bytes (kept ${maxBytes}/${totalBytes} bytes)]`;
	const budget = Math.max(0, maxBytes - Buffer.byteLength(probeMarker, "utf8"));
	const head = truncateUtf8Bytes(text, budget);
	const marker = `\n… [truncated, previous run report capped at ${maxBytes} bytes (kept ${head.keptBytes}/${totalBytes} bytes)]`;
	let combined = `${head.text}${marker}`;
	if (Buffer.byteLength(combined, "utf8") > maxBytes) {
		const trimmed = truncateUtf8Bytes(head.text, Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8")));
		combined = `${trimmed.text}\n… [truncated, previous run report capped at ${maxBytes} bytes (kept ${trimmed.keptBytes}/${totalBytes} bytes)]`;
	}
	return { text: combined, truncated: true };
}

export function parsePreviousRunReport(raw: unknown, label = "previous_run_report"): PreviousRunReport {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`${label} must be an object`);
	}
	const rec = raw as Record<string, unknown>;
	for (const key of Object.keys(rec)) {
		if (!PREVIOUS_RUN_REPORT_KEYS.has(key)) {
			throw new Error(`${label} has unknown key ${JSON.stringify(key)}`);
		}
	}
	const nonEmpty = (key: string): string => {
		const val = rec[key];
		if (typeof val !== "string" || val.length === 0 || !val.isWellFormed()) {
			throw new Error(`${label}.${key} must be a non-empty well-formed string`);
		}
		return val;
	};
	const restart_id = nonEmpty("restart_id");
	const from_attempt_id = nonEmpty("from_attempt_id");
	const from_task_id = nonEmpty("from_task_id");
	const outcome = nonEmpty("outcome");
	const report_text = nonEmpty("report_text");
	const report_digest = nonEmpty("report_digest");
	const restart_seq = rec.restart_seq;
	const max_restarts = rec.max_restarts;
	const truncated = rec.truncated;
	if (
		typeof restart_seq !== "number"
		|| !Number.isInteger(restart_seq)
		|| restart_seq < RESTART_MIN_LIMIT
		|| restart_seq > RESTART_MAX_LIMIT
	) {
		throw new Error(`${label}.restart_seq must be an integer from ${RESTART_MIN_LIMIT} to ${RESTART_MAX_LIMIT}`);
	}
	if (
		typeof max_restarts !== "number"
		|| !Number.isInteger(max_restarts)
		|| max_restarts < RESTART_MIN_LIMIT
		|| max_restarts > RESTART_MAX_LIMIT
		|| restart_seq > max_restarts
	) {
		throw new Error(`${label}.max_restarts must be an integer from ${RESTART_MIN_LIMIT} to ${RESTART_MAX_LIMIT} and >= restart_seq`);
	}
	if (typeof truncated !== "boolean") {
		throw new Error(`${label}.truncated must be a boolean`);
	}
	if (Buffer.byteLength(report_text, "utf8") > PREVIOUS_RUN_REPORT_MAX_BYTES) {
		throw new Error(`${label}.report_text exceeds ${PREVIOUS_RUN_REPORT_MAX_BYTES} bytes`);
	}
	if (!SHA256_HEX.test(report_digest) || previousRunReportDigest(report_text) !== report_digest) {
		throw new Error(`${label}.report_digest mismatch`);
	}
	return {
		restart_id,
		restart_seq,
		max_restarts,
		from_attempt_id,
		from_task_id,
		outcome,
		truncated,
		report_text,
		report_digest,
	};
}

export function previousRunReportsEqual(a: PreviousRunReport, b: PreviousRunReport): boolean {
	return a.restart_id === b.restart_id
		&& a.restart_seq === b.restart_seq
		&& a.max_restarts === b.max_restarts
		&& a.from_attempt_id === b.from_attempt_id
		&& a.from_task_id === b.from_task_id
		&& a.outcome === b.outcome
		&& a.truncated === b.truncated
		&& a.report_digest === b.report_digest
		&& a.report_text === b.report_text;
}

/**
 * Build an explicit bounded notice when a human-confirmed manual `/factory retry` of an
 * unreleased restarted launch proceeds even though the earlier run's report cannot be read.
 */
export function buildUnavailablePreviousRunReport(params: {
	restart_id: string;
	restart_seq: number;
	max_restarts: number;
	from_attempt_id: string;
	from_task_id: string;
	outcome: string;
	reason: string;
}): PreviousRunReport {
	const text = [
		`Previous run report unavailable (run ${params.from_task_id}, attempt ${params.from_attempt_id}, restart ${params.restart_seq}/${params.max_restarts}, outcome: ${params.outcome}):`,
		`Why unavailable: ${params.reason}`,
		"Checkout state: Changes left by the previous run may still be in the checkout. Do not reset or redo finished work unless needed.",
	].join("\n");
	const capped = truncatePreviousRunReport(text, PREVIOUS_RUN_REPORT_MAX_BYTES);
	return {
		restart_id: params.restart_id,
		restart_seq: params.restart_seq,
		max_restarts: params.max_restarts,
		from_attempt_id: params.from_attempt_id,
		from_task_id: params.from_task_id,
		outcome: params.outcome,
		truncated: capped.truncated,
		report_text: capped.text,
		report_digest: previousRunReportDigest(capped.text),
	};
}
