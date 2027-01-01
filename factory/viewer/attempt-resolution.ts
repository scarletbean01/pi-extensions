import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { projectFailureTrace, type FailureTrace } from "../../bootstrap/failure-trace.ts";
import type { Inspection, ReleasedFactoryRun } from "../operations.ts";
import {
	cancelPath,
	outcomeClaimPath,
	readCancelRecordSafe,
	readOutcomeClaimSafe,
	readRunCancelRecordSafe,
	runCancelPath,
	type ProgressSnapshot,
} from "../../bootstrap/cancellation.ts";
import { verifyBoundReviewPlan } from "../../bootstrap/factory-requests.ts";
import {
	currentAttempt,
	describeHandoff,
	handoffClaimPath,
	handoffOfferPath,
	handoffRecoveryPath,
	handoffRejectionsPath,
} from "../../bootstrap/handoff.ts";
import { readSafeLadderAttempts } from "../../bootstrap/ladder-exhaustion.ts";
import { readLadderFinal, resolveLadderAttemptRecord } from "../../bootstrap/ladder-speaker.ts";
import {
	buildLadderReportHistory,
	appendFallbackToLadderHistory,
	slotForNextAttempt,
	type LadderAttemptOutcome,
	type ReportLadderAttempt,
	type ReportLadderHistory,
	type SkippedLadderRung,
} from "../../bootstrap/model-ladder.ts";
import { readNodeSuccessions, type SuccessionPhase } from "../../bootstrap/succession-store.ts";
import {
	decideAdmission,
	deriveEdgeState,
	effectiveDependencyPolicy,
	executionFromResult,
	type CauseRef,
	type DependencyPolicy,
	type EdgeState,
	type EvidenceStatus,
	type ExecutionState,
} from "../../bootstrap/outcomes.ts";
import { failFastPath, readFailFast } from "../../bootstrap/ownership.ts";
import {
	attemptKey,
	attemptNumber,
	blockedReviewForwardEdge,
	escalationPath,
	fallbackAttemptNumber,
	fallbackMaxReviewAttempt,
	finalizePath,
	finalizedReviewRejection,
	isFallbackInstance,
	lastFallbackAttemptNumber,
	readEscalation,
	readFinalization,
	reviewLoopFor,
	type ReviewLoop,
} from "../../bootstrap/review-loop.ts";
import {
	assertNoSymlinkPath,
	dispositionPath,
	expectationFor,
	inboundEdgesOf,
	parseCompletion,
	parseDisposition,
	parseWorkerReady,
	pathEntryExists,
	processAlive,
	readRegularJsonNoSymlink,
	readyPath,
	resultPath,
	type AgentLaunch,
	type BootstrapManifest,
	type CommandEvidence,
	type CompletionExpectation,
	type Disposition,
	type WorkerCompletion,
} from "../../bootstrap/session-store.ts";
import {
	collectArtifactPathTokens,
	compileArtifactRedactionMatcher,
	sanitizeOperatorText,
	sanitizeOutputText as sanitizeOutputTextHelper,
	type ArtifactRedactionMatcher,
} from "./sanitize.ts";

export const MAX_EVIDENCE_FILE_BYTES = 1024 * 1024;

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SIGNAL_RE = /^SIG[A-Z0-9]{1,32}$/;
const EVIDENCE_STATUSES = new Set<EvidenceStatus>(["passing", "missing", "unverified", "stale", "failed"]);

export function validateIsoTimestamp(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 64 || !ISO_TIMESTAMP_RE.test(value)) {
		return undefined;
	}
	return Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function validateExecutionState(value: unknown): ExecutionState {
	return typeof value === "string" && Object.hasOwn(STATUS_TEXT, value)
		? (value as ExecutionState)
		: "needs_attention";
}

export function validateEvidenceStatus(value: unknown): EvidenceStatus {
	return typeof value === "string" && EVIDENCE_STATUSES.has(value as EvidenceStatus)
		? (value as EvidenceStatus)
		: "unverified";
}

export function sanitizeCommandSignal(
	signal: unknown,
	blockedPaths: readonly string[],
	mode: "operator" | "output",
	extraRedactedTokens: readonly string[] | ArtifactRedactionMatcher = [],
): string | null {
	if (signal === null || signal === undefined) return null;
	const raw = typeof signal === "string" ? signal : "";
	if (!raw) return null;
	if (raw.length <= 35 && SIGNAL_RE.test(raw)) return raw;
	return mode === "output"
		? sanitizeOutputTextHelper(raw, 128, blockedPaths, extraRedactedTokens)
		: sanitizeOperatorText(raw, 128, blockedPaths, extraRedactedTokens);
}

export const STATUS_TEXT: Record<ExecutionState, string> = {
	pending: "Pending",
	waiting: "Waiting",
	running: "Running",
	succeeded: "Succeeded",
	partial: "Partial",
	failed: "Failed",
	blocked: "Blocked",
	skipped: "Skipped",
	cancelled: "Cancelled",
	needs_attention: "Uncertain",
};

export interface ProjectedCause {
	node_id: string;
	state: ExecutionState;
	reason: string;
	check?: { name: string; evidence: EvidenceStatus };
}

