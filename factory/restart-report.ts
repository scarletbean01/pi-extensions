/**
 * Build a scrubbed, size-bounded previous-run report strictly from saved **Attempt output**
 * and cause records (never transcripts or logs). Used at settlement time and as a read-only
 * fallback for legacy pending restarts written before `factory_restart_reports` existed.
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { StoredRestart } from "../bootstrap/factory-records.ts";
import type { SettlementObservations } from "../bootstrap/factory-settlement.ts";
import type { CauseRef } from "../bootstrap/outcomes.ts";
import {
	buildUnavailablePreviousRunReport,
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
import { restartTriggerOutcome, type Definition, type RestartReportLookup } from "./storage.ts";
import {
	assertPathInsideDir,
	assertRegularFileIfExists,
	MAX_EVIDENCE_FILE_BYTES,
	resolveNodeAttempts,
	resolveRunObservations,
	type ResolvedNodeObservation,
	type ResolvedRunObservations,
} from "./viewer/attempt-resolution.ts";
import {
	collectArtifactPathTokens,
	compileArtifactRedactionMatcher,
	sanitizeOperatorText,
	sanitizeOutputText,
	trimClippedExcerptPartialPath,
	type ArtifactRedactionMatcher,
} from "./viewer/sanitize.ts";

import { nodeFailureSummary, projectRunnerFailure } from "./failure-summary.ts";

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
	| { ok: true; report: PreviousRunReport; reason: string }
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

const GENERIC_OUTCOME_REASON_RE = /^run outcome is (?:failed|blocked)$/i;
const NODE_ID_MAX_CHARS = 128;

function sanitizeSingleLine(
	text: string,
	maxChars: number,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher,
): { text: string; truncated: boolean } {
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
	matcher: ArtifactRedactionMatcher,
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

function renderCausesSection(
	rawCauses: readonly CauseRef[] | undefined,
	budgets: RenderBudgets,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher,
): { lines: string[]; truncated: boolean } {
	if (!rawCauses?.length) return { lines: [], truncated: false };
	const lines = ["  Causes:"];
	const kept = rawCauses.slice(0, budgets.maxCauses);
	let truncated = rawCauses.length > kept.length;
	for (const cause of kept) {
		const cNodeId = sanitizeSingleLine(cause.node_id, NODE_ID_MAX_CHARS, blockedPaths, matcher);
		const cState = sanitizeSingleLine(cause.state, 64, blockedPaths, matcher);
		const cReason = sanitizeSingleLine(cause.reason, budgets.causeMaxChars, blockedPaths, matcher);
		if (cNodeId.truncated || cState.truncated || cReason.truncated) truncated = true;
		let checkSuffix = "";
		if (cause.check) {
			const cCheckName = sanitizeSingleLine(cause.check.name, NODE_ID_MAX_CHARS, blockedPaths, matcher);
			const cCheckEv = sanitizeSingleLine(cause.check.evidence, 64, blockedPaths, matcher);
			if (cCheckName.truncated || cCheckEv.truncated) truncated = true;
			checkSuffix = ` [check ${cCheckName.text}: ${cCheckEv.text}]`;
		}
		lines.push(`  - ${cNodeId.text} (${cState.text}): ${cReason.text}${checkSuffix}`);
	}
	const omitted = rawCauses.length - kept.length;
	if (omitted > 0) {
		lines.push(`  - … [truncated, ${omitted} cause${omitted === 1 ? "" : "s"} omitted]`);
	}
	return { lines, truncated };
}

function buildRunArtifactMatcher(
	nodeOrder: readonly string[],
	resolved: Pick<ResolvedRunObservations, "manifest" | "roster" | "runBlockedPaths" | "observations" | "contexts">,
): ArtifactRedactionMatcher {
	const { manifest, roster, runBlockedPaths, observations, contexts } = resolved;
	const byInstance = new Map(manifest.pane_manifest.map(entry => [entry.instance_id, entry.node_id]));
	const exact = new Set<string>();
	const lower = new Set<string>();
	for (const nodeId of nodeOrder) {
		const latestObs = observations.get(nodeId);
		if (!latestObs) continue;
		const launched = roster.get(nodeId);
		const context = contexts.get(nodeId);
		let attemptObsList: readonly ResolvedNodeObservation[] = [latestObs];
		if (launched && context && context.latestAttemptNum > 1) {
			try {
				attemptObsList = resolveNodeAttempts(
					manifest,
					launched,
					byInstance,
					runBlockedPaths,
					latestObs,
					context.latestAttemptNum,
					{ resolved: true, context },
				).attempts;
			} catch {
				// Skip unreadable earlier attempts rather than blocking the restart.
				attemptObsList = [latestObs];
			}
		}
		for (const attObs of attemptObsList) {
			if (attObs.corrupt_or_unverified || !attObs.has_result) continue;
			const artifacts = attObs.result_record?.result.artifacts;
			if (!artifacts?.length) continue;
			// Compile each artifact individually and merge into one matcher so neither the
			// 20-artifact per-list cap (even within one node) nor the 512-token cap in
			// `collectArtifactPathTokens` can drop any artifact path from the report.
			for (const artifact of artifacts) {
				const compiled = compileArtifactRedactionMatcher(collectArtifactPathTokens([artifact], manifest.project_cwd));
				for (const token of compiled.exact) exact.add(token);
				for (const token of compiled.lower) lower.add(token);
			}
		}
	}
	return { exact, lower };
}

function nodePriority(obs: ResolvedNodeObservation): number {
	if (obs.attempt_status === "failed") return 0;
	if (obs.attempt_status === "blocked") return 1;
	if (obs.attempt_status === "partial") return 2;
	return 3;
}

function renderNodeStateLine(
	nodeId: string,
	obs: ResolvedNodeObservation,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher,
): { text: string; truncated: boolean } {
	const safeNode = sanitizeSingleLine(nodeId, NODE_ID_MAX_CHARS, blockedPaths, matcher);
	const statusPart = obs.has_result && obs.result_record
		? `${obs.attempt_status}; reported ${obs.result_record.result.status}`
		: obs.attempt_status;
	return {
		text: `- ${safeNode.text} (${statusPart})`,
		truncated: safeNode.truncated,
	};
}

/** A result envelope on stdout: its fields already are the result, so printing it again would only repeat them. */
function isResultEnvelope(stdout: string): boolean {
	try {
		const value = JSON.parse(stdout) as { summary?: unknown; status?: unknown };
		return typeof value?.summary === "string" || typeof value?.status === "string";
	} catch {
		return false;
	}
}

