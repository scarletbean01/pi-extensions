/**
 * Build a scrubbed, size-bounded previous-run report strictly from saved **Attempt output**
 * and cause records (never transcripts or logs). Used at settlement time and as a read-only
 * fallback for legacy pending restarts written before `factory_restart_reports` existed.
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { SettlementObservations } from "../bootstrap/factory-settlement.ts";
import {
	PREVIOUS_RUN_REPORT_MAX_BYTES,
	previousRunReportDigest,
	truncatePreviousRunReport,
	type PreviousRunReport,
} from "../bootstrap/restart-report.ts";
import {
	assertNoSymlinkPath,
	assertTaskId,
	errorMessage,
	parseManifest,
	pathEntryExists,
	readRegularJsonNoSymlink,
	type BootstrapManifest,
} from "../bootstrap/session-store.ts";
import type { Definition } from "./storage.ts";
import {
	assertPathInsideDir,
	assertRegularFileIfExists,
	MAX_EVIDENCE_FILE_BYTES,
	resolveRunObservations,
	type ResolvedNodeObservation,
} from "./viewer/attempt-resolution.ts";
import {
	collectArtifactPathTokens,
	compileArtifactRedactionMatcher,
	sanitizeOperatorText,
	sanitizeOutputText,
	type ArtifactRedactionMatcher,
} from "./viewer/sanitize.ts";

export interface BuildPreviousRunReportParams {
	factoryId: string;
	inputId: string;
	fromAttemptId: string;
	fromTaskId: string;
	boundVersion: string;
	canonicalCheckout: string;
	factoryDbPath: string;
	coordDbPath: string;
	definition: Definition;
	restartId: string;
	restartSeq: number;
	maxRestarts: number;
	outcome: string;
	observedReason: string;
}

export type BuildPreviousRunReportResult =
	| { ok: true; report: PreviousRunReport }
	| { ok: false; reason: string };

interface RenderBudgets {
	reasonMaxChars: number;
	summaryMaxChars: number;
	itemMaxChars: number;
	maxItems: number;
	causeMaxChars: number;
	maxCauses: number;
}

const FULL_BUDGETS: RenderBudgets = {
	reasonMaxChars: 512,
	summaryMaxChars: 512,
	itemMaxChars: 300,
	maxItems: 10,
	causeMaxChars: 300,
	maxCauses: 10,
};

const COMPACT_BUDGETS: RenderBudgets = {
	reasonMaxChars: 240,
	summaryMaxChars: 200,
	itemMaxChars: 120,
	maxItems: 3,
	causeMaxChars: 150,
	maxCauses: 4,
};

function sanitizeSingleLine(text: string, maxChars: number, blockedPaths: readonly string[], matcher?: ArtifactRedactionMatcher): { text: string; truncated: boolean } {
	const cleaned = sanitizeOutputText(text, maxChars, blockedPaths, matcher).replace(/\n+/g, " ").trim();
	return {
		text: cleaned,
		truncated: cleaned.includes("[truncated,"),
	};
}

function renderListSection(
	heading: string,
	rawItems: readonly string[] | undefined,
	budgets: RenderBudgets,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher | undefined,
): { lines: string[]; truncated: boolean } {
	if (!rawItems?.length) return { lines: [], truncated: false };
	const lines = [`  ${heading}:`];
	const kept = rawItems.slice(0, budgets.maxItems);
	let truncated = rawItems.length > kept.length;
	for (const raw of kept) {
		const item = sanitizeSingleLine(typeof raw === "string" ? raw : "", budgets.itemMaxChars, blockedPaths, matcher);
		if (item.truncated) truncated = true;
		lines.push(`  - ${item.text}`);
	}
	const omitted = rawItems.length - kept.length;
	if (omitted > 0) {
		lines.push(`  - … [truncated, ${omitted} item${omitted === 1 ? "" : "s"} omitted]`);
	}
	return { lines, truncated };
}

function renderReportText(params: {
	fromTaskId: string;
	fromAttemptId: string;
	restartSeq: number;
	maxRestarts: number;
	outcome: string;
	observedReason: string;
	nodeOrder: readonly string[];
	observations: ReadonlyMap<string, ResolvedNodeObservation>;
	projectCwd: string;
	blockedPaths: readonly string[];
	budgets: RenderBudgets;
}): { text: string; truncated: boolean } {
	const {
		fromTaskId,
		fromAttemptId,
		restartSeq,
		maxRestarts,
		outcome,
		observedReason,
		nodeOrder,
		observations,
		projectCwd,
		blockedPaths,
		budgets,
	} = params;
	const reasonClean = sanitizeSingleLine(observedReason || `run outcome is ${outcome}`, budgets.reasonMaxChars, blockedPaths);
	let truncated = reasonClean.truncated;
	const lines: string[] = [
		`Previous run report (run ${fromTaskId}, attempt ${fromAttemptId}, restart ${restartSeq}/${maxRestarts}, outcome: ${outcome}):`,
		`Why it restarted: ${reasonClean.text}`,
		"Checkout state: Changes left by the previous run are still in the checkout. Do not reset or redo finished work unless needed.",
		"Nodes:",
	];
	for (const nodeId of nodeOrder) {
		const obs = observations.get(nodeId)!;
		if (obs.has_result && obs.result_record) {
			const res = obs.result_record.result;
			const matcher = compileArtifactRedactionMatcher(collectArtifactPathTokens(res.artifacts, projectCwd));
			const summaryClean = sanitizeSingleLine(res.summary, budgets.summaryMaxChars, blockedPaths, matcher);
			if (summaryClean.truncated) truncated = true;
			lines.push(`- ${nodeId} (${obs.attempt_status}; reported ${res.status}): ${summaryClean.text}`);
			const warnings = renderListSection("Warnings", res.warnings, budgets, blockedPaths, matcher);
			if (warnings.truncated) truncated = true;
			lines.push(...warnings.lines);
			const nextSteps = renderListSection("Next steps", res.next_steps, budgets, blockedPaths, matcher);
			if (nextSteps.truncated) truncated = true;
			lines.push(...nextSteps.lines);
			continue;
		}
		if (obs.has_disposition && obs.disposition_record) {
			const disp = obs.disposition_record;
			const dispReason = sanitizeSingleLine(
				disp.reason || `Recorded disposition: ${disp.state}.`,
				budgets.causeMaxChars,
				blockedPaths,
			);
			if (dispReason.truncated) truncated = true;
			lines.push(`- ${nodeId} (${obs.attempt_status}): ${dispReason.text}`);
			const rawCauses = obs.raw_causes ?? obs.causes;
			if (rawCauses?.length) {
				lines.push("  Causes:");
				const kept = rawCauses.slice(0, budgets.maxCauses);
				if (rawCauses.length > kept.length) truncated = true;
				for (const cause of kept) {
					const cReason = sanitizeSingleLine(cause.reason, budgets.causeMaxChars, blockedPaths);
					if (cReason.truncated) truncated = true;
					const checkSuffix = cause.check ? ` [check ${cause.check.name}: ${cause.check.evidence}]` : "";
					lines.push(`  - ${cause.node_id} (${cause.state}): ${cReason.text}${checkSuffix}`);
				}
				const omitted = rawCauses.length - kept.length;
				if (omitted > 0) {
					lines.push(`  - … [truncated, ${omitted} cause${omitted === 1 ? "" : "s"} omitted]`);
				}
			}
			continue;
		}
		if (obs.upstream_closed) {
			const dispReason = sanitizeSingleLine(
				obs.raw_reason || obs.reason || "Blocked by upstream review closure.",
				budgets.causeMaxChars,
				blockedPaths,
			);
			if (dispReason.truncated) truncated = true;
			lines.push(`- ${nodeId} (${obs.attempt_status}): ${dispReason.text}`);
			const rawCauses = obs.raw_causes ?? obs.causes;
			if (rawCauses?.length) {
				lines.push("  Causes:");
				const kept = rawCauses.slice(0, budgets.maxCauses);
				if (rawCauses.length > kept.length) truncated = true;
				for (const cause of kept) {
					const cReason = sanitizeSingleLine(cause.reason, budgets.causeMaxChars, blockedPaths);
					if (cReason.truncated) truncated = true;
					lines.push(`  - ${cause.node_id} (${cause.state}): ${cReason.text}`);
				}
				const omitted = rawCauses.length - kept.length;
				if (omitted > 0) {
					lines.push(`  - … [truncated, ${omitted} cause${omitted === 1 ? "" : "s"} omitted]`);
				}
			}
			continue;
		}
		if (obs.attempt_status === "cancelled") {
			const cancelReason = sanitizeSingleLine(obs.cancel_reason || "Cancelled.", budgets.causeMaxChars, blockedPaths);
			if (cancelReason.truncated) truncated = true;
			lines.push(`- ${nodeId} (cancelled): ${cancelReason.text}`);
			continue;
		}
		if (obs.error_source) {
			const errClean = sanitizeSingleLine(
				obs.error_message || obs.evidence_problem || "Execution error without a recorded result.",
				budgets.causeMaxChars,
				blockedPaths,
			);
			if (errClean.truncated) truncated = true;
			lines.push(`- ${nodeId} (${obs.attempt_status}): ${errClean.text}`);
			continue;
		}
	}
	return { text: lines.join("\n"), truncated };
}

function unreadableReason(detail: string, blockedPaths: readonly string[]): string {
	return `previous run evidence is unreadable: ${sanitizeOperatorText(detail, 320, blockedPaths)}`;
}

/**
 * Build a scrubbed, size-bounded `PreviousRunReport` from the previous run's saved
 * `manifest.json`, **Attempt output** (`*.result.json`), and cause records (`*.disposition.json`).
 * Never reads transcripts or logs, and fails closed with a scrubbed reason if any required
 * evidence is missing, corrupt, symlinked, oversized, or fails identity verification.
 */