export function assertPathInsideDir(dir: string, targetPath: string, label: string): void {
	const rel = relative(resolve(dir), resolve(targetPath));
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Refusing ${label} outside session directory`);
	}
}

export function assertRegularDirNoSymlink(dir: string, label: string): void {
	assertNoSymlinkPath(dir);
	if (!pathEntryExists(dir)) {
		throw new Error(`Missing ${label}`);
	}
	const st = lstatSync(dir);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`Refusing non-directory ${label}`);
	}
}

/** Verify an existing path is a regular, non-symlink, size-bounded file using O_NONBLOCK | O_NOFOLLOW. */
export function assertRegularFileIfExists(path: string, label: string, maxBytes = MAX_EVIDENCE_FILE_BYTES): boolean {
	if (!pathEntryExists(path)) return false;
	assertNoSymlinkPath(path);
	const st = lstatSync(path);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`Refusing non-regular ${label}`);
	}
	if (st.size > maxBytes) {
		throw new Error(`Refusing oversized ${label}`);
	}
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const fst = fstatSync(fd);
		if (!fst.isFile()) {
			throw new Error(`Refusing non-regular ${label}`);
		}
		if (fst.size > maxBytes) {
			throw new Error(`Refusing oversized ${label}`);
		}
	} finally {
		closeSync(fd);
	}
	return true;
}

class SharedEvidenceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SharedEvidenceError";
	}
}

function formatDamageDetail(error: unknown, blockedPaths: readonly string[]): string {
	const raw = error instanceof Error ? error.message : String(error);
	const sanitized = sanitizeOperatorText(raw, 240, blockedPaths);
	return sanitized || "Evidence record could not be read or verified.";
}

function readAttemptErrorFile(
	dir: string,
	key: string,
	actorInstanceId: string,
	reviewPlan: BootstrapManifest["review_plan"],
	targetAttemptNum: number,
	recordMaxBytes: number,
): { exists: false } | ({ exists: true; error_message?: string } & FailureTrace) {
	const scopedErrorFile = join(dir, `${key}.error.json`);
	const errorFile = reviewPlan && !pathEntryExists(scopedErrorFile) && targetAttemptNum === 1
		? join(dir, `${actorInstanceId}.error.json`)
		: scopedErrorFile;
	assertPathInsideDir(dir, errorFile, "node error");
	if (!pathEntryExists(errorFile)) return { exists: false };
	const errRead = readBoundedRegularJsonIfExists<{ error?: unknown } & FailureTrace>(dir, errorFile, "node error", recordMaxBytes);
	const rawErrorMsg = errRead.exists && typeof errRead.value?.error === "string" && errRead.value.error.trim()
		? errRead.value.error
		: undefined;
	return { exists: true, ...(rawErrorMsg ? { error_message: rawErrorMsg } : {}), ...projectFailureTrace(errRead.exists ? errRead.value : undefined, [dir]) };
}

function readSupplementalAttemptError(
	dir: string,
	key: string,
	actorInstanceId: string,
	reviewPlan: BootstrapManifest["review_plan"],
	targetAttemptNum: number,
	recordMaxBytes: number,
	isLatest: boolean,
	launchError: string | undefined,
): ({ error_message: string; error_source: "file" | "launch" } & FailureTrace) | undefined {
	try {
		const fileErr = readAttemptErrorFile(dir, key, actorInstanceId, reviewPlan, targetAttemptNum, recordMaxBytes);
		if (fileErr.exists && fileErr.error_message) {
			return { error_message: fileErr.error_message, error_source: "file", ...projectFailureTrace(fileErr, [dir]) };
		}
	} catch {
		// Never let an unreadable supplemental error file invalidate a verified disposition.
	}
	if (isLatest && typeof launchError === "string" && launchError.trim()) {
		return { error_message: launchError, error_source: "launch" };
	}
	return undefined;
}

export function readBoundedRegularJsonIfExists<T>(
	dir: string,
	filePath: string,
	label: string,
	maxBytes = MAX_EVIDENCE_FILE_BYTES,
): { exists: false } | { exists: true; value: T } {
	assertPathInsideDir(dir, filePath, label);
	if (!pathEntryExists(filePath)) return { exists: false };
	assertNoSymlinkPath(filePath);
	const st = lstatSync(filePath);
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`Refusing non-regular ${label}`);
	}
	if (st.size > maxBytes) {
		throw new Error(`Refusing oversized ${label}`);
	}
	const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const fst = fstatSync(fd);
		if (!fst.isFile()) {
			throw new Error(`Refusing non-regular ${label}`);
		}
		if (fst.size > maxBytes) {
			throw new Error(`Refusing oversized ${label}`);
		}
		const text = readFileSync(fd, "utf8");
		try {
			return { exists: true, value: JSON.parse(text) as T };
		} catch (error) {
			throw new Error(`malformed ${label}: ${error instanceof Error ? error.message : String(error)}`);
		}
	} finally {
		closeSync(fd);
	}
}

export function projectCommandOutcome(ev: CommandEvidence | undefined, blockedPaths: readonly string[] = []) {
	if (!ev) return undefined;
	return {
		exit_code: ev.exit_code,
		signal: sanitizeCommandSignal(ev.signal, blockedPaths, "operator"),
		duration_ms: ev.duration_ms,
	};
}

export function projectCauses(causes: CauseRef[] | undefined, blockedPaths?: readonly string[]): ProjectedCause[] | undefined {
	if (!Array.isArray(causes) || causes.length === 0) return undefined;
	const projected: ProjectedCause[] = [];
	for (const cause of causes) {
		if (!cause || typeof cause !== "object") continue;
		const rawNodeId = typeof cause.node_id === "string" ? cause.node_id : "";
		const rawReason = typeof cause.reason === "string" ? cause.reason : "";
		const rawCheck = cause.check && typeof cause.check === "object" ? cause.check : undefined;
		const rawCheckName = rawCheck && typeof rawCheck.name === "string" ? rawCheck.name : "";
		projected.push({
			node_id: blockedPaths ? sanitizeOperatorText(rawNodeId, 128, blockedPaths) : rawNodeId,
			state: validateExecutionState(cause.state),
			reason: blockedPaths ? sanitizeOperatorText(rawReason, 1000, blockedPaths) : rawReason,
			...(rawCheck
				? {
					check: {
						name: blockedPaths ? sanitizeOperatorText(rawCheckName, 500, blockedPaths) : rawCheckName,
						evidence: validateEvidenceStatus(rawCheck.evidence),
					},
				}
				: {}),
		});
	}
	return projected.length > 0 ? projected : undefined;
}

export function assertRunEvidenceConsistent(inspection: Inspection, releases: ReleasedFactoryRun[]) {
	const { factory, attempts, capacity, head_status } = inspection;
	const anyActiveAuthorized = attempts.filter(a => !a.historical && a.release_authorized);
	const active = anyActiveAuthorized.filter(a => a.state === "released");
	const badHistoricalReleased = attempts.some(
		a => ((a.state === "settled" || a.state === "cleared") && (!a.release_authorized || !a.settlement || Boolean(a.uncertainty?.length)))
			|| (a.state === "proven_not_released" && a.release_authorized),
	);
	const contradictoryHistoricalReleased = attempts.some(
		a => a.historical && a.release_authorized && a.state === "released",
	);
	const hasCurrentAttempt = attempts.some(a => !a.historical);
	const headExplainsFactoryHold = head_status.blocking_kind === "factory_held" || head_status.without_control_fence?.blocking_kind === "factory_held";
	const contradictoryFactoryHold = capacity.factory_slot === "held" && !hasCurrentAttempt && !headExplainsFactoryHold;
	const hasUncertainty = Boolean(
		inspection.uncertainty.length ||
		inspection.current_error ||
		inspection.control_error ||
		head_status.blocking_kind === "uncertain" ||
		capacity.factory_slot === "uncertain" ||
		capacity.checkout_slot === "uncertain" ||
		badHistoricalReleased ||
		contradictoryHistoricalReleased ||
		contradictoryFactoryHold,
	);

	if (inspection.deleted) {
		if (anyActiveAuthorized.length || releases.length || hasUncertainty || capacity.factory_slot === "held") {
			return { state: "uncertain" as const };
		}
		return { state: "no_displayed_run" as const };
	}
	if (anyActiveAuthorized.length || releases.length) {
		if (
			anyActiveAuthorized.length !== 1 ||
			active.length !== 1 ||
			releases.length !== 1 ||
			Boolean(active[0].uncertainty?.length) ||
			active[0].attempt_id !== releases[0].attempt_id ||
			active[0].bound_version !== releases[0].bound_version ||
			active[0].task_id !== releases[0].manifest.task_id ||
			releases[0].manifest.factory_managed?.factory_id !== factory.factory_id ||
			releases[0].manifest.factory_managed?.attempt_id !== active[0].attempt_id ||
			capacity.factory_slot !== "held" ||
			capacity.checkout_slot !== "held"
		) {
			return { state: "uncertain" as const };
		}
		return { state: "released" as const, release: releases[0] };
	}
	if (hasUncertainty) {
		return { state: "uncertain" as const };
	}
	return { state: "no_displayed_run" as const };
}

export function verifyReleaseMatchesDefinition(factoryId: string, release: ReleasedFactoryRun): Map<string, AgentLaunch> {
	const { definition, manifest, bound_version } = release;
	if (manifest.factory_managed?.factory_id !== factoryId || manifest.factory_managed?.bound_version !== bound_version) {
		throw new Error("Run factory binding does not match the selected factory release");
	}
	if (manifest.topology !== definition.topology || manifest.pane_manifest.length !== definition.agents.length) {
		throw new Error("Run topology differs from the retained version");
	}
	const roster = new Map(manifest.pane_manifest.map(entry => [entry.node_id, entry]));
	const byInstance = new Map(manifest.pane_manifest.map(entry => [entry.instance_id, entry.node_id]));
	if (roster.size !== definition.agents.length || byInstance.size !== definition.agents.length) {
		throw new Error("Run roster contains duplicate node or instance identifiers");
	}
	verifyBoundReviewPlan(definition, manifest.review_plan, manifest.pane_manifest);
	for (const entry of definition.agents) {
		const node = entry.node;
		const launched = roster.get(node.node_id);
		const inbound = inboundEdgesOf(node);
		if (!launched || (launched.kind ?? "agent") !== (node.kind ?? "agent") ||
			JSON.stringify(inboundEdgesOf(launched).map(id => byInstance.get(id))) !== JSON.stringify(inbound)) {
			throw new Error("Run roster differs from the retained version");
		}
	}
	return roster;
}

function assertSafeAttemptKey(attemptId: string, label: string): void {
	if (!/^[A-Za-z0-9_.-]+$/.test(attemptId) || attemptId.includes("..")) {
		throw new Error(`Refusing unsafe ${label} key`);
	}
}

function verifyRegularHandoffFiles(
	dir: string,
	destKey: string,
	destInstance: string,
	sourceInstance: string,
	sourceKey: string,
	sourceId?: string,
	resultMaxBytes: number = MAX_EVIDENCE_FILE_BYTES,
) {
	assertRegularFileIfExists(handoffOfferPath(dir, destKey, sourceId), "handoff offer");
	const edgeClaimPath = handoffClaimPath(dir, destKey, sourceId);
	const hasEdgeClaim = assertRegularFileIfExists(edgeClaimPath, "handoff claim");
	const joinClaimPath = sourceId ? handoffClaimPath(dir, destKey) : undefined;
	const hasJoinClaim = joinClaimPath ? assertRegularFileIfExists(joinClaimPath, "join handoff claim") : false;
	assertRegularFileIfExists(handoffRejectionsPath(dir, destKey, sourceId), "handoff rejections");
	assertRegularFileIfExists(handoffRecoveryPath(dir, destKey, sourceId), "handoff recovery");
	assertRegularFileIfExists(resultPath(dir, sourceInstance), "source result", resultMaxBytes);
	if (sourceKey !== sourceInstance) {
		assertRegularFileIfExists(resultPath(dir, sourceKey), "source result", resultMaxBytes);
	}
	if (destKey !== destInstance) {
		if (hasEdgeClaim) {
			const claim = readRegularJsonNoSymlink<{ source?: { attempt_id?: unknown } }>(edgeClaimPath, "handoff claim");
			const attempt = claim?.source?.attempt_id;
			if (typeof attempt === "string" && attempt.length > 0) {
				assertSafeAttemptKey(attempt, "source result");
				assertRegularFileIfExists(resultPath(dir, attempt), "source result", resultMaxBytes);
			}
		}
		if (hasJoinClaim && joinClaimPath) {
			const joinClaim = readRegularJsonNoSymlink<{ sources?: Array<{ instance_id?: unknown; attempt_id?: unknown }> }>(joinClaimPath, "join handoff claim");
			const joinSrc = Array.isArray(joinClaim?.sources)
				? joinClaim.sources.find(s => s && s.instance_id === sourceInstance)
				: undefined;
			const attempt = joinSrc?.attempt_id;
			if (typeof attempt === "string" && attempt.length > 0) {
				assertSafeAttemptKey(attempt, "source result");
				assertRegularFileIfExists(resultPath(dir, attempt), "source result", resultMaxBytes);
			}
		}
	}
}

interface DependencyEdgeObservation {
	from: string;
	to: string;
	kind: "dependency";
	dependency_policy: DependencyPolicy;
	state: EdgeState;
}

export interface ResolvedNodeObservation extends FailureTrace {
	attempt_id?: string;
	attempt_number: number;
	attempt_number_unverified?: boolean;
	max_attempts: number;
	instance_id: string;
	key: string;
	expected?: CompletionExpectation;
	has_result: boolean;
	has_disposition: boolean;
	result_record?: WorkerCompletion;
	disposition_record?: Disposition;
	error_message?: string;
	error_source?: "file" | "launch";
	cancel_reason?: string;
	claim_outcome?: "completed" | "cancelled";
	in_progress?: boolean;
	corrupt_or_unverified?: boolean;
	handoff_error?: boolean;
	/** Internal sanitized detail for corrupt/unreadable/handoff read failures (never copied into public viewer graphs). */
	damage_detail?: string;
	/** Scope of `damage_detail`: `"shared"` when the failing record is run-wide (e.g. `cancel.json` or `fail-fast.json`). */
	damage_scope?: "node" | "shared";
	upstream_closed?: boolean;
	evidence_problem?: string;
	status: ExecutionState;
	status_text: string;
	attempt_status: ExecutionState;
	attempt_status_text: string;
	reason?: string;
	raw_reason?: string;
	causes?: ProjectedCause[];
	raw_causes?: ProjectedCause[];
	parked?: boolean;
	finalized?: boolean;
	last_verdict?: string;
	resource_state: AgentLaunch["status"];
	process_state: "alive" | "exited" | "not_started" | "unknown";
	started_at?: string;
	updated_at?: string;
	completed_at?: string;
	waiting_for_human_since?: string;
	result_status?: "success" | "partial" | "failure";
	summary?: string;
	command?: { exit_code: number | null; signal: string | null; duration_ms: number };
	waiting_on?: string[];
	loop?: ReviewLoop;
	review_rejected_closure?: ReturnType<typeof blockedReviewForwardEdge>;
	source_instance?: string;
	ladder?: ResolvedNodeLadderState;
	ladder_attempt?: ResolvedLadderAttempt;
	ladder_skipped_rungs?: SkippedLadderRung[];
}

export interface ResolvedLadderAttempt extends Omit<ReportLadderAttempt, "outcome"> {
	/** Absent while the attempt is still in progress (no recorded outcome yet). */
	outcome?: LadderAttemptOutcome;
}

export interface ResolvedNodeLadderState {
	model: string;
	thinking?: string;
	rung: number;
	total_rungs: number;
	try_in_rung: number;
	rung_tries: number;
	skipped_rungs?: SkippedLadderRung[];
	fallback_persona?: string;
}

export interface ResolveRunObservationsOptions {
	enforceNodeRecordSizeLimit?: boolean;
	enforceSizeLimitNodeId?: string;
	skipLoopResultPrecheckNodeId?: string;
	skipLoopResultPrecheck?: boolean;
}

interface SharedNodeContext {
	manifest: BootstrapManifest;
	entry: AgentLaunch;
	byInstanceNodeId: ReadonlyMap<string, string>;
	blockedPaths: readonly string[];
	recordMaxBytes: number;
	loop?: ReturnType<typeof reviewLoopFor>;
	maxAttempts: number;
	latestAttemptNum: number;
	latestAttemptId?: string;
	latestSourceInstance?: string;
	finalization?: ReturnType<typeof readFinalization>;
	ladderActor?: { instance_id: string; persona_name?: string; attempt_id: string; key: string; is_fallback?: boolean; phase?: SuccessionPhase };
	actorResourceState?: AgentLaunch["status"];
	fallbackStartAttempt?: number;
	fallbackRootInstanceId?: string;
	ladderState?: ResolvedNodeLadderState;
	ladderHistory?: ReportLadderHistory;
	processState: ResolvedNodeObservation["process_state"];
	readyAlive: boolean;
	runCancelRecord?: ReturnType<typeof readRunCancelRecordSafe>["record"];
	matchingProgress?: ProgressSnapshot;
	startedAt?: string;
	updatedAt?: string;
	waitingForHumanSince?: string;
}

/**
 * Resolve a review loop builder node to its fallback persona's attempt (or fallback ladder's final/active attempt)
 * once an escalation record exists and the fallback has a recorded outcome or ladder-final record.
 * Strictly read-only (no symlinks).
 */
type SafeFallbackSpeaker = {
	instance_id: string;
	fallback_root_instance_id: string;
	persona_name: string;
	attempt_num?: number;
	attempt_id: string;
	key: string;
	is_fallback: true;
	fallback_start_attempt: number;
	phase?: SuccessionPhase;
};

function resolveSafeFallbackSpeakerActor(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	loop: ReviewLoop | undefined,
): SafeFallbackSpeaker | undefined {
	if (!loop || loop.target !== entry.instance_id || !loop.fallback?.instance_id) return undefined;
	const dir = manifest.session_dir;
	const task_id = manifest.task_id;
	const esc = readEscalation(dir, task_id, loop);
	if (!esc) return undefined;
	const fbRoot = esc.fallback_instance_id;
	const fbActive = esc.phase === "launching" || esc.phase === "admitted";
	const hasOutcomeAt = (key: string): boolean => {
		const resP = resultPath(dir, key);
		const dispP = dispositionPath(dir, key);
		assertPathInsideDir(dir, resP, "fallback result");
		assertPathInsideDir(dir, dispP, "fallback disposition");
		return pathEntryExists(resP) || pathEntryExists(dispP);
	};
	if (loop.fallback.model_ladder?.length) {
		const fbEntry: AgentLaunch = {
			...entry,
			instance_id: fbRoot,
			persona_name: esc.fallback_persona,
			attempt_id: `${fbRoot}.${esc.fallback_attempt}`,
			model_ladder: loop.fallback.model_ladder,
		};
		// Pass no finalizedHint so a fallback ladder that has climbed past `esc.fallback_attempt`
		// resolves to its latest active/final successor regardless of the escalation record's phase
		// (which only tracks the fallback's first agent).
		const ladderFb = resolveSafeLadderSpeakerActor(manifest, fbEntry, esc.fallback_attempt, loop, undefined);
		if (ladderFb) {
			return {
				...ladderFb,
				fallback_root_instance_id: fbRoot,
				persona_name: esc.fallback_persona,
				is_fallback: true,
				fallback_start_attempt: esc.fallback_attempt,
				...(ladderFb.phase ? { phase: ladderFb.phase } : {}),
			};
		}
	}
	const maxScan = Math.max(
		lastFallbackAttemptNumber(loop),
		fallbackMaxReviewAttempt(loop, esc),
		esc.fallback_attempt,
	);
	const latestAttNum = manifest.review_plan
		? latestStartedAttemptForInstance(dir, fbRoot, esc.fallback_attempt, maxScan, loop)
		: esc.fallback_attempt;
	const fbAttKey = attemptKey(manifest.review_plan, fbRoot, latestAttNum);
	if (latestAttNum > esc.fallback_attempt || hasOutcomeAt(fbAttKey) || fbActive) {
		return {
			instance_id: fbRoot,
			fallback_root_instance_id: fbRoot,
			persona_name: esc.fallback_persona,
			attempt_num: latestAttNum,
			attempt_id: fbAttKey,
			key: fbAttKey,
			is_fallback: true,
			fallback_start_attempt: esc.fallback_attempt,
			...(fbActive && latestAttNum === esc.fallback_attempt ? { phase: esc.phase as SuccessionPhase } : {}),
		};
	}
	return undefined;
}

/**
 * Find the highest review-loop attempt number started by a replacement instance
 * (strictly read-only, no symlinks). Covers tries after the attempt that launched
 * the replacement, e.g. `strong` starting `.3` after a rejection on `.2`.
 */
function latestStartedAttemptForInstance(
	dir: string,
	instanceId: string,
	startAttempt: number,
	maxScan: number,
	loop: ReviewLoop | undefined,
): number {
	let highest = startAttempt;
	const upper = Math.max(startAttempt, maxScan);
	for (let n = startAttempt + 1; n <= upper; n++) {
		const keyN = `${instanceId}.${n}`;
		const candidates = [
			resultPath(dir, keyN),
			dispositionPath(dir, keyN),
			join(dir, `${keyN}.error.json`),
			outcomeClaimPath(dir, keyN),
			...(loop ? [handoffClaimPath(dir, keyN, loop.reviewer)] : []),
		];
		const exists = candidates.some(p => {
			try {
				assertPathInsideDir(dir, p, "replacement attempt record");
				return pathEntryExists(p);
			} catch {
				return false;
			}
		});
		if (exists) highest = n;
	}
	return highest;
}

/**
 * Resolve a ladder node's active/final speaker identity strictly read-only (no symlinks).
 * Throws if the succession chain or ladder-final record is corrupt, symlinked, or points to a foreign instance.
 */
function resolveSafeLadderSpeakerActor(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	attemptNumHint: number,
	loop?: ReviewLoop,
	finalizedHint?: number,
): { instance_id: string; attempt_num?: number; attempt_id: string; key: string; phase?: SuccessionPhase } | undefined {
	if (!entry.model_ladder?.length) return undefined;
	const dir = manifest.session_dir;
	const task_id = manifest.task_id;
	const hasReviewPlan = Boolean(manifest.review_plan);
	const chain = readNodeSuccessions(dir, task_id, entry.instance_id);
	const final = readLadderFinal(dir, task_id, entry.instance_id);
	if (final) {
		const knownInstance = final.last_instance_id === entry.instance_id
			|| chain.some(rec => rec.successor_instance_id === final.last_instance_id);
		if (!knownInstance) {
			throw new Error(`Ladder final record for ${entry.instance_id} references unknown instance ${final.last_instance_id}`);
		}
		return {
			instance_id: final.last_instance_id,
			attempt_num: final.last_attempt,
			attempt_id: final.last_attempt_id,
			key: final.last_key,
		};
	}
	if (chain.length > 0) {
		const latest = chain[chain.length - 1]!;
		const latestStartAttNum = hasReviewPlan ? attemptNumber(latest.successor_attempt_id) : chain.length + 1;
		if (hasReviewPlan) {
			if (finalizedHint !== undefined && finalizedHint <= latestStartAttNum) {
				const resolved = resolveLadderAttemptRecord(dir, task_id, entry.instance_id, finalizedHint, true);
				if (resolved.instance_id !== entry.instance_id) {
					return {
						instance_id: resolved.instance_id,
						attempt_num: finalizedHint,
						attempt_id: resolved.attempt_id,
						key: resolved.key,
						...(resolved.instance_id === latest.successor_instance_id ? { phase: latest.phase } : {}),
					};
				}
			}
			const fbEsc = loop && loop.fallback?.instance_id && isFallbackInstance(loop, entry.instance_id)
				? readEscalation(dir, task_id, loop)
				: undefined;
			const maxScan = loop
				? Math.max(lastFallbackAttemptNumber(loop), fallbackMaxReviewAttempt(loop, fbEsc), loop.max_revisions + 1, latestStartAttNum)
				: latestStartAttNum;
			const latestAttNum = latestStartedAttemptForInstance(
				dir,
				latest.successor_instance_id,
				Math.max(latestStartAttNum, attemptNumHint),
				maxScan,
				loop,
			);
			const attId = `${latest.successor_instance_id}.${latestAttNum}`;
			return {
				instance_id: latest.successor_instance_id,
				attempt_num: latestAttNum,
				attempt_id: attId,
				key: attId,
				phase: latest.phase,
			};
		}
		return {
			instance_id: latest.successor_instance_id,
			attempt_num: latestStartAttNum,
			attempt_id: latest.successor_attempt_id,
			key: latest.successor_instance_id,
			phase: latest.phase,
		};
	}
	return undefined;
}

/**
 * Resolve one attempt `targetAttemptNum` of a node from shared node context, independently catching
 * file/identity/format errors so one damaged attempt never hides or blocks other attempts.
 */
function computeSafeNodeLadderDisplay(params: {
	manifest: BootstrapManifest;
	entry: AgentLaunch;
	loop: ReviewLoop | undefined;
	fallbackSpeaker: SafeFallbackSpeaker | undefined;
	latestAttemptNum: number;
}): { ladderState?: ResolvedNodeLadderState; ladderHistory?: ReportLadderHistory } {
	const { manifest, entry, loop, fallbackSpeaker, latestAttemptNum } = params;
	const hasBuilderLadder = Boolean(entry.model_ladder?.length);
	const hasFallbackLadder = Boolean(fallbackSpeaker && loop?.fallback?.model_ladder?.length);
	if (!hasBuilderLadder && !hasFallbackLadder) return {};
	const dir = manifest.session_dir;
	const taskId = manifest.task_id;
	const hasFallbackConfig = Boolean(loop && loop.target === entry.instance_id && loop.fallback?.instance_id);
	const inReviewLoop = Boolean(loop && loop.target === entry.instance_id);

	try {
		let history: ReportLadderHistory | undefined;
		let activeLadder = entry.model_ladder;
		let activeFinal: ReturnType<typeof readLadderFinal>;
		let activeAttempts: ReturnType<typeof readSafeLadderAttempts> = [];
		let activePersona: string | undefined;

		if (hasBuilderLadder && entry.model_ladder) {
			const chain = readNodeSuccessions(dir, taskId, entry.instance_id);
			const final = readLadderFinal(dir, taskId, entry.instance_id);
			const bAttempts = readSafeLadderAttempts({
				manifest,
				rootEntry: entry,
				ladder: entry.model_ladder,
				final,
				chain,
				loop,
				startAttempt: 1,
				activeAttemptNum: fallbackSpeaker ? (final?.last_attempt ?? 1) : latestAttemptNum,
			});
			history = buildLadderReportHistory(entry.model_ladder, bAttempts, {
				in_review_loop: inReviewLoop,
				has_persona_fallback: hasFallbackConfig,
			});
			activeFinal = final;
			activeAttempts = bAttempts;
		}

		if (fallbackSpeaker && loop?.fallback?.instance_id) {
			activePersona = fallbackSpeaker.persona_name;
			if (loop.fallback.model_ladder?.length) {
				const fbRootId = fallbackSpeaker.fallback_root_instance_id;
				const fbEntry: AgentLaunch = {
					...entry,
					instance_id: fbRootId,
					persona_name: fallbackSpeaker.persona_name,
					model_ladder: loop.fallback.model_ladder,
				};
				const fbChain = readNodeSuccessions(dir, taskId, fbRootId);
				const fbFinal = readLadderFinal(dir, taskId, fbRootId);
				const fbAttempts = readSafeLadderAttempts({
					manifest,
					rootEntry: fbEntry,
					ladder: loop.fallback.model_ladder,
					final: fbFinal,
					chain: fbChain,
					loop,
					startAttempt: fallbackSpeaker.fallback_start_attempt,
					activeAttemptNum: latestAttemptNum,
				});
				history = history
					? appendFallbackToLadderHistory(history, loop.fallback.model_ladder, fbAttempts, fallbackSpeaker.persona_name)
					: {
						...buildLadderReportHistory(loop.fallback.model_ladder, fbAttempts, {
							in_review_loop: true,
							has_persona_fallback: false,
						}),
						attempts: buildLadderReportHistory(loop.fallback.model_ladder, fbAttempts, {
							in_review_loop: true,
							has_persona_fallback: false,
						}).attempts.map(att => ({ ...att, fallback_persona: fallbackSpeaker.persona_name })),
					};
				activeLadder = loop.fallback.model_ladder;
				activeFinal = fbFinal;
				activeAttempts = fbAttempts;
			}
		}

		if (!activeLadder?.length) return history ? { ladderHistory: history } : {};
		const skipped = history?.skipped_rungs;
		let ladderState: ResolvedNodeLadderState;
		if (fallbackSpeaker && !loop?.fallback?.model_ladder?.length) {
			const esc = loop ? readEscalation(dir, taskId, loop) : undefined;
			const fbModel = esc?.fallback_model ?? fallbackSpeaker.persona_name;
			ladderState = {
				model: fbModel,
				rung: 1,
				total_rungs: 1,
				try_in_rung: 1,
				rung_tries: 1,
				...(skipped?.length ? { skipped_rungs: skipped } : {}),
				fallback_persona: fallbackSpeaker.persona_name,
			};
		} else if (activeFinal) {
			const rungIdx = Math.max(0, Math.min(activeLadder.length - 1, activeFinal.last_rung_index));
			const rung = activeLadder[rungIdx]!;
			ladderState = {
				model: activeFinal.last_model,
				...(rung.thinking !== undefined ? { thinking: rung.thinking } : {}),
				rung: rungIdx + 1,
				total_rungs: activeLadder.length,
				try_in_rung: Math.max(1, activeFinal.last_try_in_rung),
				rung_tries: rung.tries,
				...(skipped?.length ? { skipped_rungs: skipped } : {}),
				...(activePersona ? { fallback_persona: activePersona } : {}),
			};
		} else {
			const slot = slotForNextAttempt(activeLadder, activeAttempts);
			if (slot) {
				ladderState = {
					model: slot.rung.model,
					...(slot.rung.thinking !== undefined ? { thinking: slot.rung.thinking } : {}),
					rung: slot.rung_index + 1,
					total_rungs: activeLadder.length,
					try_in_rung: slot.try_in_rung,
					rung_tries: slot.rung.tries,
					...(skipped?.length ? { skipped_rungs: skipped } : {}),
					...(activePersona ? { fallback_persona: activePersona } : {}),
				};
			} else if (activeAttempts.length > 0) {
				const last = activeAttempts[activeAttempts.length - 1]!;
				const rung = activeLadder[last.rung_index] ?? activeLadder[activeLadder.length - 1]!;
				ladderState = {
					model: last.model,
					...(last.thinking !== undefined ? { thinking: last.thinking } : {}),
					rung: last.rung_index + 1,
					total_rungs: activeLadder.length,
					try_in_rung: last.try_in_rung,
					rung_tries: rung.tries,
					...(skipped?.length ? { skipped_rungs: skipped } : {}),
					...(activePersona ? { fallback_persona: activePersona } : {}),
				};
			} else {
				const first = activeLadder[0]!;
				ladderState = {
					model: first.model,
					...(first.thinking !== undefined ? { thinking: first.thinking } : {}),
					rung: 1,
					total_rungs: activeLadder.length,
					try_in_rung: 1,
					rung_tries: first.tries,
					...(skipped?.length ? { skipped_rungs: skipped } : {}),
					...(activePersona ? { fallback_persona: activePersona } : {}),
				};
			}
		}
		return {
			ladderState,
			...(history ? { ladderHistory: history } : {}),
		};
	} catch {
		return {};
	}
}

function deriveRecordedLadderOutcome(
	obs: ResolvedNodeObservation,
	ctx: SharedNodeContext,
): LadderAttemptOutcome | undefined {
	if (obs.has_result && obs.result_record) {
		const resStatus = obs.result_record.result.status;
		if (resStatus === "failure" || resStatus === "partial") return "unsuccessful";
		if (resStatus === "success") {
			if (ctx.loop && ctx.loop.target === ctx.entry.instance_id) {
				if (ctx.finalization) {
					if (ctx.finalization.exhausted) return "rejected";
					if (obs.status === "succeeded") return "successful";
				}
				return undefined;
			}
			return "successful";
		}
	}
	if (obs.has_disposition && obs.disposition_record) {
		if (obs.disposition_record.state === "cancelled") return "not_counted";
		if (obs.disposition_record.state === "blocked") return "stopped_for_attention";
		return "unsuccessful";
	}
	return undefined;
}

function attachLadderMetadata(
	obs: ResolvedNodeObservation,
	ctx: SharedNodeContext,
	isLatest: boolean,
): ResolvedNodeObservation {
	if (!ctx.ladderState && !ctx.ladderHistory) return obs;
	const matchedAttempt = ctx.ladderHistory?.attempts.find(att =>
		(obs.attempt_id && att.attempt_id === obs.attempt_id)
		|| (att.instance_id === (obs.expected?.instance_id ?? obs.instance_id) && att.attempt === obs.attempt_number),
	);
	const derivedOutcome = !matchedAttempt ? deriveRecordedLadderOutcome(obs, ctx) : undefined;
	const fallbackAttemptInfo: ResolvedLadderAttempt | undefined = !matchedAttempt && isLatest && ctx.ladderState
		? {
			attempt: obs.attempt_number,
			instance_id: obs.expected?.instance_id ?? obs.instance_id,
			attempt_id: obs.attempt_id ?? obs.key,
			model: ctx.ladderState.model,
			...(ctx.ladderState.thinking !== undefined ? { thinking: ctx.ladderState.thinking } : {}),
			rung: ctx.ladderState.rung,
			total_rungs: ctx.ladderState.total_rungs,
			try_in_rung: ctx.ladderState.try_in_rung,
			rung_tries: ctx.ladderState.rung_tries,
			...(derivedOutcome !== undefined ? { outcome: derivedOutcome } : {}),
			...(ctx.ladderState.fallback_persona ? { fallback_persona: ctx.ladderState.fallback_persona } : {}),
		}
		: undefined;
	const attLadder: ResolvedLadderAttempt | undefined = matchedAttempt ?? fallbackAttemptInfo;
	return {
		...obs,
		...(isLatest && ctx.ladderState ? { ladder: ctx.ladderState } : {}),
		...(attLadder ? { ladder_attempt: attLadder } : {}),
		...(isLatest && ctx.ladderHistory?.skipped_rungs?.length ? { ladder_skipped_rungs: ctx.ladderHistory.skipped_rungs } : {}),
	};
}

function resolveSingleAttemptFromContext(
	ctx: SharedNodeContext,
	targetAttemptNum: number,
): ResolvedNodeObservation {
	const {
		manifest,
		entry,
		byInstanceNodeId,
		blockedPaths,
		recordMaxBytes,
		loop,
		maxAttempts,
		latestAttemptNum,
		latestSourceInstance,
		finalization,
		processState,
		readyAlive,
		runCancelRecord,
		matchingProgress,
		startedAt,
		updatedAt,
		waitingForHumanSince,
	} = ctx;
	const { session_dir: dir, task_id, review_plan } = manifest;
	const isLatest = targetAttemptNum === latestAttemptNum;
	const resourceState = isLatest && ctx.actorResourceState !== undefined ? ctx.actorResourceState : entry.status;
	const inbound = inboundEdgesOf(entry);
	const sourceInstance = isLatest
		? latestSourceInstance
		: (loop && entry.instance_id === loop.target && targetAttemptNum >= 2
			? loop.reviewer
			: (inbound.length === 1 ? inbound[0] : undefined));
	const hasScopedAttempts = Boolean(review_plan && !manifest.session_dir_removed);
	const resolvedLadderActor = isLatest && ctx.ladderActor?.is_fallback
		? ctx.ladderActor
		: entry.model_ladder?.length
			? (isLatest && ctx.ladderActor
				? ctx.ladderActor
				: (review_plan
					? resolveLadderAttemptRecord(dir, task_id, entry.instance_id, targetAttemptNum, true)
					: (() => {
						if (targetAttemptNum <= 1) {
							return { instance_id: entry.instance_id, attempt_id: `${entry.instance_id}.1`, key: entry.instance_id };
						}
						try {
							const chain = readNodeSuccessions(dir, task_id, entry.instance_id);
							const rec = chain[targetAttemptNum - 2];
							if (rec) {
								return {
									instance_id: rec.successor_instance_id,
									attempt_id: rec.successor_attempt_id,
									key: rec.successor_instance_id,
								};
							}
						} catch { /* fall through */ }
						return undefined;
					})()))
			: undefined;
	const actorInstanceId = resolvedLadderActor?.instance_id ?? entry.instance_id;
	const actorPersonaName = (isLatest && ctx.ladderActor?.persona_name) ? ctx.ladderActor.persona_name : entry.persona_name;
	const attemptId = resolvedLadderActor
		? resolvedLadderActor.attempt_id
		: (hasScopedAttempts || targetAttemptNum > 1
			? `${entry.instance_id}.${targetAttemptNum}`
			: entry.attempt_id);
	const key = resolvedLadderActor
		? resolvedLadderActor.key
		: (review_plan && (hasScopedAttempts || finalization || targetAttemptNum > 1)
			? (attemptId ?? entry.instance_id)
			: entry.instance_id);
	const expected: CompletionExpectation = {
		...expectationFor(manifest, actorInstanceId !== entry.instance_id || actorPersonaName !== entry.persona_name
			? { ...entry, instance_id: actorInstanceId, persona_name: actorPersonaName }
			: entry),
		attempt_id: attemptId,
	};

	try {
		const resFile = resultPath(dir, key);
		const dispFile = dispositionPath(dir, key);
		const claimFile = outcomeClaimPath(dir, key);
		assertPathInsideDir(dir, resFile, "node result");
		assertPathInsideDir(dir, dispFile, "node disposition");
		assertPathInsideDir(dir, claimFile, "outcome claim");
		assertRegularFileIfExists(claimFile, "outcome claim", MAX_EVIDENCE_FILE_BYTES);

		const hasResult = pathEntryExists(resFile);
		const hasDisposition = pathEntryExists(dispFile);
		if (hasResult && hasDisposition) {
			throw new Error("Contradictory result records");
		}

		const identity = {
			run_id: task_id,
			node_id: entry.node_id,
			persona_name: actorPersonaName,
			instance_id: actorInstanceId,
			...(attemptId ? { attempt_id: attemptId } : {}),
		};
		// Under a review plan, per-node cancel records are intentionally written without attempt_id
		// (instance-wide), while outcome claims/results/dispositions remain strictly attempt-scoped.
		const cancelIdentity = review_plan
			? {
				run_id: task_id,
				node_id: entry.node_id,
				persona_name: actorPersonaName,
				instance_id: actorInstanceId,
			}
			: identity;
		const cancelInfo = readCancelRecordSafe(dir, cancelIdentity);
		const claimInfo = readOutcomeClaimSafe(dir, identity, key);
		if (cancelInfo.error || claimInfo.error) {
			throw new Error(cancelInfo.error ?? claimInfo.error);
		}

		if (hasDisposition) {
			const dispRead = readBoundedRegularJsonIfExists<unknown>(dir, dispFile, "node disposition", recordMaxBytes);
			if (!dispRead.exists) {
				throw new Error("Disposition record could not be read");
			}
			const disp = parseDisposition(dispRead.value, expected);
			const supplementalError = (disp.state === "cancelled" || disp.state === "needs_attention")
				? readSupplementalAttemptError(dir, key, actorInstanceId, review_plan, targetAttemptNum, recordMaxBytes, isLatest, entry.error)
				: undefined;
			const command = projectCommandOutcome(disp.command_evidence, blockedPaths);
			const rawCauses = projectCauses(disp.causes);
			const causes = projectCauses(disp.causes, blockedPaths);
			const recordedAt = validateIsoTimestamp(disp.recorded_at);
			const closedEdge = isLatest && loop
				? blockedReviewForwardEdge(loop, finalization, entry.node_id, {
					state: disp.state,
					causes: disp.causes,
					reason: disp.reason,
				})
				: undefined;
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: true,
				disposition_record: disp,
				...(supplementalError ?? {}),
				status: disp.state,
				status_text: STATUS_TEXT[disp.state],
				attempt_status: disp.state,
				attempt_status_text: STATUS_TEXT[disp.state],
				reason: disp.reason ? sanitizeOperatorText(disp.reason, 1000, blockedPaths) : "The node has a recorded execution disposition.",
				...(causes ? { causes } : {}),
				...(rawCauses ? { raw_causes: rawCauses } : {}),
				...(isLatest && finalization ? { finalized: true } : {}),
				...(disp.state === "needs_attention" ? { evidence_problem: "Attempt ended with unresolved evidence and no recorded result." } : {}),
				resource_state: entry.status,
				process_state: isLatest ? processState : "exited",
				...(isLatest && startedAt ? { started_at: startedAt } : {}),
				...(isLatest && updatedAt ? { updated_at: updatedAt } : {}),
				...(recordedAt ? { completed_at: recordedAt } : {}),
				...(command ? { command } : {}),
				...(loop ? { loop } : {}),
				...(closedEdge ? { review_rejected_closure: closedEdge } : {}),
				source_instance: sourceInstance,
			};
		}

		if (hasResult) {
			const resRead = readBoundedRegularJsonIfExists<unknown>(dir, resFile, "node result", recordMaxBytes);
			if (!resRead.exists) {
				throw new Error("Result record could not be read");
			}
			const record = parseCompletion(resRead.value, expected);
			const artifactMatcher = compileArtifactRedactionMatcher(
				collectArtifactPathTokens(record.result.artifacts, manifest.project_cwd),
			);
			const scrubbedSummary = record.result.summary
				? sanitizeOperatorText(record.result.summary, 1000, blockedPaths, artifactMatcher)
				: undefined;
			const scrubbedResult = scrubbedSummary !== undefined
				? { ...record.result, summary: scrubbedSummary }
				: record.result;
			const command = projectCommandOutcome(record.result.command_evidence, blockedPaths);
			const completedAt = validateIsoTimestamp(record.completed_at);
			const baseState = executionFromResult(record.result.status).state;
			const rejection = isLatest && loop && finalization
				? finalizedReviewRejection(loop, finalization, entry.node_id, scrubbedResult)
				: undefined;
			const attemptStatus = rejection ? rejection.state : baseState;
			const attemptStatusText = STATUS_TEXT[attemptStatus];
			const rawLastVerdict = loop && loop.reviewer === entry.instance_id && record.result.status === "success"
				? (typeof record.result.outputs?.[loop.field] === "string" ? String(record.result.outputs[loop.field]) : undefined)
				: undefined;
			const lastVerdict = rawLastVerdict ? sanitizeOperatorText(rawLastVerdict, 128, blockedPaths) : undefined;

			const baseFields = {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: true,
				has_disposition: false,
				result_record: record,
				resource_state: entry.status,
				process_state: isLatest ? processState : ("exited" as const),
				...(isLatest && startedAt ? { started_at: startedAt } : {}),
				...(isLatest && updatedAt ? { updated_at: updatedAt } : {}),
				...(completedAt ? { completed_at: completedAt } : {}),
				result_status: record.result.status,
				...(scrubbedSummary ? { summary: scrubbedSummary } : {}),
				...(command ? { command } : {}),
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};

			if (isLatest && loop && !finalization) {
				return {
					...baseFields,
					status: "waiting",
					status_text: "Waiting (parked)",
					attempt_status: attemptStatus,
					attempt_status_text: attemptStatusText,
					parked: true,
					finalized: false,
					...(lastVerdict ? { last_verdict: lastVerdict } : {}),
					reason: "An attempt result is recorded; the review loop has not finalized this node.",
				};
			}
			if (isLatest && loop && finalization) {
				const closedEdge = blockedReviewForwardEdge(
					loop,
					finalization,
					entry.node_id,
					{ ...executionFromResult(record.result.status), reason: scrubbedSummary ?? "" },
					scrubbedResult,
				);
				if (rejection) {
					return {
						...baseFields,
						status: rejection.state,
						status_text: STATUS_TEXT[rejection.state],
						attempt_status: rejection.state,
						attempt_status_text: STATUS_TEXT[rejection.state],
						reason: rejection.reason,
						finalized: true,
						...(lastVerdict ? { last_verdict: lastVerdict } : {}),
						...(closedEdge ? { review_rejected_closure: closedEdge } : {}),
					};
				}
				return {
					...baseFields,
					status: baseState,
					status_text: STATUS_TEXT[baseState],
					attempt_status: baseState,
					attempt_status_text: STATUS_TEXT[baseState],
					...(baseState === "failed" || baseState === "partial" ? { reason: scrubbedSummary ?? "" } : {}),
					finalized: true,
					...(lastVerdict ? { last_verdict: lastVerdict } : {}),
					...(closedEdge ? { review_rejected_closure: closedEdge } : {}),
				};
			}
			return {
				...baseFields,
				status: baseState,
				status_text: STATUS_TEXT[baseState],
				attempt_status: baseState,
				attempt_status_text: STATUS_TEXT[baseState],
				...(baseState === "failed" || baseState === "partial" ? { reason: scrubbedSummary ?? "" } : {}),
				...(lastVerdict && isLatest ? { last_verdict: lastVerdict } : {}),
			};
		}

		const fileErr = readAttemptErrorFile(dir, key, actorInstanceId, review_plan, targetAttemptNum, recordMaxBytes);
		if (fileErr.exists) {
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: false,
				...(fileErr.error_message ? { error_message: fileErr.error_message } : {}),
				...projectFailureTrace(fileErr, [dir]),
				error_source: "file",
				evidence_problem: "The attempt recorded an execution error without a verified result.",
				status: "needs_attention",
				status_text: "Uncertain",
				attempt_status: "needs_attention",
				attempt_status_text: "Uncertain",
				reason: "The node recorded an execution error without a verified outcome.",
				resource_state: entry.status,
				process_state: isLatest ? processState : "exited",
				...(isLatest && startedAt ? { started_at: startedAt } : {}),
				...(isLatest && updatedAt ? { updated_at: updatedAt } : {}),
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};
		}
		if (isLatest && entry.error) {
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: false,
				error_message: entry.error,
				error_source: "launch",
				evidence_problem: "The attempt launch recorded an error without a verified result.",
				status: "needs_attention",
				status_text: "Uncertain",
				attempt_status: "needs_attention",
				attempt_status_text: "Uncertain",
				reason: "The node launch recorded an error without a verified outcome.",
				resource_state: entry.status,
				process_state: processState,
				...(startedAt ? { started_at: startedAt } : {}),
				...(updatedAt ? { updated_at: updatedAt } : {}),
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};
		}

		const claimOutcome = claimInfo.claim?.outcome;
		const matchingNodeCancel = cancelInfo.record && (!review_plan || !cancelInfo.record.identity.attempt_id || cancelInfo.record.identity.attempt_id === attemptId)
			? cancelInfo.record
			: undefined;
		const activeCancel = matchingNodeCancel ?? (claimOutcome === "completed" ? undefined : runCancelRecord);
		if (activeCancel) {
			if (isLatest && matchingProgress?.state === "working" && readyAlive && resourceState !== "closed") {
				return {
					attempt_id: attemptId,
					attempt_number: targetAttemptNum,
					max_attempts: maxAttempts,
					instance_id: entry.instance_id,
					key,
					expected,
					has_result: false,
					has_disposition: false,
					...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
					in_progress: true,
					status: "running",
					status_text: "Running (cancelling)",
					attempt_status: "running",
					attempt_status_text: "Running (cancelling)",
					reason: "Cancellation requested; waiting for in-progress work to stop.",
					resource_state: resourceState,
					process_state: processState,
					...(startedAt ? { started_at: startedAt } : {}),
					...(updatedAt ? { updated_at: updatedAt } : {}),
					...(loop ? { loop } : {}),
					source_instance: sourceInstance,
				};
			}
			const cancelReason = activeCancel.reason || "Cancelled.";
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: false,
				...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
				cancel_reason: cancelReason,
				status: "cancelled",
				status_text: "Cancelled",
				attempt_status: "cancelled",
				attempt_status_text: "Cancelled",
				reason: sanitizeOperatorText(cancelReason, 1000, blockedPaths),
				resource_state: entry.status,
				process_state: isLatest ? processState : "exited",
				...(isLatest && startedAt ? { started_at: startedAt } : {}),
				...(isLatest && updatedAt ? { updated_at: updatedAt } : {}),
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};
		}

		if (!isLatest) {
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: false,
				...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
				evidence_problem: claimOutcome === "completed"
					? "The attempt recorded completion without a readable result record."
					: "The attempt ended before a verified result record was saved.",
				status: "needs_attention",
				status_text: "Uncertain",
				attempt_status: "needs_attention",
				attempt_status_text: "Uncertain",
				reason: "The worker exited without a verified result.",
				resource_state: entry.status,
				process_state: "exited",
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};
		}

		if (processState === "exited") {
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: false,
				...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
				evidence_problem: "The attempt ended before a verified result record was saved.",
				status: "needs_attention",
				status_text: "Uncertain",
				attempt_status: "needs_attention",
				attempt_status_text: "Uncertain",
				reason: "The worker exited without a verified result.",
				resource_state: entry.status,
				process_state: processState,
				...(startedAt ? { started_at: startedAt } : {}),
				...(updatedAt ? { updated_at: updatedAt } : {}),
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};
		}

		if (resourceState === "closed") {
			return {
				attempt_id: attemptId,
				attempt_number: targetAttemptNum,
				max_attempts: maxAttempts,
				instance_id: entry.instance_id,
				key,
				expected,
				has_result: false,
				has_disposition: false,
				...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
				evidence_problem: "The attempt ended before a verified result record was saved.",
				status: "needs_attention",
				status_text: "Uncertain",
				attempt_status: "needs_attention",
				attempt_status_text: "Uncertain",
				reason: "The node's resource closed before an outcome was recorded.",
				resource_state: resourceState,
				process_state: processState,
				...(startedAt ? { started_at: startedAt } : {}),
				...(updatedAt ? { updated_at: updatedAt } : {}),
				...(loop ? { loop } : {}),
				source_instance: sourceInstance,
			};
		}

		if (readyAlive && matchingProgress) {
			if (matchingProgress.state === "working") {
				if (waitingForHumanSince !== undefined) {
					return {
						attempt_id: attemptId,
						attempt_number: targetAttemptNum,
						max_attempts: maxAttempts,
						instance_id: entry.instance_id,
						key,
						expected,
						has_result: false,
						has_disposition: false,
						...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
						in_progress: true,
						status: "waiting",
						status_text: "Waiting",
						attempt_status: "waiting",
						attempt_status_text: "Waiting",
						reason: "The node is waiting for human direction.",
						waiting_on: ["human_direction"],
						waiting_for_human_since: waitingForHumanSince,
						resource_state: resourceState,
						process_state: processState,
						...(startedAt ? { started_at: startedAt } : {}),
						...(updatedAt ? { updated_at: updatedAt } : {}),
						...(loop ? { loop } : {}),
						source_instance: sourceInstance,
					};
				}
				return {
					attempt_id: attemptId,
					attempt_number: targetAttemptNum,
					max_attempts: maxAttempts,
					instance_id: entry.instance_id,
					key,
					expected,
					has_result: false,
					has_disposition: false,
					...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
					in_progress: true,
					status: "running",
					status_text: "Running",
					attempt_status: "running",
					attempt_status_text: "Running",
					resource_state: resourceState,
					process_state: processState,
					...(startedAt ? { started_at: startedAt } : {}),
					...(updatedAt ? { updated_at: updatedAt } : {}),
					...(loop ? { loop } : {}),
					source_instance: sourceInstance,
				};
			}
			if (matchingProgress.state === "waiting") {
				const inboundNodes = inboundEdgesOf(entry).map(id => byInstanceNodeId.get(id) ?? id);
				const waitingOn = inboundNodes.length ? inboundNodes : (entry.ownership_wait_for?.map(id => byInstanceNodeId.get(id) ?? id) ?? []);
				let reason = "The node is waiting before starting execution.";
				if (inboundNodes.length > 0) {
					reason = `Waiting for inbound dependency (${inboundNodes.join(", ")}) to complete and deliver handoff.`;
				} else if (entry.ownership_wait_for?.length) {
					reason = `Waiting for workspace path ownership release (${waitingOn.join(", ")}).`;
				}
				return {
					attempt_id: attemptId,
					attempt_number: targetAttemptNum,
					max_attempts: maxAttempts,
					instance_id: entry.instance_id,
					key,
					expected,
					has_result: false,
					has_disposition: false,
					...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
					in_progress: true,
					status: "waiting",
					status_text: "Waiting",
					attempt_status: "waiting",
					attempt_status_text: "Waiting",
					reason,
					...(waitingOn.length ? { waiting_on: waitingOn } : {}),
					resource_state: resourceState,
					process_state: processState,
					...(startedAt ? { started_at: startedAt } : {}),
					...(updatedAt ? { updated_at: updatedAt } : {}),
					...(loop ? { loop } : {}),
					source_instance: sourceInstance,
				};
			}
		}

		return {
			attempt_id: attemptId,
			attempt_number: targetAttemptNum,
			max_attempts: maxAttempts,
			instance_id: entry.instance_id,
			key,
			expected,
			has_result: false,
			has_disposition: false,
			...(claimOutcome ? { claim_outcome: claimOutcome } : {}),
			in_progress: true,
			status: "pending",
			status_text: "Pending",
			attempt_status: "pending",
			attempt_status_text: "Pending",
			reason: "No verified execution or terminal record is available yet.",
			resource_state: resourceState,
			process_state: processState,
			...(startedAt ? { started_at: startedAt } : {}),
			...(updatedAt ? { updated_at: updatedAt } : {}),
			...(loop ? { loop } : {}),
			source_instance: sourceInstance,
		};
	} catch (error) {
		return {
			attempt_id: attemptId,
			attempt_number: targetAttemptNum,
			max_attempts: maxAttempts,
			instance_id: entry.instance_id,
			key,
			expected,
			has_result: false,
			has_disposition: false,
			corrupt_or_unverified: true,
			damage_detail: formatDamageDetail(error, blockedPaths),
			damage_scope: "node",
			evidence_problem: "Attempt output evidence is unavailable because the result record is missing, damaged, unreadable, or fails verification.",
			status: "needs_attention",
			status_text: "Uncertain",
			attempt_status: "needs_attention",
			attempt_status_text: "Uncertain",
			reason: "Node evidence is missing, damaged or contradictory.",
			resource_state: entry.status,
			process_state: "unknown",
			...(loop ? { loop } : {}),
		};
	}
}

interface PartialResolvedTracker {
	attemptNum: number;
	attemptId?: string;
	maxAttempts?: number;
	key: string;
	expected?: CompletionExpectation;
}

function resolveBaseMaxAttempts(loop: ReviewLoop | undefined, entry: AgentLaunch): number {
	if (!loop) {
		return entry.model_ladder?.length
			? entry.model_ladder.reduce((sum, rung) => sum + rung.tries, 0)
			: 1;
	}
	const hasFallback = Boolean(loop.fallback?.instance_id);
	if (hasFallback && (entry.instance_id === loop.reviewer || isFallbackInstance(loop, entry.instance_id))) {
		return lastFallbackAttemptNumber(loop);
	}
	return loop.max_revisions + 1;
}

function replacementResourceStatus(
	phase: SuccessionPhase | undefined,
	readyAlive: boolean,
	fallbackStatus: AgentLaunch["status"],
): AgentLaunch["status"] {
	if (phase === "launching" || phase === "admitted") return readyAlive ? "ready" : "launch_submitted";
	if (phase === "committed" || phase === "fencing_original") return "planned";
	if (phase === "completed" || phase === "failed") return "closed";
	if (phase === "uncertain") return readyAlive ? "ready" : "closed";
	return readyAlive ? "ready" : fallbackStatus;
}

function resolveSharedNodeContext(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	byInstanceNodeId: ReadonlyMap<string, string>,
	blockedPaths: readonly string[],
	options: ResolveRunObservationsOptions,
	tracker?: PartialResolvedTracker,
): SharedNodeContext {
	const { session_dir: dir, task_id, review_plan } = manifest;
	const enforceNodeRecordSizeLimit = Boolean(
		options.enforceNodeRecordSizeLimit || options.enforceSizeLimitNodeId === entry.node_id,
	);
	const recordMaxBytes = enforceNodeRecordSizeLimit ? MAX_EVIDENCE_FILE_BYTES : Number.POSITIVE_INFINITY;
	const loop = reviewLoopFor(review_plan, entry.instance_id);
	const hasFallback = Boolean(loop?.fallback?.instance_id);
	const baseMaxAttempts = resolveBaseMaxAttempts(loop, entry);
	const skipLoopResultPrecheck = Boolean(
		options.skipLoopResultPrecheck || options.skipLoopResultPrecheckNodeId === entry.node_id,
	);

	try {
		assertRegularDirNoSymlink(dir, "session directory");
	} catch (error) {
		throw new SharedEvidenceError(error instanceof Error ? error.message : String(error));
	}
	if (loop) {
		assertPathInsideDir(dir, finalizePath(dir, entry.instance_id), "finalization record");
		assertRegularFileIfExists(finalizePath(dir, entry.instance_id), "finalization record", MAX_EVIDENCE_FILE_BYTES);
		assertPathInsideDir(dir, finalizePath(dir, loop.reviewer), "reviewer finalization record");
		assertRegularFileIfExists(finalizePath(dir, loop.reviewer), "reviewer finalization record", MAX_EVIDENCE_FILE_BYTES);
		if (hasFallback && loop.fallback) {
			const escP = escalationPath(dir, loop.reviewer);
			assertPathInsideDir(dir, escP, "escalation record");
			assertRegularFileIfExists(escP, "escalation record", MAX_EVIDENCE_FILE_BYTES);
			const fbNum = fallbackAttemptNumber(loop);
			const fbClaimP = handoffClaimPath(dir, `${loop.reviewer}.${fbNum}`, loop.fallback.instance_id);
			assertPathInsideDir(dir, fbClaimP, "fallback handoff claim");
			assertRegularFileIfExists(fbClaimP, "fallback handoff claim", MAX_EVIDENCE_FILE_BYTES);
		}
		for (let n = 1; n <= baseMaxAttempts; n++) {
			const keyN = `${entry.instance_id}.${n}`;
			const coordChecks: Array<readonly [string, string, number]> = [
				[join(dir, `${keyN}.transition.json`), "loop transition", MAX_EVIDENCE_FILE_BYTES],
				[join(dir, `${loop.reviewer}.${n}.revision.json`), "revision reservation", MAX_EVIDENCE_FILE_BYTES],
			];
			if (!skipLoopResultPrecheck) {
				coordChecks.push(
					[resultPath(dir, keyN), "loop result", recordMaxBytes],
					[dispositionPath(dir, keyN), "loop disposition", recordMaxBytes],
					[join(dir, `${keyN}.error.json`), "loop error", recordMaxBytes],
				);
			}
			for (const [p, lbl, maxB] of coordChecks) {
				assertPathInsideDir(dir, p, lbl);
				assertRegularFileIfExists(p, lbl, maxB);
			}
			for (const src of inboundEdgesOf(entry)) {
				const claimP = handoffClaimPath(dir, keyN, src);
				assertPathInsideDir(dir, claimP, "revision handoff claim");
				assertRegularFileIfExists(claimP, "revision handoff claim", MAX_EVIDENCE_FILE_BYTES);
			}
			if (loop.target === entry.instance_id) {
				const fbClaimP = handoffClaimPath(dir, keyN, loop.reviewer);
				assertPathInsideDir(dir, fbClaimP, "feedback handoff claim");
				assertRegularFileIfExists(fbClaimP, "feedback handoff claim", MAX_EVIDENCE_FILE_BYTES);
			}
		}
	}

	let attempt = currentAttempt(manifest, entry);
	const builderFinalization = loop && readFinalization(dir, task_id, loop, entry.instance_id, manifest.topology, manifest.version);
	const fallbackSpeaker = resolveSafeFallbackSpeakerActor(manifest, entry, loop);
	const fallbackFinalization = !builderFinalization && fallbackSpeaker && loop
		? (readFinalization(dir, task_id, loop, fallbackSpeaker.fallback_root_instance_id, manifest.topology, manifest.version)
			?? readFinalization(dir, task_id, loop, loop.reviewer, manifest.topology, manifest.version))
		: undefined;
	const finalization = builderFinalization ?? fallbackFinalization;
	const ladderHint = builderFinalization ? attemptNumber(builderFinalization.attempt_id) : (attempt?.number ?? 1);
	const ladderSpeaker = fallbackSpeaker ?? resolveSafeLadderSpeakerActor(
		manifest,
		entry,
		ladderHint,
		loop,
		builderFinalization ? attemptNumber(builderFinalization.attempt_id) : undefined,
	);
	if (builderFinalization && attempt && attemptNumber(builderFinalization.attempt_id) < attempt.number) {
		attempt = { ...attempt, number: attemptNumber(builderFinalization.attempt_id) };
	}
	const attemptNum = ladderSpeaker
		? (fallbackSpeaker
			? (fallbackSpeaker.attempt_num ?? attemptNumber(fallbackSpeaker.attempt_id))
			: finalization
				? attemptNumber(finalization.attempt_id)
				: (ladderSpeaker.attempt_num ?? attempt?.number ?? 1))
		: (attempt?.number ?? 1);
	const maxAttempts = loop && fallbackSpeaker
		? Math.max(baseMaxAttempts, lastFallbackAttemptNumber(loop), fallbackMaxReviewAttempt(loop, { fallback_attempt: fallbackSpeaker.fallback_start_attempt }), attemptNum)
		: Math.max(baseMaxAttempts, attemptNum);
	const attemptId = ladderSpeaker
		? (fallbackSpeaker
			? fallbackSpeaker.attempt_id
			: (attempt || review_plan ? `${entry.instance_id}.${attemptNum}` : entry.attempt_id))
		: (attempt ? `${entry.instance_id}.${attempt.number}` : entry.attempt_id);
	const actorInstanceId = ladderSpeaker?.instance_id ?? entry.instance_id;
	const actorPersonaName = fallbackSpeaker?.persona_name ?? entry.persona_name;
	const actorAttemptId = ladderSpeaker?.attempt_id ?? attemptId;
	const actorKey = ladderSpeaker?.key ?? (review_plan && (attempt || finalization) ? (attemptId ?? entry.instance_id) : entry.instance_id);
	if (tracker) {
		tracker.attemptNum = attemptNum;
		tracker.attemptId = actorAttemptId;
		tracker.maxAttempts = maxAttempts;
	}
	if (!fallbackSpeaker && finalization && attemptId && finalization.attempt_id !== attemptId) {
		throw new Error("Finalization does not match the latest attempt");
	}
	if (tracker) {
		tracker.key = actorKey;
		tracker.expected = {
			...expectationFor(manifest, actorInstanceId !== entry.instance_id || actorPersonaName !== entry.persona_name
				? { ...entry, instance_id: actorInstanceId, persona_name: actorPersonaName }
				: entry),
			attempt_id: actorAttemptId,
		};
	}

	const readyFile = readyPath(dir, actorInstanceId);
	const progressFile = join(dir, `${actorInstanceId}.progress.json`);
	const cancelFile = cancelPath(dir, actorInstanceId);
	const runCancelFile = runCancelPath(dir);
	const ffFile = failFastPath(dir);
	assertPathInsideDir(dir, cancelFile, "cancel record");
	assertRegularFileIfExists(cancelFile, "cancel record", MAX_EVIDENCE_FILE_BYTES);
	try {
		assertPathInsideDir(dir, runCancelFile, "run cancel record");
		assertPathInsideDir(dir, ffFile, "fail-fast record");
		assertRegularFileIfExists(runCancelFile, "run cancel record", MAX_EVIDENCE_FILE_BYTES);
		assertRegularFileIfExists(ffFile, "fail-fast record", MAX_EVIDENCE_FILE_BYTES);
	} catch (error) {
		throw new SharedEvidenceError(error instanceof Error ? error.message : String(error));
	}

	const readyRead = readBoundedRegularJsonIfExists<unknown>(dir, readyFile, "worker readiness", recordMaxBytes);
	let processState: ResolvedNodeObservation["process_state"] = "not_started";
	let readyAlive = false;
	if (readyRead.exists) {
		const ready = parseWorkerReady(readyRead.value);
		if (ready.token !== manifest.token || ready.task_id !== task_id || ready.instance_id !== actorInstanceId) {
			throw new Error("Foreign readiness");
		}
		readyAlive = processAlive(ready);
		processState = readyAlive ? "alive" : "exited";
	}

	const runCancelInfo = readRunCancelRecordSafe(dir, task_id);
	const failFastInfo = readFailFast(dir, task_id, manifest.token);
	if (runCancelInfo.error || failFastInfo.error) {
		throw new SharedEvidenceError(runCancelInfo.error ?? failFastInfo.error ?? "Shared run evidence is unreadable");
	}

	const progressRead = readBoundedRegularJsonIfExists<ProgressSnapshot>(dir, progressFile, "node progress", recordMaxBytes);
	let matchingProgress: ProgressSnapshot | undefined;
	if (progressRead.exists) {
		const progress = progressRead.value;
		if (progress.token !== manifest.token) throw new Error("Foreign progress");
		if (progress.attempt_id !== undefined && progress.attempt_id !== actorAttemptId && progress.attempt_id !== attemptId) {
			if (!(review_plan && progress.state === "completed" && progress.attempt_id.startsWith(`${actorInstanceId}.`))) {
				throw new Error("Progress attempt mismatch");
			}
		} else if (review_plan && progress.attempt_id === undefined) {
			throw new Error("Missing review progress attempt");
		} else {
			matchingProgress = progress;
		}
	}
	const startedAt = matchingProgress && Number.isFinite(matchingProgress.started_at) ? new Date(matchingProgress.started_at!).toISOString() : undefined;
	const updatedAt = matchingProgress && Number.isFinite(matchingProgress.updated_at) ? new Date(matchingProgress.updated_at).toISOString() : undefined;
	const waitingForHumanSince = matchingProgress && Number.isFinite(matchingProgress.waiting_for_human_since)
		? new Date(matchingProgress.waiting_for_human_since!).toISOString()
		: undefined;

	const ladderPhase = ladderSpeaker && "phase" in ladderSpeaker ? ladderSpeaker.phase : undefined;
	const actorResourceState = ladderSpeaker && ladderSpeaker.instance_id !== entry.instance_id
		? replacementResourceStatus(ladderPhase, readyAlive, entry.status)
		: undefined;
	const ladderDisplay = computeSafeNodeLadderDisplay({
		manifest,
		entry,
		loop,
		fallbackSpeaker,
		latestAttemptNum: attemptNum,
	});

	return {
		manifest,
		entry,
		byInstanceNodeId,
		blockedPaths,
		recordMaxBytes,
		loop,
		maxAttempts,
		latestAttemptNum: attemptNum,
		latestAttemptId: attemptId,
		latestSourceInstance: attempt?.source,
		finalization,
		...(ladderSpeaker ? {
			ladderActor: {
				instance_id: ladderSpeaker.instance_id,
				...(fallbackSpeaker ? { persona_name: fallbackSpeaker.persona_name, is_fallback: true } : {}),
				attempt_id: ladderSpeaker.attempt_id,
				key: ladderSpeaker.key,
				...(ladderPhase ? { phase: ladderPhase } : {}),
			},
		} : {}),
		...(actorResourceState !== undefined ? { actorResourceState } : {}),
		...(fallbackSpeaker ? { fallbackStartAttempt: fallbackSpeaker.fallback_start_attempt, fallbackRootInstanceId: fallbackSpeaker.fallback_root_instance_id } : {}),
		...(ladderDisplay.ladderState ? { ladderState: ladderDisplay.ladderState } : {}),
		...(ladderDisplay.ladderHistory ? { ladderHistory: ladderDisplay.ladderHistory } : {}),
		processState,
		readyAlive,
		runCancelRecord: runCancelInfo.record,
		matchingProgress,
		startedAt,
		updatedAt,
		waitingForHumanSince,
	};
}

function resolveNodeObservationWithContext(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	byInstanceNodeId: ReadonlyMap<string, string>,
	blockedPaths: readonly string[],
	options: ResolveRunObservationsOptions = {},
): { observation: ResolvedNodeObservation; context?: SharedNodeContext } {
	const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
	const maxAttempts = resolveBaseMaxAttempts(loop, entry);
	const tracker: PartialResolvedTracker = {
		attemptNum: 1,
		attemptId: entry.attempt_id,
		maxAttempts,
		key: entry.instance_id,
	};
	try {
		const ctx = resolveSharedNodeContext(manifest, entry, byInstanceNodeId, blockedPaths, options, tracker);
		return {
			observation: attachLadderMetadata(resolveSingleAttemptFromContext(ctx, ctx.latestAttemptNum), ctx, true),
			context: ctx,
		};
	} catch (error) {
		return {
			observation: {
				attempt_id: tracker.attemptId,
				attempt_number: tracker.attemptNum,
				attempt_number_unverified: true,
				max_attempts: tracker.maxAttempts ?? maxAttempts,
				instance_id: entry.instance_id,
				key: tracker.key,
				...(tracker.expected ? { expected: tracker.expected } : {}),
				has_result: false,
				has_disposition: false,
				corrupt_or_unverified: true,
				damage_detail: formatDamageDetail(error, blockedPaths),
				damage_scope: error instanceof SharedEvidenceError ? "shared" : "node",
				evidence_problem: "Attempt output evidence is unavailable because the result record is missing, damaged, unreadable, or fails verification.",
				status: "needs_attention",
				status_text: "Uncertain",
				attempt_status: "needs_attention",
				attempt_status_text: "Uncertain",
				reason: "Node evidence is missing, damaged or contradictory.",
				resource_state: entry.status,
				process_state: "unknown",
				...(loop ? { loop } : {}),
			},
		};
	}
}

/** Resolve one node's latest attempt, expected identity, durable records, and derived status without mutating state. */
export function resolveNodeObservation(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	byInstanceNodeId: ReadonlyMap<string, string>,
	blockedPaths: readonly string[],
	options: ResolveRunObservationsOptions = {},
): ResolvedNodeObservation {
	return resolveNodeObservationWithContext(manifest, entry, byInstanceNodeId, blockedPaths, options).observation;
}

/**
 * Resolve up to `maxReturnedAttempts` attempts of one node, newest first, independently typing each
 * attempt while preserving the graph-aligned latest attempt observation at index 0.
 */
export function resolveNodeAttempts(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	byInstanceNodeId: ReadonlyMap<string, string>,
	blockedPaths: readonly string[],
	latestObservation: ResolvedNodeObservation,
	maxReturnedAttempts = 20,
	preResolvedContext?: { resolved: true; context: SharedNodeContext | undefined },
): { attempts: ResolvedNodeObservation[]; totalAttempts: number; totalAttemptsExact: boolean; omittedAttempts: number } {
	const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
	const maxAttempts = resolveBaseMaxAttempts(loop, entry);
	const hasStandaloneLadder = !loop && Boolean(entry.model_ladder?.length);
	const hasFallbackConfig = Boolean(loop && loop.target === entry.instance_id && loop.fallback?.instance_id);
	if ((!loop && !hasStandaloneLadder) || (maxAttempts <= 1 && !hasFallbackConfig)) {
		const exact = !latestObservation.attempt_number_unverified;
		return {
			attempts: [latestObservation],
			totalAttempts: exact ? 1 : 0,
			totalAttemptsExact: exact,
			omittedAttempts: 0,
		};
	}

	let ctx: SharedNodeContext | undefined;
	if (preResolvedContext?.resolved) {
		ctx = preResolvedContext.context;
	} else {
		try {
			ctx = resolveSharedNodeContext(manifest, entry, byInstanceNodeId, blockedPaths, {
				enforceNodeRecordSizeLimit: true,
				skipLoopResultPrecheckNodeId: entry.node_id,
			});
		} catch {
			ctx = undefined;
		}
	}

	if (!ctx) {
		// Shared node context failed (e.g. corrupt handoff claim, finalization, readiness, or progress on the latest attempt).
		// Probe 1..maxAttempts safely and list EVERY existing attempt under its own number alongside the unverified latest
		// observation at index 0, without letting index 0 stand in for highestExisting or reporting total_attempts as exact.
		const unverifiedLatest: ResolvedNodeObservation = latestObservation.attempt_number_unverified
			? latestObservation
			: { ...latestObservation, attempt_number_unverified: true };
		const fallbackCtx: SharedNodeContext = {
			manifest,
			entry,
			byInstanceNodeId,
			blockedPaths,
			recordMaxBytes: MAX_EVIDENCE_FILE_BYTES,
			loop,
			maxAttempts,
			latestAttemptNum: maxAttempts + 1,
			processState: "exited",
			readyAlive: false,
		};
		const dir = manifest.session_dir;
		const existingAttempts: number[] = [];
		try {
			assertRegularDirNoSymlink(dir, "session directory");
			for (let n = 1; n <= maxAttempts; n++) {
				const keyN = `${entry.instance_id}.${n}`;
				const candidatePaths = [
					resultPath(dir, keyN),
					dispositionPath(dir, keyN),
					join(dir, `${keyN}.error.json`),
					outcomeClaimPath(dir, keyN),
					...(n === 1 ? [join(dir, `${entry.instance_id}.error.json`)] : []),
				];
				const hasAny = candidatePaths.some(p => {
					try {
						assertPathInsideDir(dir, p, "attempt record");
						return pathEntryExists(p);
					} catch {
						return false;
					}
				});
				if (hasAny) {
					existingAttempts.push(n);
				}
			}
		} catch {
			return { attempts: [unverifiedLatest], totalAttempts: 0, totalAttemptsExact: false, omittedAttempts: 0 };
		}
		if (existingAttempts.length === 0) {
			return { attempts: [unverifiedLatest], totalAttempts: 0, totalAttemptsExact: false, omittedAttempts: 0 };
		}
		const olderNums = existingAttempts
			.sort((a, b) => b - a)
			.slice(0, Math.max(0, maxReturnedAttempts - 1));
		const olderObs = olderNums.map(n => resolveSingleAttemptFromContext(fallbackCtx, n));
		const attempts = [unverifiedLatest, ...olderObs].slice(0, maxReturnedAttempts);
		return {
			attempts,
			totalAttempts: existingAttempts.length,
			totalAttemptsExact: false,
			omittedAttempts: Math.max(0, existingAttempts.length - olderNums.length),
		};
	}

	// When a review-loop builder handed off to a fallback persona (especially a ladder builder that
	// failed before any review so the fallback's attempt number is 1), list the fallback's attempts
	// first and the builder's own attempts separately instead of counting down from the fallback's number.
	if (ctx.ladderActor?.is_fallback && loop) {
		const attempts: ResolvedNodeObservation[] = [latestObservation];
		const fbStart = ctx.fallbackStartAttempt ?? ctx.latestAttemptNum;
		const fbLatest = ctx.latestAttemptNum;
		let fbCount = 1;
		if (fbLatest > fbStart && loop.fallback?.model_ladder?.length) {
			const fbRootId = ctx.fallbackRootInstanceId ?? ctx.ladderActor.instance_id;
			const fbEntry: AgentLaunch = {
				...entry,
				instance_id: fbRootId,
				persona_name: ctx.ladderActor.persona_name ?? entry.persona_name,
				model_ladder: loop.fallback.model_ladder,
			};
			const fbCtx: SharedNodeContext = {
				...ctx,
				entry: fbEntry,
				ladderActor: undefined,
				actorResourceState: undefined,
			};
			for (let n = fbLatest - 1; n >= fbStart; n--) {
				fbCount++;
				if (attempts.length < maxReturnedAttempts) {
					attempts.push(attachLadderMetadata(resolveSingleAttemptFromContext(fbCtx, n), ctx, false));
				}
			}
		}
		let builderMaxAttempt = 0;
		const dir = manifest.session_dir;
		const taskId = manifest.task_id;
		try {
			const esc = readEscalation(dir, taskId, loop);
			if (entry.model_ladder?.length) {
				const bFinal = readLadderFinal(dir, taskId, entry.instance_id);
				const bChain = readNodeSuccessions(dir, taskId, entry.instance_id);
				if (bFinal) {
					builderMaxAttempt = bFinal.last_attempt;
				} else if (esc?.trigger_builder_attempt_id) {
					builderMaxAttempt = attemptNumber(esc.trigger_builder_attempt_id);
				} else if (bChain.length > 0) {
					builderMaxAttempt = attemptNumber(bChain[bChain.length - 1]!.successor_attempt_id);
				}
			} else if (esc?.trigger_attempt) {
				builderMaxAttempt = esc.trigger_attempt;
			} else {
				builderMaxAttempt = loop.max_revisions + 1;
			}
		} catch {
			builderMaxAttempt = 0;
		}
		const builderCtx: SharedNodeContext = {
			...ctx,
			ladderActor: undefined,
			actorResourceState: undefined,
			latestAttemptNum: Math.max(builderMaxAttempt + 1, fbLatest + 1),
		};
		for (let n = builderMaxAttempt; n >= 1; n--) {
			if (attempts.length < maxReturnedAttempts) {
				attempts.push(attachLadderMetadata(resolveSingleAttemptFromContext(builderCtx, n), ctx, false));
			}
		}
		const totalAttempts = fbCount + builderMaxAttempt;
		return {
			attempts,
			totalAttempts,
			totalAttemptsExact: builderMaxAttempt > 0,
			omittedAttempts: Math.max(0, totalAttempts - attempts.length),
		};
	}

	const totalAttempts = ctx.latestAttemptNum;
	const stopAt = Math.max(1, totalAttempts - maxReturnedAttempts + 1);
	const attempts: ResolvedNodeObservation[] = [latestObservation];
	for (let n = totalAttempts - 1; n >= stopAt; n--) {
		attempts.push(attachLadderMetadata(resolveSingleAttemptFromContext(ctx, n), ctx, false));
	}
	return {
		attempts,
		totalAttempts,
		totalAttemptsExact: true,
		omittedAttempts: Math.max(0, totalAttempts - attempts.length),
	};
}

export function resolveRunObservations(
	factoryId: string,
	release: ReleasedFactoryRun,
	blockedPaths: readonly string[],
	options: ResolveRunObservationsOptions = {},
) {
	const roster = verifyReleaseMatchesDefinition(factoryId, release);
	const { definition, manifest, bound_version } = release;
	const byInstance = new Map(manifest.pane_manifest.map(entry => [entry.instance_id, entry.node_id]));
	const runBlockedPaths = [
		...blockedPaths,
		manifest.session_dir,
		manifest.project_cwd,
		...(manifest.factory_managed?.canonical_checkout ? [manifest.factory_managed.canonical_checkout] : []),
	];
	const observations = new Map<string, ResolvedNodeObservation>();
	const contexts = new Map<string, SharedNodeContext | undefined>();
	for (const entry of definition.agents) {
		const launched = roster.get(entry.node.node_id)!;
		const res = resolveNodeObservationWithContext(manifest, launched, byInstance, runBlockedPaths, options);
		observations.set(entry.node.node_id, res.observation);
		contexts.set(entry.node.node_id, res.context);
	}

	const entryByNode = new Map(definition.agents.map(entry => [entry.node.node_id, entry]));
	const orderedNodes: string[] = [];
	const visited = new Set<string>();
	const visiting = new Set<string>();
	const visit = (nodeId: string) => {
		if (visited.has(nodeId) || visiting.has(nodeId)) return;
		visiting.add(nodeId);
		const defEntry = entryByNode.get(nodeId);
		if (defEntry) {
			for (const src of inboundEdgesOf(defEntry.node)) visit(src);
		}
		visiting.delete(nodeId);
		visited.add(nodeId);
		orderedNodes.push(nodeId);
	};
	for (const entry of definition.agents) visit(entry.node.node_id);

	const depEdges: DependencyEdgeObservation[] = [];
	for (const nodeId of orderedNodes) {
		const entry = entryByNode.get(nodeId)!;
		const node = entry.node;
		const obs = observations.get(nodeId)!;
		const launched = roster.get(nodeId)!;
		const inbound = inboundEdgesOf(node);
		const sourceScope = (srcInst: string) => (manifest.topology === "graph" || manifest.review_plan ? srcInst : undefined);
		for (const srcNode of inbound) {
			const srcLaunched = roster.get(srcNode)!;
			const srcObs = observations.get(srcNode)!;
			const edgePolicy = inbound.length > 1
				? effectiveDependencyPolicy(node.join_policy ?? "all_success", node.dependency_policy)
				: (node.dependency_policy ?? "allow_partial");
			let handoffClaimed = false;
			let handoffRejectedReason: string | undefined;
			try {
				const handoffDestInstance = obs.expected?.instance_id ?? launched.instance_id;
				verifyRegularHandoffFiles(
					manifest.session_dir,
					obs.key,
					handoffDestInstance,
					srcLaunched.instance_id,
					srcObs.key,
					sourceScope(srcLaunched.instance_id),
				);
				const view = describeHandoff(manifest.session_dir, srcLaunched.instance_id, obs.key, {
					run_id: manifest.task_id,
					source_instance_id: srcLaunched.instance_id,
					destination: { node_id: node.node_id, instance_id: handoffDestInstance, attempt_id: manifest.review_plan ? obs.key : launched.attempt_id },
				}, sourceScope(srcLaunched.instance_id), handoffDestInstance);
				if (view?.problems.length) {
					throw new Error(view.problems[0]);
				}
				handoffClaimed = view?.state === "accepted";
				if (view?.rejections.length) {
					handoffRejectedReason = view.rejections.at(-1)?.reason;
				}
			} catch (error) {
				obs.status = "needs_attention";
				obs.status_text = STATUS_TEXT.needs_attention;
				obs.attempt_status = "needs_attention";
				obs.attempt_status_text = STATUS_TEXT.needs_attention;
				obs.parked = false;
				obs.handoff_error = true;
				const handoffDetail = formatDamageDetail(error, runBlockedPaths);
				if (!obs.damage_detail) {
					obs.damage_detail = handoffDetail;
					obs.damage_scope = "node";
				} else if (obs.damage_scope === "shared") {
					// Keep the node-specific handoff failure visible on the node row instead of letting shared damage mask it.
					obs.damage_detail = handoffDetail;
					obs.damage_scope = "node";
				} else if (!obs.damage_detail.includes(handoffDetail)) {
					obs.damage_detail = `${obs.damage_detail}; handoff: ${handoffDetail}`;
				}
				obs.in_progress = false;
				obs.reason = "Node handoff evidence is missing, damaged or contradictory.";
			}

			const closed = !handoffClaimed ? srcObs.review_rejected_closure : undefined;
			if (closed && (obs.status === "pending" || obs.status === "waiting")) {
				obs.status = "blocked";
				obs.status_text = STATUS_TEXT.blocked;
				obs.attempt_status = "blocked";
				obs.attempt_status_text = STATUS_TEXT.blocked;
				obs.upstream_closed = true;
				obs.in_progress = false;
				obs.raw_reason = closed.reason;
				obs.reason = sanitizeOperatorText(closed.reason, 1000, runBlockedPaths);
				obs.raw_causes = projectCauses(closed.causes);
				obs.causes = projectCauses(closed.causes, runBlockedPaths);
			} else if (!closed && !handoffClaimed && (obs.status === "pending" || obs.status === "waiting")) {
				const adm = decideAdmission({
					policy: edgePolicy,
					predecessor: { node_id: srcNode, execution: { state: srcObs.status, causes: srcObs.causes ?? [], reason: srcObs.reason } },
				});
				if (!adm.admit && adm.outcome === "blocked" && obs.status === "waiting") {
					obs.reason = sanitizeOperatorText(`Waiting for disposition (${adm.reason}).`, 1000, runBlockedPaths);
				} else if (handoffRejectedReason && obs.status === "waiting") {
					obs.reason = sanitizeOperatorText(`Waiting on handoff after rejection from ${srcNode}: ${handoffRejectedReason}`, 1000, runBlockedPaths);
				}
			}

			const sourceExecution: ExecutionState = srcObs.parked ? "waiting" : srcObs.status;
			const edgeState: EdgeState = closed ? "dead" : deriveEdgeState({
				sourceExecution,
				dependencyPolicy: edgePolicy,
				handoffClaimed,
			});
			depEdges.push({
				from: srcNode,
				to: node.node_id,
				kind: "dependency",
				dependency_policy: edgePolicy,
				state: edgeState,
			});
		}
	}

	return { roster, runBlockedPaths, observations, contexts, depEdges, bound_version, manifest, definition };
}

export type ResolvedRunObservations = ReturnType<typeof resolveRunObservations>;