/** The end of a failed command's stdout, where test runners put their failures. */
function stdoutTail(
	stdout: string,
	maxChars: number,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher,
): { text: string; truncated: boolean } {
	const points = Array.from(sanitizeSingleLine(trimClippedExcerptPartialPath(stdout), 8192, blockedPaths, matcher).text);
	if (points.length <= maxChars) return { text: points.join(""), truncated: false };
	return { text: `…${points.slice(1 - maxChars).join("")}`, truncated: true };
}

function renderNodeBlock(
	nodeId: string,
	obs: ResolvedNodeObservation,
	budgets: RenderBudgets,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher,
): { text: string; truncated: boolean } {
	const safeNode = sanitizeSingleLine(nodeId, NODE_ID_MAX_CHARS, blockedPaths, matcher);
	let truncated = safeNode.truncated;
	const lines: string[] = [];
	if (obs.has_result && obs.result_record) {
		const res = obs.result_record.result;
		const summaryClean = sanitizeSingleLine(res.summary, budgets.summaryMaxChars, blockedPaths, matcher);
		if (summaryClean.truncated) truncated = true;
		lines.push(`- ${safeNode.text} (${obs.attempt_status}; reported ${res.status}): ${summaryClean.text}`);
		const warnings = renderListSection("Warnings", res.warnings, budgets, blockedPaths, matcher);
		if (warnings.truncated) truncated = true;
		lines.push(...warnings.lines);
		const nextSteps = renderListSection("Next steps", res.next_steps, budgets, blockedPaths, matcher);
		if (nextSteps.truncated) truncated = true;
		lines.push(...nextSteps.lines);
	} else if (obs.has_disposition && obs.disposition_record) {
		const disp = obs.disposition_record;
		const dispReason = sanitizeSingleLine(
			disp.reason || `Recorded disposition: ${disp.state}.`,
			budgets.causeMaxChars,
			blockedPaths,
			matcher,
		);
		if (dispReason.truncated) truncated = true;
		lines.push(`- ${safeNode.text} (${obs.attempt_status}): ${dispReason.text}`);
		const causes = renderCausesSection(obs.raw_causes ?? obs.causes, budgets, blockedPaths, matcher);
		if (causes.truncated) truncated = true;
		lines.push(...causes.lines);
	} else if (obs.upstream_closed) {
		const dispReason = sanitizeSingleLine(
			obs.raw_reason || obs.reason || "Blocked by upstream review closure.",
			budgets.causeMaxChars,
			blockedPaths,
			matcher,
		);
		if (dispReason.truncated) truncated = true;
		lines.push(`- ${safeNode.text} (${obs.attempt_status}): ${dispReason.text}`);
		const causes = renderCausesSection(obs.raw_causes ?? obs.causes, budgets, blockedPaths, matcher);
		if (causes.truncated) truncated = true;
		lines.push(...causes.lines);
	} else if (obs.attempt_status === "cancelled") {
		const cancelReason = sanitizeSingleLine(obs.cancel_reason || "Cancelled.", budgets.causeMaxChars, blockedPaths, matcher);
		if (cancelReason.truncated) truncated = true;
		lines.push(`- ${safeNode.text} (cancelled): ${cancelReason.text}`);
	} else if (obs.error_source) {
		const errClean = sanitizeSingleLine(
			obs.error_message || obs.evidence_problem || "Execution error without a recorded result.",
			budgets.causeMaxChars,
			blockedPaths,
			matcher,
		);
		if (errClean.truncated) truncated = true;
		lines.push(`- ${safeNode.text} (${obs.attempt_status}): ${errClean.text}`);
	} else {
		lines.push(`- ${safeNode.text} (${obs.attempt_status})`);
	}
	const failure = nodeFailureSummary(obs, blockedPaths, matcher);
	if (failure) {
		const command = obs.result_record?.result.command_evidence ?? obs.disposition_record?.command_evidence;
		const { commandError, stderr } = projectRunnerFailure(command, undefined, blockedPaths, matcher);
		for (const [label, value] of [["Command error", commandError], ["Stderr", stderr], ["Provider error", failure.provider_error], ["Last response", failure.last_response], ["Delegate error", failure.error_class]] as const) {
			if (!value) continue;
			const excerpt = sanitizeSingleLine(value, budgets.causeMaxChars, blockedPaths, matcher);
			lines.push(`  ${label}: ${excerpt.text}`);
			truncated ||= excerpt.truncated;
		}
		const stdout = command?.stdout_excerpt;
		if (stdout && stdout !== command.stderr_excerpt && !isResultEnvelope(stdout)) {
			const excerpt = stdoutTail(stdout, budgets.causeMaxChars, blockedPaths, matcher);
			if (excerpt.text) lines.push(`  Stdout: ${excerpt.text}`);
			truncated ||= excerpt.truncated;
		}
	}
	return { text: lines.join("\n"), truncated };
}