export function buildPreviousRunReport(params: BuildPreviousRunReportParams): BuildPreviousRunReportResult {
	const {
		factoryId,
		inputId,
		fromAttemptId,
		fromTaskId,
		boundVersion,
		canonicalCheckout,
		factoryDbPath,
		coordDbPath,
		definition,
		restartId,
		restartSeq,
		maxRestarts,
		outcome,
		observedReason,
	} = params;
	const baseBlockedPaths = [
		factoryDbPath,
		coordDbPath,
		canonicalCheckout,
		homedir(),
		tmpdir(),
	];
	try {
		assertTaskId(fromTaskId);
		const expectedSessionDir = join(canonicalCheckout, ".pi", "agent-sessions", fromTaskId);
		const blockedPaths = [...baseBlockedPaths, expectedSessionDir];
		assertNoSymlinkPath(expectedSessionDir);
		if (!pathEntryExists(expectedSessionDir)) {
			return { ok: false, reason: unreadableReason("previous run session directory is missing", blockedPaths) };
		}
		const manifestPath = join(expectedSessionDir, "manifest.json");
		assertPathInsideDir(expectedSessionDir, manifestPath, "run manifest.json");
		const hasManifest = assertRegularFileIfExists(manifestPath, "run manifest.json", MAX_EVIDENCE_FILE_BYTES);
		if (!hasManifest) {
			return { ok: false, reason: unreadableReason("previous run manifest.json is missing", blockedPaths) };
		}
		let manifest: BootstrapManifest;
		try {
			const rawManifest = readRegularJsonNoSymlink<unknown>(manifestPath, "run manifest.json");
			manifest = parseManifest(rawManifest, fromTaskId);
		} catch (error) {
			const msg = error instanceof SyntaxError ? "malformed JSON in run manifest.json" : errorMessage(error);
			return { ok: false, reason: unreadableReason(msg, blockedPaths) };
		}
		const fm = manifest.factory_managed;
		if (
			!fm
			|| fm.factory_id !== factoryId
			|| fm.input_id !== inputId
			|| fm.attempt_id !== fromAttemptId
			|| fm.bound_version !== boundVersion
			|| fm.canonical_checkout !== canonicalCheckout
		) {
			return { ok: false, reason: unreadableReason("previous run manifest metadata does not match the settled attempt", blockedPaths) };
		}
		if (manifest.session_dir_removed || manifest.session_dir !== expectedSessionDir) {
			return { ok: false, reason: unreadableReason("previous run session evidence is unavailable", blockedPaths) };
		}
		const resolved = resolveRunObservations(
			factoryId,
			{ manifest, definition, attempt_id: fromAttemptId, bound_version: boundVersion },
			blockedPaths,
			{ enforceNodeRecordSizeLimit: true },
		);
		const nodeOrder = definition.agents.map(entry => entry.node.node_id);
		for (const nodeId of nodeOrder) {
			const obs = resolved.observations.get(nodeId);
			if (!obs) {
				return { ok: false, reason: unreadableReason(`node ${nodeId} observation is missing`, resolved.runBlockedPaths) };
			}
			if (obs.corrupt_or_unverified) {
				return { ok: false, reason: unreadableReason(obs.evidence_problem ?? `node ${nodeId} evidence is corrupt or unverified`, resolved.runBlockedPaths) };
			}
			if (obs.handoff_error) {
				return { ok: false, reason: unreadableReason(`node ${nodeId} handoff evidence is missing, damaged, or contradictory`, resolved.runBlockedPaths) };
			}
			const hasUsableRecord = Boolean(
				(obs.has_result && obs.result_record)
				|| (obs.has_disposition && obs.disposition_record)
				|| obs.upstream_closed
				|| obs.attempt_status === "cancelled"
				|| obs.error_source,
			);
			if (!hasUsableRecord) {
				return { ok: false, reason: unreadableReason(`node ${nodeId} has no readable Attempt output or cause record`, resolved.runBlockedPaths) };
			}
		}

		const full = renderReportText({
			fromTaskId,
			fromAttemptId,
			restartSeq,
			maxRestarts,
			outcome,
			observedReason,
			nodeOrder,
			observations: resolved.observations,
			projectCwd: manifest.project_cwd,
			blockedPaths: resolved.runBlockedPaths,
			budgets: FULL_BUDGETS,
		});
		let finalText = full.text;
		let truncated = full.truncated;
		if (Buffer.byteLength(finalText, "utf8") > PREVIOUS_RUN_REPORT_MAX_BYTES) {
			const compact = renderReportText({
				fromTaskId,
				fromAttemptId,
				restartSeq,
				maxRestarts,
				outcome,
				observedReason,
				nodeOrder,
				observations: resolved.observations,
				projectCwd: manifest.project_cwd,
				blockedPaths: resolved.runBlockedPaths,
				budgets: COMPACT_BUDGETS,
			});
			const capped = truncatePreviousRunReport(compact.text, PREVIOUS_RUN_REPORT_MAX_BYTES);
			finalText = capped.text;
			truncated = true;
		}
		return {
			ok: true,
			report: {
				restart_id: restartId,
				restart_seq: restartSeq,
				max_restarts: maxRestarts,
				from_attempt_id: fromAttemptId,
				from_task_id: fromTaskId,
				outcome,
				truncated,
				report_text: finalText,
				report_digest: previousRunReportDigest(finalText),
			},
		};
	} catch (error) {
		const msg = error instanceof SyntaxError ? "malformed JSON in previous run evidence" : errorMessage(error);
		return { ok: false, reason: unreadableReason(msg, baseBlockedPaths) };
	}
}

export function extractRestartObservedReason(observed: SettlementObservations): string {
	return observed.attention[0] ?? observed.execution_settlement.reason;
}