function renderNodeSummaryOnlyLine(
	nodeId: string,
	obs: ResolvedNodeObservation,
	maxChars: number,
	blockedPaths: readonly string[],
	matcher: ArtifactRedactionMatcher,
): { text: string; truncated: boolean } {
	const stateLine = renderNodeStateLine(nodeId, obs, blockedPaths, matcher);
	let raw = "";
	if (obs.has_result && obs.result_record) raw = obs.result_record.result.summary;
	else if (obs.has_disposition && obs.disposition_record) raw = obs.disposition_record.reason || `Recorded disposition: ${obs.disposition_record.state}.`;
	else if (obs.upstream_closed) raw = obs.raw_reason || obs.reason || "Blocked by upstream review closure.";
	else if (obs.error_source) raw = nodeFailureSummary(obs, blockedPaths, matcher)?.summary || obs.error_message || obs.evidence_problem || "Execution error without a recorded result.";
	else if (obs.attempt_status === "cancelled") raw = obs.cancel_reason || "Cancelled.";
	if (!raw) return stateLine;
	const clean = sanitizeSingleLine(raw, maxChars, blockedPaths, matcher);
	return {
		text: `${stateLine.text}: ${clean.text}`,
		truncated: stateLine.truncated || clean.truncated,
	};
}

function deriveRestartReason(
	outcome: string,
	observedReason: string,
	nodeOrder: readonly string[],
	observations: ReadonlyMap<string, ResolvedNodeObservation>,
): string {
	const trimmed = observedReason.trim();
	if (trimmed && !GENERIC_OUTCOME_REASON_RE.test(trimmed)) return trimmed;
	const preferredStates: string[] = outcome === "blocked"
		? ["blocked", "failed", "partial"]
		: ["failed", "blocked", "partial"];
	for (const wanted of preferredStates) {
		for (const nodeId of nodeOrder) {
			const obs = observations.get(nodeId);
			if (!obs || obs.attempt_status !== wanted) continue;
			if (obs.has_result && obs.result_record?.result.summary) {
				return `${nodeId} ${wanted}: ${obs.result_record.result.summary}`;
			}
			if (obs.has_disposition && obs.disposition_record) {
				const reason = obs.disposition_record.reason || `disposition ${obs.disposition_record.state}`;
				const firstCause = (obs.raw_causes ?? obs.causes)?.[0];
				return firstCause
					? `${nodeId} ${wanted}: ${reason} (cause: ${firstCause.node_id} ${firstCause.state}: ${firstCause.reason})`
					: `${nodeId} ${wanted}: ${reason}`;
			}
			if (obs.upstream_closed) {
				const reason = obs.raw_reason || obs.reason || "blocked by upstream review closure";
				const firstCause = (obs.raw_causes ?? obs.causes)?.[0];
				return firstCause
					? `${nodeId} ${wanted}: ${reason} (cause: ${firstCause.node_id} ${firstCause.state}: ${firstCause.reason})`
					: `${nodeId} ${wanted}: ${reason}`;
			}
			if (obs.error_source) {
				return `${nodeId} ${wanted}: ${obs.error_message || obs.evidence_problem || "execution error without a recorded result"}`;
			}
		}
	}
	return trimmed || `run outcome is ${outcome}`;
}

function renderReportHeader(params: {
	fromTaskId: string;
	fromAttemptId: string;
	restartSeq: number;
	maxRestarts: number;
	outcome: string;
	reason: string;
	reasonMaxChars: number;
	blockedPaths: readonly string[];
	matcher: ArtifactRedactionMatcher;
}): { lines: string[]; truncated: boolean } {
	const reasonClean = sanitizeSingleLine(params.reason, params.reasonMaxChars, params.blockedPaths, params.matcher);
	return {
		lines: [
			`Previous run report (run ${params.fromTaskId}, attempt ${params.fromAttemptId}, restart ${params.restartSeq}/${params.maxRestarts}, outcome: ${params.outcome}):`,
			`Why it restarted: ${reasonClean.text}`,
			"Checkout state: Changes from the previous run were left in the checkout; other work may have changed it since. Do not reset or redo finished work unless needed.",
			"Nodes:",
		],
		truncated: reasonClean.truncated,
	};
}

function renderPrioritizedReport(params: {
	fromTaskId: string;
	fromAttemptId: string;
	restartSeq: number;
	maxRestarts: number;
	outcome: string;
	rawReason: string;
	nodeOrder: readonly string[];
	observations: ReadonlyMap<string, ResolvedNodeObservation>;
	blockedPaths: readonly string[];
	matcher: ArtifactRedactionMatcher;
}): { text: string; truncated: boolean } {
	const { nodeOrder, observations, blockedPaths, matcher } = params;
	const fullHeader = renderReportHeader({
		...params,
		reason: params.rawReason,
		reasonMaxChars: FULL_BUDGETS.reasonMaxChars,
	});
	const fullBlocks = nodeOrder.map(nodeId =>
		renderNodeBlock(nodeId, observations.get(nodeId)!, FULL_BUDGETS, blockedPaths, matcher),
	);
	const fullText = [...fullHeader.lines, ...fullBlocks.map(b => b.text)].join("\n");
	if (Buffer.byteLength(fullText, "utf8") <= PREVIOUS_RUN_REPORT_MAX_BYTES) {
		return { text: fullText, truncated: fullHeader.truncated || fullBlocks.some(b => b.truncated) };
	}

	const compactHeader = renderReportHeader({
		...params,
		reason: params.rawReason,
		reasonMaxChars: COMPACT_BUDGETS.reasonMaxChars,
	});
	const compactBlocks = nodeOrder.map(nodeId =>
		renderNodeBlock(nodeId, observations.get(nodeId)!, COMPACT_BUDGETS, blockedPaths, matcher),
	);
	const compactText = [...compactHeader.lines, ...compactBlocks.map(b => b.text)].join("\n");
	if (Buffer.byteLength(compactText, "utf8") <= PREVIOUS_RUN_REPORT_MAX_BYTES) {
		return { text: compactText, truncated: true };
	}

	// Reserve one state line for every node, then spend the remaining budget on
	// failed, blocked, and partial nodes first before any other node details.
	const rendered = nodeOrder.map(nodeId =>
		renderNodeStateLine(nodeId, observations.get(nodeId)!, blockedPaths, matcher).text,
	);
	const footerReserve = "\n… [truncated, previous run report capped at 8192 bytes; details omitted for lower-priority nodes]";
	const headerText = compactHeader.lines.join("\n");
	const baseBytes = () =>
		Buffer.byteLength(headerText, "utf8")
		+ 1
		+ Buffer.byteLength(rendered.join("\n"), "utf8")
		+ Buffer.byteLength(footerReserve, "utf8");

	if (baseBytes() > PREVIOUS_RUN_REPORT_MAX_BYTES) {
		// Extreme case (e.g. hundreds of nodes): keep the header + prioritized state lines
		// and cut cleanly on a UTF-8 character boundary.
		const prioritized = nodeOrder
			.map((nodeId, idx) => ({ idx, priority: nodePriority(observations.get(nodeId)!), text: rendered[idx]! }))
			.sort((a, b) => a.priority - b.priority || a.idx - b.idx);
		const fallback = [headerText, ...prioritized.map(item => item.text)].join("\n");
		return truncatePreviousRunReport(fallback, PREVIOUS_RUN_REPORT_MAX_BYTES);
	}

	const indicesByPriority = nodeOrder
		.map((nodeId, idx) => ({ idx, priority: nodePriority(observations.get(nodeId)!) }))
		.sort((a, b) => a.priority - b.priority || a.idx - b.idx)
		.map(item => item.idx);

	for (const idx of indicesByPriority) {
		const nodeId = nodeOrder[idx]!;
		const obs = observations.get(nodeId)!;
		const previous = rendered[idx]!;
		const candidate = compactBlocks[idx]!.text;
		rendered[idx] = candidate;
		if (baseBytes() <= PREVIOUS_RUN_REPORT_MAX_BYTES) continue;
		const summaryCandidate = renderNodeSummaryOnlyLine(nodeId, obs, COMPACT_BUDGETS.summaryMaxChars, blockedPaths, matcher).text;
		rendered[idx] = summaryCandidate;
		if (baseBytes() <= PREVIOUS_RUN_REPORT_MAX_BYTES) continue;
		rendered[idx] = previous;
	}

	const finalText = `${headerText}\n${rendered.join("\n")}${footerReserve}`;
	return { text: finalText, truncated: true };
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
			{ enforceNodeRecordSizeLimit: true, skipLoopResultPrecheck: true },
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

		const matcher = buildRunArtifactMatcher(nodeOrder, resolved);
		const rawReason = deriveRestartReason(outcome, observedReason, nodeOrder, resolved.observations);
		const scrubbedReason = sanitizeSingleLine(rawReason, FULL_BUDGETS.reasonMaxChars, resolved.runBlockedPaths, matcher).text || `run outcome is ${outcome}`;
		const rendered = renderPrioritizedReport({
			fromTaskId,
			fromAttemptId,
			restartSeq,
			maxRestarts,
			outcome,
			rawReason,
			nodeOrder,
			observations: resolved.observations,
			blockedPaths: resolved.runBlockedPaths,
			matcher,
		});
		return {
			ok: true,
			reason: scrubbedReason,
			report: {
				restart_id: restartId,
				restart_seq: restartSeq,
				max_restarts: maxRestarts,
				from_attempt_id: fromAttemptId,
				from_task_id: fromTaskId,
				outcome,
				truncated: rendered.truncated,
				report_text: rendered.text,
				report_digest: previousRunReportDigest(rendered.text),
			},
		};
	} catch (error) {
		const msg = error instanceof SyntaxError ? "malformed JSON in previous run evidence" : errorMessage(error);
		return { ok: false, reason: unreadableReason(msg, baseBlockedPaths) };
	}
}

/** Shared fallback builder for a legacy `factory_restarts` row with no saved `factory_restart_reports` row. */
export function buildPreviousRunReportForRestart(params: {
	restart: StoredRestart;
	fromTaskId: string;
	boundVersion: string;
	canonicalCheckout: string;
	factoryDbPath: string;
	coordDbPath: string;
	definition: Definition;
}): BuildPreviousRunReportResult {
	const { restart } = params;
	return buildPreviousRunReport({
		factoryId: restart.factory_id,
		inputId: restart.input_id,
		fromAttemptId: restart.from_attempt_id,
		fromTaskId: params.fromTaskId,
		boundVersion: params.boundVersion,
		canonicalCheckout: params.canonicalCheckout,
		factoryDbPath: params.factoryDbPath,
		coordDbPath: params.coordDbPath,
		definition: params.definition,
		restartId: restart.restart_id,
		restartSeq: restart.restart_seq,
		maxRestarts: restart.max_restarts,
		outcome: restartTriggerOutcome(restart.trigger),
		observedReason: restart.reason,
	});
}

export function extractRestartObservedReason(observed: SettlementObservations): string {
	return observed.attention[0] ?? observed.execution_settlement.reason;
}

export type ResolvedRestartReport =
	| { kind: "none" }
	| { kind: "ok"; restart: StoredRestart; report: PreviousRunReport }
	| { kind: "unavailable"; restart: StoredRestart; reason: string; unavailableReport: PreviousRunReport };

/**
 * Resolve a lookup result from `lookupRestartReportForAttemptLaunch` into either a validated
 * saved/fallback `PreviousRunReport` or a scrubbed unavailable-report notice (used by human-confirmed
 * manual `/factory retry` and read-only `/factory inspect`). Automatic restart callers reject
 * `kind: "unavailable"`.
 */
export function resolveRestartReportLookup(params: {
	lookup: RestartReportLookup;
	definition: Definition | undefined;
	boundVersion: string;
	canonicalCheckout: string;
	factoryDbPath: string;
	coordDbPath: string;
}): ResolvedRestartReport {
	const { lookup, definition, boundVersion, canonicalCheckout, factoryDbPath, coordDbPath } = params;
	if (lookup.kind === "none") return { kind: "none" };
	if (lookup.kind === "ok") return { kind: "ok", restart: lookup.restart, report: lookup.report };

	const blockedPaths = [factoryDbPath, coordDbPath, canonicalCheckout, homedir(), tmpdir()];
	const makeUnavailable = (rawReason: string): ResolvedRestartReport => {
		const cleanReason = sanitizeOperatorText(rawReason, 320, blockedPaths);
		return {
			kind: "unavailable",
			restart: lookup.restart,
			reason: cleanReason,
			unavailableReport: buildUnavailablePreviousRunReport({
				restart_id: lookup.restart.restart_id,
				restart_seq: lookup.restart.restart_seq,
				max_restarts: lookup.restart.max_restarts,
				from_attempt_id: lookup.restart.from_attempt_id,
				from_task_id: lookup.fromTaskId ?? "unknown",
				outcome: restartTriggerOutcome(lookup.restart.trigger),
				reason: cleanReason,
			}),
		};
	};

	if (lookup.kind === "corrupt_saved") {
		return makeUnavailable(lookup.reason);
	}
	if (!definition) {
		return makeUnavailable(`bound definition ${boundVersion} is unavailable to rebuild previous run report`);
	}
	if (!lookup.fromTaskId) {
		return makeUnavailable(`source attempt ${lookup.restart.from_attempt_id} is missing`);
	}
	const built = buildPreviousRunReportForRestart({
		restart: lookup.restart,
		fromTaskId: lookup.fromTaskId,
		boundVersion,
		canonicalCheckout,
		factoryDbPath,
		coordDbPath,
		definition,
	});
	if (!built.ok) {
		return makeUnavailable(built.reason);
	}
	return { kind: "ok", restart: lookup.restart, report: built.report };
}
