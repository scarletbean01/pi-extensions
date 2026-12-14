/** Deterministic non-model runner for `kind: "command"` nodes. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	appendCancellationDiagnostic, claimOutcome, DEFAULT_CANCEL_GRACE_MS, DEFAULT_DEPENDENCY_WAIT_MS, HEARTBEAT_STALE_MS, humanWaitStartedAt,
	readCancelRecordSafe, readOutcomeClaimSafe, readRunCancelRecordSafe, writeCancelRecord,
	type CancelIdentity, type ProgressSnapshot,
} from "./cancellation.ts";
import {
	enrichArtifactsWithProvenance, readUpstreamIndex, resultHash, taskInputPath,
	upstreamIndexPath, upsertUpstreamIndex, validateArtifactHashes, validateOutputContract, validateUpstreamAdmission,
	type ArtifactMetadata, type TaskInputRecord, type UpstreamIndex,
} from "./contracts.ts";
import { requiredChecksOf } from "./evidence.ts";
import { verifyManagedBoundReviewPlan } from "./factory-requests.ts";
import { acquireCheckoutObservation, riskLaneCheckoutPrerequisites, riskLaneCooperationGroup, type CheckoutObservationLease, type CheckoutObservationMode } from "./checkout-observation.ts";
import { evaluateDecisionApprovalRiskLane, captureLaneSnapshot, laneBeforePath, prepareLaneSnapshot, recordLaneObservationError, writePreparedLaneSnapshot } from "./lanes.ts";
import type { SnapshotOptions } from "./snapshot.ts";
import { blockingWriteScopeFailure, captureWriteScopeBefore, persistPreparedWriteScope, prepareWriteScopeCompletion, recordWriteScopeOnAttemptEnd, settleWriteScopeOnAbnormalEnd, writeScopeModeOf, type PreparedWriteScopeCompletion } from "./write-scope.ts";
import { createHost, type HostExecutor } from "./host.ts";
import {
	claimHandoff, claimJoinHandoff, evaluateHandoff, evaluateJoinHandoff, findPendingReleaseOffer, handoffClaimPath, handoffNotification,
	handoffOfferPath, handoffSourceScope, inputDigest, isLegacyClaim, latestReviewAttempt, offerHandoff,
	parseHandoffClaim, parseHandoffOffer, parseJoinHandoffClaim, recordHandoffRejection, reviewDeliveryClaimed, tryRecordHandoffTransportOutcome,
	sendViaUnixComs, type HandoffOffer,
} from "./handoff.ts";
import { resolveComsDeliveryWithFallback, tryPaneWake } from "./pane-wake.ts";
import {
	activeKey, admission, admissionForEdge, deliverySettled, evaluateJoinAdmission, evaluateSinglePredecessorStatus, executionOf,
	findStalledOwnershipHolders, graphAncestors, graphPredecessors, handoffOwnershipWait, hasHumanWait, hasLiveChainCheckoutWait, hasLiveCheckoutAdmissionWait,
	isCorruptDbError, isManagedWorker, isOfferResultFailure, isTransientDbError,
	latestUpstreamProgress, ownExpectation, ownershipExpectation, ownLoop, predecessorExpectation, predecessorKey,
	predecessorNode, processState, progressTimestamp, readUpstreamProgress, requireManagedTaskInput,
	resolveReadyHostMetadata, sourceExpectation, sourceKey, sourceNode, sourceRecord, upstreamHumanWait, verifyFactoryReleaseAuthority,
	liveCheckoutAdmissionWait,
	verifyStandaloneTaskInput, workingChainPredecessor, humanWait,
} from "./node-admission.ts";
import { executionFromResult, type CauseRef, type DispositionState } from "./outcomes.ts";
import {
	evaluateOwnershipDependencies, ownershipPath, ownershipRecord, parseOwnershipRecord, publishFailFast, readFailFast,
	type OwnershipState,
} from "./ownership.ts";
import {
	attemptKey, attemptNumber, deadLoopMembers, finalizeMemberAfterDecision, finalizeReview,
	readFinalization, reserveRevision, reviewLoopFor, reviewRoutes, reviewVerdict, revisionReserved, settleReviewFailure, type ReviewLoop,
} from "./review-loop.ts";
import {
	atomicJson, commandProcessGroupPath, completionRecord, delay, dispositionPath, dispositionRecord, errorMessage,
	failurePolicyOf, inboundEdgesOf, isRecord, killProcessGroup, parseCommandProcessGroupRecord, parseCompletion, parseDisposition, parseWorkerConfig,
	parseWorkerReady, pathEntryExists, processGroupAlive, processStartTime, publishExclusive, readJson, readRegularJsonNoSymlink,
	readyPath, resolveCommandWorkingDirectory, resultPath, validateCommandArgs, validateCommandString,
	type BootstrapResult, type CommandEvidence, type CommandProcessGroupRecord, type Disposition,
	type EdgeDeliveryState, type WorkerCompletion, type WorkerConfig, type WorkerReady,
} from "./session-store.ts";
import { evaluateNodeVerification } from "./verification.ts";

const MAX_STDOUT_CAPTURE_BYTES = 512 * 1024;
const MAX_EXCERPT_CHARS = 1000;
const MAX_STRUCTURED_DEPTH = 32;
const MAX_ENVELOPE_ITEMS = 64;

interface InboundComsMessage {
	sender_session?: string;
	content: string;
	ignoreSender?: boolean;
}

export interface CommandDriverOptions {
	skipComsServer?: boolean;
	sessionId?: string;
	sendComs?: (targetSession: string, prompt: string) => Promise<{ delivered: boolean; error?: string; msgId?: string }>;
	tryPaneWake?: typeof tryPaneWake;
	createHost?: typeof createHost;
	hostExec?: HostExecutor;
	env?: NodeJS.ProcessEnv;
	onShutdown?: () => void;
	pollMs?: number;
	killProcessGroup?: (pgid: number, graceMs: number, leaderStartTime?: string) => Promise<boolean>;
	processGroupAlive?: (pgid: number, leaderStartTime?: string) => boolean;
	writeProcessGroup?: (path: string, text: string, durable: boolean) => boolean;
	beforeOutcomeClaim?: () => void;
	/** Lets tests drive cancellation and predecessor polls independently of wall-clock timing. */
	scheduleIdlePoll?: (kind: "cancel" | "predecessor", tick: () => void, intervalMs: number) => ReturnType<typeof setInterval>;
	/** Test-only barrier awaited inside the pre-release loop before checking `release.json`. */
	holdRelease?: Promise<void>;
	/** Test-only snapshot options for write-scope observation. */
	snapshotOptions?: SnapshotOptions;
}

const ALLOWED_COMMAND_ENV_VARS = new Set([
	"PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TZ",
	"TMPDIR", "TMP", "TEMP", "PWD", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
]);
const ALLOWED_COMMAND_ENV_PREFIXES = ["LC_", "XDG_"];

export function buildCommandEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const filtered: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (ALLOWED_COMMAND_ENV_VARS.has(key) || ALLOWED_COMMAND_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
			filtered[key] = value;
		}
	}
	return filtered;
}

export function sanitizeExcerptControlChars(text: string): string {
	const normalized = text.replace(/\r\n?/g, "\n");
	let out = "";
	for (const ch of normalized) {
		if (ch === "\n" || ch === "\t") {
			out += ch;
			continue;
		}
		const cp = ch.codePointAt(0)!;
		if ((cp >= 0x00 && cp <= 0x1f) || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 || /\p{Cf}/u.test(ch)) {
			out += cp <= 0xff ? `\\x${cp.toString(16).padStart(2, "0")}` : `\\u${cp.toString(16).padStart(4, "0")}`;
			continue;
		}
		out += ch;
	}
	return out;
}

function clipCodePoints(text: string, maxCodePoints = MAX_EXCERPT_CHARS): string {
	const cps = Array.from(text);
	if (cps.length <= maxCodePoints) return text;
	return `${cps.slice(0, Math.max(0, maxCodePoints - 1)).join("")}…`;
}

function clipExcerpt(text: string): string | undefined {
	const sanitized = sanitizeExcerptControlChars(text).trim();
	if (!sanitized) return undefined;
	return clipCodePoints(sanitized, MAX_EXCERPT_CHARS);
}

function sanitizeAndClipString(text: string): string {
	return clipCodePoints(sanitizeExcerptControlChars(text), MAX_EXCERPT_CHARS);
}

function sanitizeStructuredValue(value: unknown, depth = 0): unknown {
	if (depth > MAX_STRUCTURED_DEPTH) {
		throw new Error(`Structured envelope exceeds maximum depth (${MAX_STRUCTURED_DEPTH})`);
	}
	if (typeof value === "string") return sanitizeAndClipString(value);
	if (Array.isArray(value)) {
		return value.slice(0, MAX_ENVELOPE_ITEMS).map(item => sanitizeStructuredValue(item, depth + 1));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		let count = 0;
		for (const key of Object.keys(value)) {
			if (key === "__proto__") continue;
			if (count >= MAX_ENVELOPE_ITEMS) break;
			count++;
			out[sanitizeAndClipString(key)] = sanitizeStructuredValue(value[key], depth + 1);
		}
		return out;
	}
	return value;
}

function validatePayloadDepthAndDropProto(value: unknown, depth = 0): unknown {
	if (depth > MAX_STRUCTURED_DEPTH) {
		throw new Error(`Structured envelope exceeds maximum depth (${MAX_STRUCTURED_DEPTH})`);
	}
	if (Array.isArray(value)) {
		return value.map(item => validatePayloadDepthAndDropProto(item, depth + 1));
	}
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			if (key === "__proto__") continue;
			out[key] = validatePayloadDepthAndDropProto(value[key], depth + 1);
		}
		return out;
	}
	return value;
}

function sanitizeEnvelopeStringList(items: unknown[] | undefined): string[] | undefined {
	if (!items) return undefined;
	const out: string[] = [];
	for (const item of items.slice(0, MAX_ENVELOPE_ITEMS)) {
		const sanitized = sanitizeStructuredValue(item);
		if (typeof sanitized === "string") {
			out.push(sanitized);
		} else if (sanitized !== undefined && sanitized !== null) {
			const encoded = JSON.stringify(sanitized);
			out.push(sanitizeAndClipString(encoded ?? String(sanitized)));
		}
	}
	return out;
}

function sanitizeEnvelopeMetadata(parsed: ParsedStdoutPayload): {
	metrics?: Record<string, number>;
	warnings?: string[];
	next_steps?: string[];
} {
	const warnings = sanitizeEnvelopeStringList(parsed.warnings);
	const next_steps = sanitizeEnvelopeStringList(parsed.next_steps);
	const metrics = parsed.metrics !== undefined ? (sanitizeStructuredValue(parsed.metrics) as Record<string, number>) : undefined;
	return { metrics, warnings, next_steps };
}

function discoverDeclaredArtifacts(
	contract: WorkerConfig["output_contract"] | undefined,
	projectCwd: string,
	sessionDir: string,
): ArtifactMetadata[] | undefined {
	if (!contract?.required_artifact_paths?.length) return undefined;
	const realProject = realpathSync(projectCwd);
	const realSession = existsSync(sessionDir) ? realpathSync(sessionDir) : undefined;
	const found: ArtifactMetadata[] = [];
	for (const reqPath of contract.required_artifact_paths) {
		const resolved = resolve(projectCwd, reqPath);
		if (!existsSync(resolved)) continue;
		try {
			const stat = statSync(resolved);
			if (!stat.isFile()) continue;
			const realTarget = realpathSync(resolved);
			const inProject = realTarget === realProject || realTarget.startsWith(realProject === "/" ? "/" : `${realProject}/`);
			const inSession = realSession !== undefined && (realTarget === realSession || realTarget.startsWith(`${realSession}/`));
			if (!inProject && !inSession) continue;
			found.push({ type: "file", path: reqPath, action: "created" });
		} catch { /* ignore unreadable path */ }
	}
	return found.length ? found : undefined;
}

interface ParsedStdoutPayload {
	isEnvelope: boolean;
	declaredStatus?: BootstrapResult["status"];
	summary?: string;
	detail?: string;
	outputs?: Record<string, unknown>;
	artifacts?: ArtifactMetadata[];
	metrics?: Record<string, number>;
	warnings?: string[];
	next_steps?: string[];
}

function parseStdoutJsonPayload(stdout: string): ParsedStdoutPayload {
	const trimmed = stdout.trim();
	if (!trimmed.startsWith("{")) return { isEnvelope: false };
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (!isRecord(parsed)) return { isEnvelope: false };
		const looksEnvelope = ("outputs" in parsed && isRecord(parsed.outputs))
			|| ("status" in parsed && ["success", "partial", "failure"].includes(String(parsed.status)) && typeof parsed.summary === "string");
		if (looksEnvelope) {
			const declaredStatus = (parsed.status === "success" || parsed.status === "partial" || parsed.status === "failure")
				? parsed.status : undefined;
			return {
				isEnvelope: true,
				...(declaredStatus ? { declaredStatus } : {}),
				...(typeof parsed.summary === "string" && parsed.summary.trim() ? { summary: parsed.summary } : {}),
				...(typeof parsed.detail === "string" ? { detail: parsed.detail } : {}),
				...(isRecord(parsed.outputs) ? { outputs: { ...parsed.outputs } } : {}),
				...(Array.isArray(parsed.artifacts) ? { artifacts: parsed.artifacts as ArtifactMetadata[] } : {}),
				...(isRecord(parsed.metrics) ? { metrics: parsed.metrics as Record<string, number> } : {}),
				...(Array.isArray(parsed.warnings) ? { warnings: parsed.warnings as string[] } : {}),
				...(Array.isArray(parsed.next_steps) ? { next_steps: parsed.next_steps as string[] } : {}),
			};
		}
		return { isEnvelope: false, outputs: { ...parsed } };
	} catch {
		return { isEnvelope: false };
	}
}

function parseCommandResultFromStdout(
	stdout: string,
	config: WorkerConfig,
	evidence: CommandEvidence,
	decisionLoop?: ReviewLoop,
): BootstrapResult {
	const parsed = parseStdoutJsonPayload(stdout);
	const defaultSummary = `Command ${config.command} exited with code 0`;
	let summary = parsed.summary !== undefined ? (clipExcerpt(parsed.summary) ?? defaultSummary) : defaultSummary;
	let detail = parsed.detail !== undefined
		? sanitizeExcerptControlChars(parsed.detail)
		: (evidence.stdout_excerpt ?? clipExcerpt(stdout) ?? `Command ${config.command} succeeded with no output.`);
	let outputs = parsed.outputs !== undefined
		? (validatePayloadDepthAndDropProto(parsed.outputs) as Record<string, unknown>)
		: undefined;
	let artifacts = parsed.artifacts !== undefined
		? (validatePayloadDepthAndDropProto(parsed.artifacts) as ArtifactMetadata[])
		: undefined;
	const { metrics, warnings, next_steps } = sanitizeEnvelopeMetadata(parsed);
	const declaredStatus = parsed.declaredStatus;

	if (artifacts === undefined) {
		artifacts = discoverDeclaredArtifacts(config.output_contract, config.project_cwd, config.session_dir);
	}

	const enrichedArtifacts = enrichArtifactsWithProvenance(artifacts, config.project_cwd, config.session_dir, {
		node_id: config.node_id,
		attempt_id: config.attempt_id ?? config.instance_id,
		instance_id: config.instance_id,
	});

	let status: BootstrapResult["status"] = declaredStatus && declaredStatus !== "success" ? "failure" : "success";
	if (status !== "success") {
		summary = `Command exited 0 with non-success status (${declaredStatus})`;
		if (decisionLoop && outputs) delete outputs[decisionLoop.field];
	} else if (decisionLoop) {
		if (parsed.outputs && Object.hasOwn(parsed.outputs, decisionLoop.field) && parsed.outputs[decisionLoop.field] !== decisionLoop.approve) {
			status = "failure";
			summary = `Command exited 0 but stdout output ${JSON.stringify(decisionLoop.field)} (${JSON.stringify(parsed.outputs[decisionLoop.field])}) contradicted approve verdict (${JSON.stringify(decisionLoop.approve)})`;
			detail = `${summary}\n${detail}`;
			if (outputs) delete outputs[decisionLoop.field];
		} else {
			outputs = { ...(outputs ?? {}), [decisionLoop.field]: decisionLoop.approve };
		}
	}

	const candidate: BootstrapResult = {
		agent_name: config.persona_name,
		node_id: config.node_id,
		status,
		summary,
		detail,
		...(enrichedArtifacts !== undefined ? { artifacts: enrichedArtifacts } : {}),
		...(outputs !== undefined && Object.keys(outputs).length > 0 ? { outputs } : {}),
		...(metrics !== undefined ? { metrics } : {}),
		...(warnings !== undefined ? { warnings } : {}),
		...(next_steps !== undefined ? { next_steps } : {}),
		command_evidence: evidence,
	};

	if (candidate.status === "success") {
		const blockers: string[] = [];
		if (config.output_contract) {
			blockers.push(...validateOutputContract(config.output_contract, candidate, config.project_cwd, config.session_dir));
		}
		blockers.push(...validateArtifactHashes(candidate.artifacts, config.project_cwd, config.session_dir, config.node_id));
		const requiredChecks = requiredChecksOf(config);
		if (requiredChecks.length || existsSync(join(config.session_dir, `${activeKey(config)}.verification.json`))) {
			const ver = evaluateNodeVerification(config.session_dir, config.instance_id, config.project_cwd, requiredChecks, config.task_id, activeKey(config));
			blockers.push(...ver.blockers);
			if (ver.summaries.length && !blockers.length) candidate.verification = ver.summaries;
		}
		if (blockers.length) {
			candidate.status = "failure";
			candidate.summary = `Command exited 0 but failed contract/verification: ${blockers.join("; ")}`;
			candidate.detail = `${candidate.summary}\n${detail}`;
			if (decisionLoop && candidate.outputs) {
				delete candidate.outputs[decisionLoop.field];
				if (Object.keys(candidate.outputs).length === 0) delete candidate.outputs;
			}
		}
	}

	return candidate;
}

function buildNonZeroDecisionResult(
	exitCode: number,
	stdoutText: string,
	stderrText: string,
	config: WorkerConfig,
	evidence: CommandEvidence,
	decisionLoop: ReviewLoop,
): BootstrapResult {
	const stdoutEx = evidence.stdout_excerpt;
	const stderrEx = evidence.stderr_excerpt;
	const excerptBlock = [stderrEx ? `stderr:\n${stderrEx}` : undefined, stdoutEx ? `stdout:\n${stdoutEx}` : undefined].filter(Boolean).join("\n\n");
	const expectedReject = decisionLoop.reject_exit_codes
		? decisionLoop.reject_exit_codes.includes(exitCode)
		: (exitCode >= 1 && exitCode <= 255);
	if (!expectedReject) {
		const why = `Command exited with unexpected code ${exitCode} (expected 0 or reject_exit_codes [${decisionLoop.reject_exit_codes!.join(", ")}])`;
		return {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, excerptBlock].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	}

	const parsed = parseStdoutJsonPayload(stdoutText);
	if (parsed.isEnvelope && parsed.declaredStatus && parsed.declaredStatus !== "success") {
		const why = `Command exited with code ${exitCode} and stdout envelope declared non-success status (${parsed.declaredStatus})`;
		return {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, excerptBlock].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	}
	if (parsed.outputs && Object.hasOwn(parsed.outputs, decisionLoop.field) && parsed.outputs[decisionLoop.field] !== decisionLoop.reject) {
		const why = `Command exited with code ${exitCode} but stdout output ${JSON.stringify(decisionLoop.field)} (${JSON.stringify(parsed.outputs[decisionLoop.field])}) contradicted reject verdict (${JSON.stringify(decisionLoop.reject)})`;
		return {
			agent_name: config.persona_name,
			node_id: config.node_id,
			status: "failure",
			summary: why,
			detail: [why, excerptBlock].filter(Boolean).join("\n"),
			command_evidence: evidence,
		};
	}

	const validatedOutputs = parsed.outputs !== undefined
		? (validatePayloadDepthAndDropProto(parsed.outputs) as Record<string, unknown>)
		: undefined;
	const outputs: Record<string, unknown> = { ...(validatedOutputs ?? {}), [decisionLoop.field]: decisionLoop.reject };
	const artifacts = parsed.artifacts !== undefined
		? (validatePayloadDepthAndDropProto(parsed.artifacts) as ArtifactMetadata[])
		: discoverDeclaredArtifacts(config.output_contract, config.project_cwd, config.session_dir);
	const enrichedArtifacts = enrichArtifactsWithProvenance(artifacts, config.project_cwd, config.session_dir, {
		node_id: config.node_id,
		attempt_id: config.attempt_id ?? config.instance_id,
		instance_id: config.instance_id,
	});
	const defaultSummary = `Command ${config.command} exited with code ${exitCode} (rejected: ${decisionLoop.reject})`;
	const summary = parsed.summary !== undefined
		? (clipExcerpt(parsed.summary) ?? defaultSummary)
		: defaultSummary;
	const clippedDetail = parsed.detail !== undefined ? clipExcerpt(parsed.detail) : undefined;
	const detail = parsed.detail !== undefined
		? [clippedDetail ?? `Command ${config.command} exited with code ${exitCode} (${decisionLoop.field}=${decisionLoop.reject})`, excerptBlock].filter(Boolean).join("\n\n")
		: [`Command ${config.command} exited with code ${exitCode} (${decisionLoop.field}=${decisionLoop.reject})`, excerptBlock].filter(Boolean).join("\n");
	const { metrics, warnings, next_steps: nextSteps } = sanitizeEnvelopeMetadata(parsed);

	const candidate: BootstrapResult = {
		agent_name: config.persona_name,
		node_id: config.node_id,
		status: "success",
		summary,
		detail,
		...(enrichedArtifacts !== undefined ? { artifacts: enrichedArtifacts } : {}),
		outputs,
		...(metrics !== undefined ? { metrics } : {}),
		...(warnings !== undefined ? { warnings } : {}),
		...(nextSteps !== undefined ? { next_steps: nextSteps } : {}),
		command_evidence: evidence,
	};

	const blockers: string[] = [];
	if (config.output_contract) {
		blockers.push(...validateOutputContract(config.output_contract, candidate, config.project_cwd, config.session_dir));
	}
	blockers.push(...validateArtifactHashes(candidate.artifacts, config.project_cwd, config.session_dir, config.node_id));
	if (blockers.length) {
		candidate.status = "failure";
		candidate.summary = `Command exited ${exitCode} but failed contract validation: ${blockers.join("; ")}`;
		candidate.detail = `${candidate.summary}\n${detail}`;
		delete candidate.outputs![decisionLoop.field];
		if (Object.keys(candidate.outputs!).length === 0) delete candidate.outputs;
	}
	return candidate;
}

export function createCommandDriver(configPath: string, options: CommandDriverOptions = {}) {
	let config = parseWorkerConfig(readJson<unknown>(configPath));
	if (config.kind !== "command") {
		throw new Error(`command-runner refuses non-command node ${config.node_id} (kind: ${config.kind ?? "agent"})`);
	}

	const sessionId = options.sessionId ?? (options.skipComsServer ? `session-${config.instance_id}` : `session-${config.instance_id}-${randomUUID().slice(0, 8)}`);
	let socketPath = "/tmp/fake-coms";
	let server: Server | undefined;
	let registryPath: string | undefined;

	let authoritativeBrief: { taskId: string; text: string; digest: string } | undefined;
	let released = false;
	let started = false;
	let completed = false;
	let delivered = false;
	let holdForAttention = false;
	let ownershipAdmitted = false;
	let checkoutAdmissionPending = false;
	let startedAt: number | undefined;
	let activityAt: number | undefined;
	let activeChild: ChildProcess | undefined;
	let activeChildPgid: number | undefined;
	let activeChildPgStartTime: string | undefined;
	let childCancelPromise: Promise<void> | undefined;
	let activeShutdownPromise: Promise<void> | undefined;
	let checkoutObservationLease: CheckoutObservationLease | undefined;
	let checkoutAdmitted = false;
	let checkoutWaitStartedAt: number | undefined;
	let checkoutWaitDiagnostic: string | undefined;
	const checkoutObservationError = () => checkoutObservationLease
		? checkoutObservationLease.observationError()
		: "Checkout observation lease was lost during the Attempt";
	let checkoutWaitAbort: AbortController | undefined;
	let stopped = false;

	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let cancelTimer: ReturnType<typeof setInterval> | undefined;
	let ownershipTimer: ReturnType<typeof setInterval> | undefined;
	let predecessorTimer: ReturnType<typeof setInterval> | undefined;
	let handoffRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let handoffRetryAttempts = 0;
	let transientWaitSince: number | undefined;

	const joinWakeSources = new Set<string>();
	const sent: Array<{ name: string; params: { target: string; prompt: string } }> = [];

	let settledResolve!: () => void;
	const settledPromise = new Promise<void>(resolveSettled => { settledResolve = resolveSettled; });
	const settleNow = () => {
		checkoutWaitAbort?.abort();
		stopTimers();
		closeComsServer();
		options.onShutdown?.();
		settledResolve();
	};

	const stopTimers = () => {
		for (const timer of [heartbeatTimer, cancelTimer, ownershipTimer, predecessorTimer]) {
			if (timer) clearInterval(timer);
		}
		if (handoffRetryTimer) {
			clearTimeout(handoffRetryTimer);
			handoffRetryTimer = undefined;
		}
		heartbeatTimer = cancelTimer = ownershipTimer = predecessorTimer = undefined;
		handoffRetryAttempts = 0;
		transientWaitSince = undefined;
	};
	const checkoutLoopFinalized = (cfg: WorkerConfig): boolean => {
		const loop = ownLoop(cfg);
		return !loop || Boolean(readFinalization(cfg.session_dir, cfg.task_id, loop, cfg.instance_id, cfg.topology))
			|| Boolean(readFinalization(cfg.session_dir, cfg.task_id, loop, loop.reviewer, cfg.topology));
	};
	const releaseCheckoutObservation = () => {
		checkoutObservationLease?.release();
		checkoutObservationLease = undefined;
		checkoutAdmitted = false;
	};
	const settleCheckoutObservation = (cfg: WorkerConfig) => {
		const group = cfg.lanes ? riskLaneCooperationGroup(cfg) : undefined;
		if (!group) {
			releaseCheckoutObservation();
			return;
		}
		checkoutObservationLease?.park();
		if (checkoutLoopFinalized(cfg)) {
			checkoutObservationLease?.releaseGroup();
			releaseCheckoutObservation();
			return;
		}
	};

	const closeComsServer = () => {
		if (server) {
			try { server.close(); } catch { /* ignore */ }
			server = undefined;
		}
		if (socketPath.startsWith(tmpdir()) && socketPath.endsWith(".sock")) {
			try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
		}
		if (registryPath) {
			try { rmSync(registryPath, { force: true }); } catch { /* ignore */ }
			registryPath = undefined;
		}
	};

	const pollIntervalMs = options.pollMs ?? 50;
	const scheduleIdlePoll: NonNullable<CommandDriverOptions["scheduleIdlePoll"]> =
		options.scheduleIdlePoll ?? ((_kind, tick, intervalMs) => setInterval(tick, intervalMs));
	const killPg = options.killProcessGroup ?? killProcessGroup;
	const pgAlive = options.processGroupAlive ?? processGroupAlive;
	const writePg = options.writeProcessGroup ?? publishExclusive;
	const inboundSources = inboundEdgesOf(config);

	const progressFile = () => join(config.session_dir, `${config.instance_id}.progress.json`);
	const errorFile = (cfg = config) => join(cfg.session_dir, `${activeKey(cfg)}.error.json`);
	const cancelIdentity = (cfg = config): CancelIdentity => ({
		run_id: cfg.task_id,
		node_id: cfg.node_id,
		persona_name: cfg.persona_name,
		...(cfg.attempt_id !== undefined ? { attempt_id: cfg.attempt_id } : {}),
		instance_id: cfg.instance_id,
	});

	const readCancellation = (cfg = config): { cancelled: boolean; reason?: string; error?: string } => {
		const expected = cancelIdentity(cfg);
		const claim = readOutcomeClaimSafe(cfg.session_dir, expected, activeKey(cfg));
		if (claim.error) return { cancelled: false, error: claim.error };
		if (claim.claim?.outcome === "completed") return { cancelled: false };
		const ff = readFailFast(cfg.session_dir, cfg.task_id, cfg.token);
		if (ff.error) return { cancelled: false, error: ff.error };
		const node = readCancelRecordSafe(cfg.session_dir, cfg.review_plan ? { ...expected, attempt_id: undefined } : expected);
		if (node.error) return { cancelled: false, error: node.error };
		const rec = node.record;
		if (rec && (!cfg.review_plan || !rec.identity.attempt_id || rec.identity.attempt_id === expected.attempt_id)) {
			return { cancelled: true, reason: rec.reason };
		}
		const run = readRunCancelRecordSafe(cfg.session_dir, cfg.task_id);
		if (run.error) return { cancelled: false, error: run.error };
		if (run.record) return { cancelled: true, reason: run.record.reason };
		if (claim.claim?.outcome === "cancelled") return { cancelled: true, reason: "Cancelled concurrently with completion" };
		if (ff.record && ff.record.cause.instance_id !== cfg.instance_id) {
			return { cancelled: true, reason: `Cancelled by fail-fast policy after ${ff.record.cause.node_id} failed: ${ff.record.cause.reason}` };
		}
		return { cancelled: false };
	};

	const readOutcomeClaim = (cfg = config) =>
		readOutcomeClaimSafe(cfg.session_dir, { ...cancelIdentity(cfg), attempt_id: cfg.attempt_id }, activeKey(cfg));

	const heartbeat = (cfg = config) => {
		if (stopped) return;
		const now = Date.now();
		const payload: ProgressSnapshot = {
			token: cfg.token,
			instance_id: cfg.instance_id,
			attempt_id: cfg.attempt_id,
			state: completed ? "completed" : started || checkoutAdmitted ? "working" : "waiting",
			...(startedAt !== undefined ? { started_at: startedAt } : {}),
			...(activityAt !== undefined ? { activity_at: activityAt } : {}),
			...(checkoutWaitStartedAt !== undefined ? { checkout_wait_since: checkoutWaitStartedAt } : {}),
			updated_at: now,
		};
		try { atomicJson(progressFile(), payload); } catch { /* ignore cleanup race */ }
	};

	const persistOwnership = (state: OwnershipState, cfg = config) => {
		if (!cfg.write_paths?.length && !cfg.read_paths?.length && !cfg.ownership_wait_for?.length && !existsSync(ownershipPath(cfg.session_dir, cfg.instance_id))) return;
		const path = ownershipPath(cfg.session_dir, cfg.instance_id);
		let prevAdmittedAt: string | undefined;
		let prevStartupSeen = false;
		if (existsSync(path)) {
			const existing = parseOwnershipRecord(readJson<unknown>(path), ownershipExpectation(cfg));
			prevAdmittedAt = existing.admitted_at;
			prevStartupSeen = existing.startup_seen === true;
		}
		const nowIso = new Date().toISOString();
		const record = ownershipRecord({
			identity: {
				run_id: cfg.task_id,
				node_id: cfg.node_id,
				persona_name: cfg.persona_name,
				attempt_id: cfg.review_plan ? attemptKey(cfg.review_plan, cfg.instance_id, 1) : (cfg.attempt_id ?? cfg.instance_id),
				instance_id: cfg.instance_id,
			},
			state,
			write_paths: cfg.write_paths ?? [],
			read_paths: cfg.read_paths ?? [],
			waiting_for: cfg.ownership_wait_for ?? [],
			startup_seen: state === "waiting" ? (started || prevStartupSeen) : false,
			admitted_at: state === "admitted" ? (prevAdmittedAt ?? nowIso) : prevAdmittedAt,
			released_at: state === "released" ? nowIso : undefined,
			updated_at: nowIso,
		});
		try { atomicJson(path, record); } catch { /* ignore */ }
	};

	const checkOwnership = () => evaluateOwnershipDependencies({
		sessionDir: config.session_dir,
		taskId: config.task_id,
		token: config.token,
		waitingFor: config.ownership_wait_for ?? [],
		topology: config.topology,
		reviewPlan: config.review_plan,
		lanes: config.lanes,
		instanceId: config.instance_id,
		roster: config.roster ?? [],
	});

	const tryAdmitOwnership = (): boolean => {
		if (!config.write_paths?.length && !config.read_paths?.length && !config.ownership_wait_for?.length) return true;
		const evalResult = checkOwnership();
		if (evalResult.admitted) {
			ownershipAdmitted = true;
			persistOwnership("admitted");
			return true;
		}
		ownershipAdmitted = false;
		persistOwnership("waiting");
		return false;
	};

	const settleWriteScopeAbnormal = (cfg: WorkerConfig, reason: string, writerMaySurvive = false) => {
		settleWriteScopeOnAbnormalEnd({
			sessionDir: cfg.session_dir,
			key: activeKey(cfg),
			instanceId: cfg.instance_id,
			attemptId: cfg.attempt_id ?? cfg.instance_id,
			mode: writeScopeModeOf(cfg),
			allowedPaths: cfg.write_scope_paths ?? cfg.write_paths ?? [],
			reason,
			...(writerMaySurvive ? { writerMaySurvive: true } : {}),
		});
	};

	const recordFailure = (message: string, cfg = config, writerMaySurvive = false) => {
		holdForAttention = true;
		settleWriteScopeAbnormal(cfg, message, writerMaySurvive);
		try { atomicJson(errorFile(cfg), { error: message }); } catch { /* ignore */ }
		if (failurePolicyOf(cfg) === "fail_fast") {
			try {
				publishFailFast({
					sessionDir: cfg.session_dir,
					taskId: cfg.task_id,
					token: cfg.token,
					cause: { node_id: cfg.node_id, instance_id: cfg.instance_id, state: "needs_attention", reason: message },
				});
			} catch { /* best effort */ }
		}
	};

	const settleReviewDisposition = (cfg: WorkerConfig, dispFile: string, settleOptions?: { suppressCapacityEscalation?: boolean }) => {
		if (!ownLoop(cfg) || !existsSync(dispFile)) return;
		try {
			const disposition = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
			if (disposition.state === "blocked" || disposition.state === "cancelled") {
				settleReviewFailure(cfg, disposition, undefined, settleOptions);
			}
		} catch (error) {
			recordFailure(`Review settlement failed: ${errorMessage(error)}`, cfg);
		}
	};

	const releaseOwnershipForDisposition = (dispFile: string, cfg = config) => {
		if (!ownershipAdmitted && (!cfg.predecessor || !existsSync(ownershipPath(cfg.session_dir, cfg.instance_id)))) return;
		try {
			const existing = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
			if (existing.state !== "needs_attention") persistOwnership("released", cfg);
		} catch { /* retain ownership if the existing disposition is unusable */ }
	};

	const endWithoutExecuting = (
		state: DispositionState,
		reason: string,
		causes: CauseRef[],
		errMsg?: string,
		commandEvidence?: CommandEvidence,
		cfg = config,
		settleOptions?: { suppressCapacityEscalation?: boolean; writerMaySurvive?: boolean },
	) => {
		const dispFile = dispositionPath(cfg.session_dir, activeKey(cfg));
		if (state !== "needs_attention" && (ownershipAdmitted || existsSync(ownershipPath(cfg.session_dir, cfg.instance_id)))) {
			try {
				persistOwnership("released", cfg);
			} catch (error) {
				const ownMsg = `Cannot release ownership record: ${errorMessage(error)}`;
				recordFailure(ownMsg, cfg);
				if (!existsSync(resultPath(cfg.session_dir, activeKey(cfg))) && !existsSync(dispFile)) {
					try {
						const record = dispositionRecord(cfg, "needs_attention", ownMsg, [{ node_id: cfg.node_id, state: "needs_attention", reason: ownMsg }], new Date().toISOString(), commandEvidence);
						if (cfg.review_plan) publishExclusive(dispFile, JSON.stringify(record, null, 2) + "\n", Boolean(cfg.factory_managed));
						else atomicJson(dispFile, record);
					} catch { /* ignore */ }
				}
				if (cfg !== config) config = cfg;
				completed = true;
				heartbeat(cfg);
				settleNow();
				return;
			}
		}
		if (!existsSync(resultPath(cfg.session_dir, activeKey(cfg))) && !existsSync(dispFile)) {
			try {
				const record = dispositionRecord(cfg, state, reason, causes, new Date().toISOString(), commandEvidence);
				if (cfg.review_plan) publishExclusive(dispFile, JSON.stringify(record, null, 2) + "\n", Boolean(cfg.factory_managed));
				else atomicJson(dispFile, record);
			} catch { /* ignore */ }
		}
		settleReviewDisposition(cfg, dispFile, settleOptions);
		settleWriteScopeAbnormal(cfg, reason, settleOptions?.writerMaySurvive);
		if (cfg !== config) config = cfg;
		completed = true;
		if (state === "needs_attention") {
			holdForAttention = true;
			try { atomicJson(errorFile(cfg), { error: errMsg ?? reason }); } catch { /* ignore */ }
		}
		if (!settleOptions?.writerMaySurvive) settleCheckoutObservation(cfg);
		heartbeat(cfg);
		settleNow();
	};

	const failClosedAttention = (message: string, commandEvidence?: CommandEvidence, cfg = config) => {
		if (cfg === config && completed) return;
		endWithoutExecuting(
			"needs_attention",
			message,
			[{ node_id: cfg.node_id, state: "needs_attention", reason: message }],
			message,
			commandEvidence,
			cfg,
			{ writerMaySurvive: true },
		);
	};

	const failClosedCancelError = (message: string, commandEvidence?: CommandEvidence, cfg = config) => {
		if (cfg === config && completed) return;
		recordFailure(message, cfg, true);
		endWithoutExecuting(
			"needs_attention",
			message,
			[{ node_id: cfg.node_id, state: "needs_attention", reason: message }],
			message,
			commandEvidence,
			cfg,
			{ writerMaySurvive: true },
		);
	};

	const attachCheckoutWaitDiagnostic = (cfg = config): string | undefined => {
		if (cfg !== config || !checkoutWaitAbort || !checkoutWaitDiagnostic) return;
		const diagnostic = checkoutWaitDiagnostic;
		try { appendCancellationDiagnostic(cfg.session_dir, cancelIdentity(cfg), diagnostic); } catch { /* disposition may still carry the diagnostic */ }
		const dispFile = dispositionPath(cfg.session_dir, activeKey(cfg));
		if (existsSync(dispFile)) {
			try {
				const existing = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
				if (existing.state === "cancelled" && !existing.reason.includes(diagnostic)) {
					atomicJson(dispFile, { ...existing, reason: `${existing.reason} (${diagnostic})` }, Boolean(cfg.factory_managed));
				}
			} catch { /* leave unusable or foreign dispositions untouched */ }
		}
		return diagnostic;
	};

	const recordCancelled = (reason: string, commandEvidence?: CommandEvidence, settled = false, cfg = config) => {
		if (!cfg || (cfg === config && completed)) return;
		if (cfg === config && started && !settled && reason.startsWith("Cancelled by fail-fast policy") && !commandEvidence) return;
		if (existsSync(resultPath(cfg.session_dir, activeKey(cfg)))) {
			if (cfg === config) {
				completed = true;
				settleNow();
			}
			return;
		}
		try {
			const claim = claimOutcome(cfg.session_dir, cancelIdentity(cfg), "cancelled", new Date().toISOString(), activeKey(cfg));
			if (!claim.won && claim.claim.outcome !== "cancelled") return;
		} catch (error) {
			recordFailure(`unusable outcome claim: ${errorMessage(error)}`, cfg);
			if (cfg !== config) config = cfg;
			completed = true;
			settleNow();
			return;
		}
		const ff = reason.startsWith("Cancelled by fail-fast policy")
			? readFailFast(cfg.session_dir, cfg.task_id, cfg.token).record : undefined;
		const causes: CauseRef[] = ff ? [{ node_id: ff.cause.node_id, state: ff.cause.state, reason: ff.cause.reason }] : [];
		const checkoutDiagnostic = attachCheckoutWaitDiagnostic(cfg);
		const visibleReason = checkoutDiagnostic ? `${reason} (${checkoutDiagnostic})` : reason;
		endWithoutExecuting("cancelled", visibleReason, causes, undefined, commandEvidence, cfg);
	};

	const sendNotification = async (dest: string, content: string): Promise<{ delivered: boolean; error?: string; msgId?: string }> => {
		const targetReady = readyPath(config.session_dir, dest);
		let targetSession = `session-${dest}`;
		if (existsSync(targetReady)) {
			try {
				const r = parseWorkerReady(readJson<unknown>(targetReady));
				targetSession = r.session_id;
			} catch { /* fallback */ }
		}
		sent.push({ name: "coms_send", params: { target: targetSession, prompt: content } });
		if (options.sendComs) return options.sendComs(targetSession, content);
		if (options.skipComsServer) return { delivered: true, msgId: `cmd-${randomUUID().slice(0, 8)}` };
		return sendViaUnixComs({
			comsDir: config.coms_dir,
			comsProject: config.coms_project,
			senderSessionId: sessionId,
			senderEndpoint: socketPath,
			senderName: config.instance_id,
			senderCwd: config.project_cwd,
			targetSessionOrInstance: dest,
			prompt: content,
			msgIdPrefix: "cmd",
			env: options.env ?? process.env,
		});
	};

	const runSpawnedCommand = async (): Promise<{ result?: BootstrapResult; cancelledReason?: string; cancelErrorReason?: string; terminationAttentionReason?: string; evidence: CommandEvidence } | undefined> => {
		const cmd = validateCommandString(config.command, `command for ${config.node_id}`);
		const args = validateCommandArgs(config.args, `args for ${config.node_id}`);
		const wd = resolveCommandWorkingDirectory(config.project_cwd, config.working_directory ?? config.project_cwd, `working_directory for ${config.node_id}`);

		const key = activeKey(config);
		const pgFile = commandProcessGroupPath(config.session_dir, key);
		if (pathEntryExists(pgFile)) {
			throw new Error(`Command process group record already exists for ${key}`);
		}
		const loop = ownLoop(config);
		const inbound = inboundEdgesOf(config);
		const revising = Boolean(loop && attemptNumber(config.attempt_id) > 1);
		const predSources = revising && config.predecessor && !inbound.includes(config.predecessor)
			? [...inbound, config.predecessor]
			: inbound;
		const predecessorsMap: Record<string, string> = {};
		for (const src of predSources) {
			const srcNode = sourceNode(config, src);
			const srcLoop = reviewLoopFor(config.review_plan, src);
			const fin = srcLoop && srcLoop !== loop
				? readFinalization(config.session_dir, config.task_id, srcLoop, src)
				: undefined;
			const sKey = sourceKey(config, src, fin ? attemptNumber(fin.attempt_id) : undefined);
			predecessorsMap[srcNode] = resultPath(config.session_dir, sKey);
		}
		const inputKey = attemptKey(config.review_plan, config.instance_id);
		const env: NodeJS.ProcessEnv = {
			...buildCommandEnv(process.env),
			PWD: wd,
			BOOTSTRAP_TASK_ID: config.task_id,
			BOOTSTRAP_NODE_ID: config.node_id,
			BOOTSTRAP_INSTANCE_ID: config.instance_id,
			BOOTSTRAP_ATTEMPT_ID: config.attempt_id ?? key,
			BOOTSTRAP_SESSION_DIR: config.session_dir,
			BOOTSTRAP_PROJECT_CWD: config.project_cwd,
			BOOTSTRAP_WORKING_DIRECTORY: wd,
			BOOTSTRAP_TASK_INPUT_PATH: taskInputPath(config.session_dir, inputKey),
			BOOTSTRAP_UPSTREAM_INDEX_PATH: upstreamIndexPath(config.session_dir),
			BOOTSTRAP_PREDECESSOR_PATHS: JSON.stringify(predecessorsMap),
		};

		const requestedObservationMode: CheckoutObservationMode = config.lanes || writeScopeModeOf(config) === "blocking" ? "exclusive" : "shared";
		const requestedObservationGroup = config.lanes ? riskLaneCooperationGroup(config) : undefined;
		try {
			if (checkoutObservationLease) releaseCheckoutObservation();
			if (!checkoutObservationLease) {
				const waitController = new AbortController();
				checkoutWaitAbort = waitController;
				try {
					checkoutObservationLease = await acquireCheckoutObservation({
						projectCwd: config.project_cwd,
						sessionDir: config.session_dir,
						runId: config.task_id,
						nodeId: config.node_id,
						instanceId: config.instance_id,
						attemptId: config.attempt_id ?? config.instance_id,
						mode: requestedObservationMode,
						...(requestedObservationGroup ? { cooperationGroup: requestedObservationGroup } : {}),
						hasLaneBaseline: Boolean(loop && pathEntryExists(laneBeforePath(config.session_dir, loop.reviewer, 1))),
						ready: riskLaneCheckoutPrerequisites(config),
						onWait: diagnostic => {
							if (checkoutWaitDiagnostic === diagnostic) return;
							checkoutWaitDiagnostic = diagnostic;
							checkoutWaitStartedAt = diagnostic === undefined ? undefined : Date.now();
							heartbeat();
						},
						onAdmitted: () => {
							checkoutAdmitted = true;
							checkoutWaitDiagnostic = undefined;
							checkoutWaitStartedAt = undefined;
							activityAt = Date.now();
							heartbeat();
						},
						signal: waitController.signal,
					});
				} finally {
					if (checkoutWaitAbort === waitController) checkoutWaitAbort = undefined;
					checkoutWaitStartedAt = undefined;
					checkoutWaitDiagnostic = undefined;
					heartbeat();
				}
			}
		} catch (error) {
			if (completed || stopped) return;
			recordWriteScopeOnAttemptEnd({
				sessionDir: config.session_dir,
				projectCwd: config.project_cwd,
				key: activeKey(config),
				instanceId: config.instance_id,
				attemptId: config.attempt_id ?? config.instance_id,
				mode: writeScopeModeOf(config),
				allowedPaths: config.write_scope_paths ?? config.write_paths ?? [],
			});
			throw new Error(`Checkout observation unavailable: ${errorMessage(error)}`);
		}
		const maySpawn = () => {
			if (completed || stopped) {
				releaseCheckoutObservation();
				return false;
			}
			const terminalClaim = readOutcomeClaim();
			const cancel = readCancellation();
			const error = terminalClaim.error ?? cancel.error;
			if (error) {
				releaseCheckoutObservation();
				failClosedCancelError(error);
				return false;
			}
			if (cancel.cancelled || pathEntryExists(join(config.session_dir, "abort.json"))) {
				releaseCheckoutObservation();
				recordCancelled(cancel.reason ?? "Run or node cancelled");
				return false;
			}
			if (terminalClaim.claim || pathEntryExists(resultPath(config.session_dir, key)) || pathEntryExists(dispositionPath(config.session_dir, key)) || (loop && checkoutLoopFinalized(config))) {
				releaseCheckoutObservation();
				completed = true;
				settleNow();
				return false;
			}
			return true;
		};
		if (!maySpawn()) return;
		if (!checkOwnership().admitted) {
			releaseCheckoutObservation();
			throw new Error("Command ownership admission was lost while waiting for checkout observation");
		}
		if (config.lanes && loop?.target === config.instance_id && !pathEntryExists(laneBeforePath(config.session_dir, loop.reviewer, attemptNumber(config.attempt_id)))) {
			try {
				captureLaneSnapshot({
					sessionDir: config.session_dir,
					kind: "before",
					runId: config.task_id,
					reviewer: loop.reviewer,
					nodeId: config.node_id,
					attempt: attemptNumber(config.attempt_id),
					projectCwd: config.project_cwd,
					durable: Boolean(config.factory_managed),
				});
			} catch {
				// Fail closed on missing baseline snapshot when the decision node evaluates risk lanes.
			}
		}

		try {
			captureWriteScopeBefore({
				sessionDir: config.session_dir,
				projectCwd: config.project_cwd,
				key: activeKey(config),
				instanceId: config.instance_id,
				attemptId: config.attempt_id ?? config.instance_id,
				snapshotOptions: options.snapshotOptions,
			});
		} catch { /* warning-only observation best-effort */ }
		if (!maySpawn()) return;
		if (pathEntryExists(pgFile)) {
			releaseCheckoutObservation();
			throw new Error(`Command process group record already exists for ${key}`);
		}

		const startedIso = new Date().toISOString();
		const startMs = Date.now();
		started = true;
		checkoutAdmitted = false;
		handoffRetryAttempts = 0;
		transientWaitSince = undefined;
		startedAt = startMs;
		activityAt = startMs;
		heartbeat();

		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let capturedStdoutLen = 0;
		let capturedStderrLen = 0;
		let spawnError: string | undefined;
		let cancelledReason: string | undefined;
		let cancelErrorReason: string | undefined;
		let timedOutReason: string | undefined;
		let pgKilled = false;

		let spawnedPid: number | undefined;
		let pgStartTime: string | undefined;
		const childResult = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolveExec => {
			let settled = false;
			let child: ChildProcess;
			try {
				child = spawn(cmd, args, {
					cwd: wd,
					shell: false,
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
					env,
				});
			} catch (error) {
				spawnError = errorMessage(error);
				resolveExec({ exitCode: null, signal: null });
				return;
			}
			activeChild = child;
			activeChildPgid = child.pid;
			spawnedPid = child.pid;
			if (child.pid) {
				pgStartTime = processStartTime(child.pid);
				activeChildPgStartTime = pgStartTime;
			}

			let execWatcher: ReturnType<typeof setInterval> | undefined;
			const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
				if (settled) return;
				settled = true;
				if (execWatcher) clearInterval(execWatcher);
				activeChild = undefined;
				activeChildPgid = undefined;
				activeChildPgStartTime = undefined;
				resolveExec({ exitCode, signal });
			};

			let closeResolve!: () => void;
			const closePromise = new Promise<void>(resolveClose => { closeResolve = resolveClose; });
			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				activityAt = Date.now();
				if (capturedStdoutLen < MAX_STDOUT_CAPTURE_BYTES) {
					const slice = chunk.subarray(0, MAX_STDOUT_CAPTURE_BYTES - capturedStdoutLen);
					stdoutChunks.push(slice);
					capturedStdoutLen += slice.length;
				}
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				activityAt = Date.now();
				if (capturedStderrLen < MAX_STDOUT_CAPTURE_BYTES) {
					const slice = chunk.subarray(0, MAX_STDOUT_CAPTURE_BYTES - capturedStderrLen);
					stderrChunks.push(slice);
					capturedStderrLen += slice.length;
				}
			});
			child.on("error", err => {
				spawnError = errorMessage(err);
				closeResolve();
				finish(null, null);
			});
			child.on("close", (code, sig) => {
				closeResolve();
				finish(code, sig);
			});

			const triggerKill = async (why: { cancel?: string; cancelError?: string; timeout?: string; immediate?: boolean }) => {
				if (childCancelPromise) return;
				if (why.cancelError) cancelErrorReason = why.cancelError;
				if (why.cancel) cancelledReason = why.cancel;
				if (why.timeout) timedOutReason = why.timeout;
				childCancelPromise = (async () => {
					if (child.pid) {
						const grace = why.immediate ? 0 : (config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS);
						pgKilled = await killPg(child.pid, grace, pgStartTime);
						if (child.exitCode === null && child.signalCode === null) {
							await Promise.race([closePromise, delay(1500)]);
						}
					}
					finish(child.exitCode, child.signalCode);
				})();
			};

			if (child.pid) {
				const pgRecord: CommandProcessGroupRecord = {
					version: 1,
					identity: {
						run_id: config.task_id,
						node_id: config.node_id,
						persona_name: config.persona_name,
						attempt_id: config.attempt_id ?? key,
						instance_id: config.instance_id,
					},
					pgid: child.pid,
					...(pgStartTime !== undefined ? { start_time: pgStartTime } : {}),
					started_at: startedIso,
				};
				try {
					checkoutObservationLease?.trackProcessGroup(child.pid, pgStartTime);
					const published = writePg(pgFile, JSON.stringify(pgRecord, null, 2) + "\n", Boolean(config.factory_managed));
					if (!published) {
						void triggerKill({ cancelError: `Command process group record already exists for ${key}`, immediate: true });
						return;
					}
				} catch (error) {
					void triggerKill({ cancelError: `Failed to persist command process group record: ${errorMessage(error)}`, immediate: true });
					return;
				}
			}

			execWatcher = setInterval(() => {
				const cancel = readCancellation();
				if (cancel.error) {
					void triggerKill({ cancelError: `Cancellation check failed closed: ${cancel.error}` });
					return;
				}
				if (cancel.cancelled) {
					void triggerKill({ cancel: cancel.reason ?? "Run or node cancelled" });
					return;
				}
				if (config.task_timeout_ms !== undefined && Date.now() - startMs >= config.task_timeout_ms) {
					void triggerKill({ timeout: `Command duration deadline exceeded (${config.task_timeout_ms}ms)` });
				}
			}, Math.min(pollIntervalMs, 50));
			execWatcher.unref?.();
		});

		if (childCancelPromise) {
			await childCancelPromise;
			childCancelPromise = undefined;
		}
		let survivingGroup = false;
		if (spawnedPid && pgAlive(spawnedPid, pgStartTime)) {
			pgKilled = await killPg(spawnedPid, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, pgStartTime);
			survivingGroup = !pgKilled || pgAlive(spawnedPid, pgStartTime);
		} else if (spawnedPid && (cancelledReason || cancelErrorReason || timedOutReason)) {
			survivingGroup = pgAlive(spawnedPid, pgStartTime);
		}

		const finishedIso = new Date().toISOString();
		const durationMs = Math.max(0, Date.now() - startMs);
		const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
		const stderrText = Buffer.concat(stderrChunks).toString("utf8");
		// A missing exit observation alone with a verified-dead process group (!survivingGroup) cannot leave
		// a live writer in the group, so it keeps the failure/release path without holding ownership.
		const missingExitObservation = !spawnError && childResult.exitCode === null && childResult.signal === null;
		const terminationError = survivingGroup
			? "command process group termination could not be confirmed"
			: missingExitObservation
			? "command exited without exit code or signal observation"
			: undefined;
		const stdoutExcerpt = clipExcerpt(stdoutText);
		const stderrExcerpt = clipExcerpt(stderrText);
		const evidence: CommandEvidence = {
			version: 1,
			command: cmd,
			args: [...args],
			working_directory: wd,
			exit_code: childResult.exitCode,
			signal: childResult.signal,
			started_at: startedIso,
			finished_at: finishedIso,
			duration_ms: durationMs,
			...(spawnError ? { spawn_error: spawnError } : {}),
			...(terminationError ? { termination_error: terminationError } : {}),
			...(spawnedPid ? { process_group_id: spawnedPid } : {}),
			...(pgKilled ? { process_group_killed: true } : {}),
			stdout_bytes: stdoutBytes,
			stderr_bytes: stderrBytes,
			...(stdoutExcerpt ? { stdout_excerpt: stdoutExcerpt } : {}),
			...(stderrExcerpt ? { stderr_excerpt: stderrExcerpt } : {}),
		};

		if (survivingGroup) {
			try { checkoutObservationLease?.keepForSurvivingWriter(); }
			catch { /* an unreadable registry already fails closed */ }
		} else if (cancelErrorReason) {
			settleCheckoutObservation(config);
		}
		if (cancelErrorReason) {
			return { cancelErrorReason, evidence };
		}
		if (cancelledReason) {
			if (survivingGroup || (spawnedPid && pgAlive(spawnedPid, pgStartTime))) {
				return {
					cancelErrorReason: `Cancellation did not confirm process group ${spawnedPid} termination`,
					evidence,
				};
			}
			return { cancelledReason, evidence };
		}
		if (survivingGroup) {
			const phase = timedOutReason
				? `after timeout (${timedOutReason})`
				: childResult.signal !== null
				? `after signal ${childResult.signal}`
				: `after exit code ${childResult.exitCode ?? "unknown"}`;
			const resolution = isManagedWorker(config)
				? `kill process group ${spawnedPid} by hand, verify it has exited, then clear the hold with /factory clear`
				: `inspect process group ${spawnedPid} and run bootstrap_cleanup to stop and verify it before releasing ownership`;
			return {
				terminationAttentionReason: `Command process group ${spawnedPid} termination could not be confirmed ${phase}; ${resolution}`,
				evidence,
			};
		}

		const decisionLoop = loop && loop.reviewer === config.instance_id ? loop : undefined;
		let result: BootstrapResult;
		if (timedOutReason) {
			result = {
				agent_name: config.persona_name,
				node_id: config.node_id,
				status: "failure",
				summary: timedOutReason,
				detail: [timedOutReason, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
				command_evidence: evidence,
			};
		} else if (spawnError || terminationError || childResult.signal !== null) {
			const why = spawnError
				? `Command failed to spawn (${cmd}): ${spawnError}`
				: terminationError
				? `Command termination could not be confirmed (${cmd}): ${terminationError}`
				: `Command killed by signal ${childResult.signal}`;
			result = {
				agent_name: config.persona_name,
				node_id: config.node_id,
				status: "failure",
				summary: why,
				detail: [why, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
				command_evidence: evidence,
			};
		} else {
			try {
				if (childResult.exitCode !== 0) {
					if (decisionLoop && childResult.exitCode !== null) {
						result = buildNonZeroDecisionResult(childResult.exitCode, stdoutText, stderrText, config, evidence, decisionLoop);
					} else {
						const why = `Command exited with code ${childResult.exitCode}`;
						result = {
							agent_name: config.persona_name,
							node_id: config.node_id,
							status: "failure",
							summary: why,
							detail: [why, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
							command_evidence: evidence,
						};
					}
				} else {
					result = parseCommandResultFromStdout(stdoutText, config, evidence, decisionLoop);
				}
			} catch (envelopeErr) {
				const why = `Command stdout envelope is invalid: ${errorMessage(envelopeErr)}`;
				result = {
					agent_name: config.persona_name,
					node_id: config.node_id,
					status: "failure",
					summary: why,
					detail: [why, stderrExcerpt, stdoutExcerpt].filter(Boolean).join("\n"),
					command_evidence: evidence,
				};
			}
		}
		return { result, evidence };
	};

	const stripDecisionVerdict = (candidate: BootstrapResult, field: string) => {
		if (!candidate.outputs) return;
		delete candidate.outputs[field];
		if (Object.keys(candidate.outputs).length === 0) delete candidate.outputs;
	};

	const executeAdmittedCommand = async () => {
		if (completed || started || checkoutAdmissionPending) return;
		checkoutAdmissionPending = true;
		let execution: Awaited<ReturnType<typeof runSpawnedCommand>>;
		try { execution = await runSpawnedCommand(); }
		catch (error) { checkoutAdmissionPending = false; throw error; }
		checkoutAdmissionPending = false;
		if (!execution) return;
		const { result, cancelledReason, cancelErrorReason, terminationAttentionReason, evidence } = execution;
		if (cancelErrorReason) {
			failClosedCancelError(cancelErrorReason, evidence);
			return;
		}
		if (terminationAttentionReason) {
			// Do not write a success or failure result (even on exit 0 with a valid contract) because a
			// surviving process in the group may still mutate outputs or write_paths; hold ownership until verified dead.
			failClosedAttention(terminationAttentionReason, evidence);
			return;
		}
		if (cancelledReason) {
			recordCancelled(cancelledReason, evidence, true);
			return;
		}
		if (!result) return;

		const loop = ownLoop(config);
		const reviewer = loop?.reviewer === config.instance_id;
		const attempt = attemptNumber(config.attempt_id);
		const durableReview = Boolean(config.factory_managed);
		let preparedWriteScope: PreparedWriteScopeCompletion | undefined;
		try {
			preparedWriteScope = prepareWriteScopeCompletion({
				sessionDir: config.session_dir,
				projectCwd: config.project_cwd,
				key: activeKey(config),
				instanceId: config.instance_id,
				attemptId: config.attempt_id ?? config.instance_id,
				mode: writeScopeModeOf(config),
				allowedPaths: config.write_scope_paths ?? config.write_paths ?? [],
				snapshotOptions: options.snapshotOptions,
				checkObservation: checkoutObservationError,
			});
		} catch { /* blocking mode treats missing evidence as unverified */ }
		let writeScopeFailureReason = writeScopeModeOf(config) === "blocking"
			? blockingWriteScopeFailure(preparedWriteScope?.record.assessment)
			: undefined;
		const applyWriteScopeFailure = () => {
			if (!writeScopeFailureReason) return;
			result.status = "failure";
			if (result.summary !== writeScopeFailureReason) {
				result.summary = writeScopeFailureReason;
				result.detail = `${writeScopeFailureReason}\n${result.detail}`;
			}
			if (loop && result.outputs) delete result.outputs[loop.field];
		};
		applyWriteScopeFailure();

		let ranApprovalLaneGate = false;
		if (config.lanes && loop && reviewer && result.status === "success" && reviewVerdict(loop, result) === "approve") {
			ranApprovalLaneGate = true;
			const gate = evaluateDecisionApprovalRiskLane({
				sessionDir: config.session_dir,
				runId: config.task_id,
				projectCwd: config.project_cwd,
				lanes: config.lanes,
				reviewPlan: config.review_plan,
				loopMembers: loop.members,
				reviewerInstance: loop.reviewer,
				nodeId: config.node_id,
				instanceId: config.instance_id,
				attempt,
				factoryManaged: config.factory_managed,
				intervention: undefined,
				decisionApprovedByHuman: false,
				requiredChecks: config.required_checks,
				outputContract: config.output_contract,
				upstreamContracts: config.upstream_contracts,
				durable: durableReview,
				checkObservation: checkoutObservationError,
			});
			if (gate.outcome === "blocked") {
				try {
					if (preparedWriteScope) persistPreparedWriteScope(preparedWriteScope);
				} catch { /* warning-only observation best-effort */ }
				endWithoutExecuting("blocked", gate.blocked.reason, gate.blocked.causes, gate.blocked.reason, evidence, config, { suppressCapacityEscalation: true });
				return;
			}
			if (gate.outcome === "check_blockers" || gate.outcome === "needs_human") {
				result.status = "failure";
				result.summary = gate.message;
				result.detail = `${gate.message}\n${result.detail}`;
				stripDecisionVerdict(result, loop.field);
			}
		}

		let preparedAfter: ReturnType<typeof prepareLaneSnapshot> | undefined;
		const laneObservationError = !ranApprovalLaneGate && config.lanes && loop && reviewer
			? checkoutObservationError()
			: undefined;
		if (!writeScopeFailureReason && config.lanes && loop && reviewer) {
			try {
				preparedAfter = prepareLaneSnapshot({
					sessionDir: config.session_dir,
					kind: "after",
					runId: config.task_id,
					reviewer: loop.reviewer,
					nodeId: config.node_id,
					attempt,
					projectCwd: config.project_cwd,
					durable: durableReview,
				});
			} catch (error) {
				result.status = "failure";
				const msg = `Failed to capture post-attempt risk-lane snapshot: ${errorMessage(error)}`;
				result.summary = msg;
				result.detail = `${msg}\n${result.detail}`;
				stripDecisionVerdict(result, loop.field);
			}
		}

		const key = activeKey(config);
		const path = resultPath(config.session_dir, key);
		try {
			options.beforeOutcomeClaim?.();
			const claim = claimOutcome(config.session_dir, cancelIdentity(), "completed", new Date().toISOString(), key, durableReview);
			if (!claim.won) {
				const cancel = readCancellation();
				if (cancel.error) {
					failClosedCancelError(`Outcome claim lost amid damaged cancellation record: ${cancel.error}`, evidence);
				} else {
					recordCancelled(cancel.reason ?? "Cancelled concurrently with command completion", evidence, true);
				}
				return;
			}
		} catch (error) {
			failClosedCancelError(`unusable outcome claim: ${errorMessage(error)}`, evidence);
			return;
		}

		if (laneObservationError) {
			try {
				recordLaneObservationError(config.session_dir, loop!.reviewer, attempt, config.task_id, laneObservationError, durableReview);
			} catch { /* best effort on non-approving attempt */ }
		}
		if (preparedAfter) {
			try {
				writePreparedLaneSnapshot(preparedAfter);
			} catch (error) {
				result.status = "failure";
				const msg = `Failed to persist post-attempt risk-lane snapshot: ${errorMessage(error)}`;
				result.summary = msg;
				result.detail = `${msg}\n${result.detail}`;
				if (loop) stripDecisionVerdict(result, loop.field);
			}
		}
		if (preparedWriteScope) {
			try {
				persistPreparedWriteScope(preparedWriteScope, config.node_id, durableReview);
			} catch (error) {
				if (writeScopeModeOf(config) === "blocking") {
					writeScopeFailureReason = `Write scope unverified: evidence could not be persisted (${errorMessage(error)})`;
					applyWriteScopeFailure();
				}
			}
		}

		const completion = completionRecord(config, result, "pending", new Date().toISOString());
		if (writeScopeFailureReason) completion.handoff_suppression = "write_scope";
		atomicJson(path, completion);
		try {
			if (existsSync(join(config.session_dir, "upstream-index.json"))) {
				await upsertUpstreamIndex(config.session_dir, config.task_id, {
					kind: "command",
					node_id: config.node_id,
					persona_name: config.persona_name,
					attempt_id: config.attempt_id ?? config.instance_id,
					instance_id: config.instance_id,
					...(config.step !== undefined ? { step: config.step } : {}),
					status: completion.result.status,
					summary: completion.result.summary,
					completed_at: completion.completed_at,
					result_path: path,
					result_hash: resultHash(completion.result),
					...(completion.result.outputs ? { outputs: completion.result.outputs } : {}),
					...(completion.result.artifacts ? { artifacts: completion.result.artifacts } : {}),
					...(completion.result.verification ? { verification: completion.result.verification } : {}),
				});
			}

			completed = true;
			if (predecessorTimer) { clearInterval(predecessorTimer); predecessorTimer = undefined; }
			if (!loop || !config.write_paths?.length) persistOwnership("released");
			const publishFailure = (reason: string) => {
				if (failurePolicyOf(config) !== "fail_fast") return;
				try {
					publishFailFast({
						sessionDir: config.session_dir,
						taskId: config.task_id,
						token: config.token,
						cause: { node_id: config.node_id, instance_id: config.instance_id, state: "failed", reason },
					});
				} catch { /* best effort */ }
			};
			if (result.status === "failure") publishFailure(result.summary);

			// Deliberately omit contracts.ts's roster fallback: team runs share a roster with no deliverable outbound edges.
			const outbound = config.outbound_edges ?? (config.successor ? [config.successor] : []);
			let suppressHandoff = Boolean(writeScopeFailureReason);
			if (loop) {
				const verdict = reviewer ? reviewVerdict(loop, result) : undefined;
				const decision = readFinalization(config.session_dir, config.task_id, loop, loop.reviewer);
				const execution = { ...executionFromResult(result.status), reason: result.summary };
				if (decision) {
					finalizeReview(config.session_dir, config.task_id, loop, attempt, undefined, decision.finalized_by, { force: true });
					if (!reviewer && attempt > attemptNumber(decision.attempt_id)) {
						finalizeMemberAfterDecision(config.session_dir, config.task_id, loop, config.instance_id, attempt, decision.finalized_by);
					}
					suppressHandoff = verdict !== "approve";
					if (reviewer && decision.exhausted?.state === "failed") publishFailure(decision.exhausted.reason);
				} else if (result.status === "failure") {
					settleReviewFailure(config, execution);
				} else if (reviewer) {
					const exhausted = verdict === "reject"
						? await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, durableReview)
						: undefined;
					const lateDecision = readFinalization(config.session_dir, config.task_id, loop, loop.reviewer);
					if (lateDecision) {
						finalizeReview(config.session_dir, config.task_id, loop, attempt, undefined, lateDecision.finalized_by, { force: true });
						suppressHandoff = verdict !== "approve";
						if (lateDecision.exhausted?.state === "failed") publishFailure(lateDecision.exhausted.reason);
					} else {
						if (verdict !== "reject" || exhausted) {
							finalizeReview(
								config.session_dir,
								config.task_id,
								loop,
								attempt,
								exhausted,
								loop.reviewer,
								config.factory_managed ? { managed: { plan: config.review_plan!, nonSuccess: !verdict } } : undefined,
							);
						}
						if (exhausted) {
							suppressHandoff = true;
							if (loop.on_exhausted === "failed") publishFailure(exhausted);
						}
					}
				} else if (attempt > 1) {
					for (const dest of outbound) {
						if (!loop.members.includes(dest)) continue;
						const successor = parseWorkerConfig(readJson<unknown>(join(config.session_dir, `${dest}.config.json`)));
						const adm = admissionForEdge({ ...successor, predecessor_attempt: attempt }, config.instance_id, { completion });
						if (!adm.admit && adm.outcome === "blocked") {
							settleReviewFailure(config, execution, adm);
							suppressHandoff = true;
							break;
						}
					}
				}
				if (ownershipAdmitted && (readFinalization(config.session_dir, config.task_id, loop, config.instance_id) || readFinalization(config.session_dir, config.task_id, loop, loop.reviewer))) {
					persistOwnership("released");
				}
			}

			const deadMembers = !suppressHandoff && loop && (!reviewer || (result.status === "success" && reviewVerdict(loop, result) === "reject"))
				? deadLoopMembers(config.session_dir, loop, config.roster ?? [], config.instance_id)
				: [];
			const routes = suppressHandoff || deadMembers.length
				? []
				: config.review_plan && completion.identity
				? reviewRoutes(config.session_dir, completion.identity, config.review_plan, result, outbound)
				: outbound.map(instance => ({ instance, attempt: 1 }));

			if (routes.length === 0) {
				completion.delivery = "not_required";
				atomicJson(path, completion);
			} else {
				const edgeDeliveries: Record<string, EdgeDeliveryState> = {};
				const failedEdges: Array<[string, string]> = [];
				const sourceScope = handoffSourceScope(config, config.instance_id);
				for (const { instance: dest, attempt: destinationAttempt } of routes) {
					let offer: HandoffOffer | undefined;
					try {
						const ready = parseWorkerReady(readJson<unknown>(readyPath(config.session_dir, dest)));
						if (ready.task_id !== config.task_id || ready.token !== config.token || ready.instance_id !== dest) {
							throw new Error(`Successor ${dest} readiness identity mismatch`);
						}
						offer = config.handoff_protocol
							? offerHandoff(config, completion, path, undefined, undefined, dest, sourceScope, destinationAttempt)
							: undefined;
						const msg = handoffNotification(config, offer, path, result.status === "failure");
						const res = await sendNotification(dest, msg);
						const edgeResult = await resolveComsDeliveryWithFallback({
							config,
							offer,
							dest,
							ready,
							sourceScope,
							comsError: res.delivered ? undefined : (res.error ?? `Failed to deliver handoff notification to ${dest}`),
							tryPaneWake: options.tryPaneWake,
							createHost: options.createHost,
							hostExec: options.hostExec,
							env: options.env ?? process.env,
						});
						if (edgeResult.sent) {
							edgeDeliveries[dest] = {
								state: "sent",
								...(edgeResult.offer ? { handoff_id: edgeResult.offer.handoff_id } : {}),
								...(edgeResult.transport ? { transport: edgeResult.transport } : {}),
								updated_at: new Date().toISOString(),
							};
						} else {
							const handoffId = edgeResult.offer?.handoff_id;
							edgeDeliveries[dest] = {
								state: "failed",
								error: edgeResult.error,
								...(handoffId ? { handoff_id: handoffId } : {}),
								...(edgeResult.transport ? { transport: edgeResult.transport } : {}),
								updated_at: new Date().toISOString(),
							};
							failedEdges.push([dest, edgeResult.error]);
						}
					} catch (edgeError) {
						const reason = errorMessage(edgeError);
						offer = tryRecordHandoffTransportOutcome(config, offer, { transport: "failed", reason }, sourceScope);
						const handoffId = offer?.handoff_id;
						edgeDeliveries[dest] = {
							state: "failed",
							...(handoffId ? { handoff_id: handoffId } : {}),
							...(offer ? { transport: "failed" as const } : {}),
							error: reason,
							updated_at: new Date().toISOString(),
						};
						failedEdges.push([dest, reason]);
					}
				}
				if (config.review_plan || config.topology === "graph" || config.outbound_edges !== undefined) {
					completion.edge_deliveries = edgeDeliveries;
				}
				completion.delivery = failedEdges.length === 0 ? "sent" : "failed";
				if (failedEdges.length) {
					completion.delivery_error = failedEdges.map(([dest, reason]) => `${dest}: ${reason}`).join("; ");
				}
				atomicJson(path, completion);
			}

			delivered = completion.delivery === "sent" || completion.delivery === "not_required"
				|| (Boolean(config.review_plan && completion.identity) && routes.length > 0 && reviewDeliveryClaimed(config.session_dir, completion, routes));
			const finalized = !loop || Boolean(readFinalization(config.session_dir, config.task_id, loop, config.instance_id))
				|| Boolean(readFinalization(config.session_dir, config.task_id, loop, loop.reviewer));
			settleCheckoutObservation(config);
			if (finalized || holdForAttention || !delivered) {
				if (ownershipAdmitted) persistOwnership("released");
				heartbeat();
				settleNow();
				return;
			}
			// Parked inside an open review loop: keep Coms listener and cancellation timer active for revisions or loop termination.
			started = false;
			heartbeat();
		} catch (postCommitError) {
			const msg = `Post-completion settlement failed: ${errorMessage(postCommitError)}`;
			if (completion.delivery === "pending") {
				completion.delivery = "failed";
				completion.delivery_error = msg;
				try { atomicJson(path, completion); } catch { /* ignore */ }
			}
			if (ownershipAdmitted) persistOwnership("released");
			recordFailure(msg);
			completed = true;
			heartbeat();
			settleNow();
		}
	};

	const canAdmitIdleOrParked = () => !holdForAttention && !started && (!completed || Boolean(ownLoop(config) && delivered));

	let admissionInProgress = false;
	const tryAdmitInboundMessage = async (inbound: InboundComsMessage): Promise<void> => {
		const loop = ownLoop(config);
		const revising = Boolean(completed && loop && delivered && !holdForAttention);
		if ((completed && !revising) || started || holdForAttention || admissionInProgress) return;
		admissionInProgress = true;
		let incoming = config;
		try {
			const currentAttempt = attemptNumber(config.attempt_id);
			if (revising) {
				if (!loop) return;
				if (readFinalization(config.session_dir, config.task_id, loop, config.instance_id)
					|| readFinalization(config.session_dir, config.task_id, loop, loop.reviewer)) return;
				if (!revisionReserved(config.session_dir, config.task_id, loop, currentAttempt + 1)) return;
				if (deadLoopMembers(config.session_dir, loop, config.roster ?? [], config.instance_id).length) return;
				const feedback = config.instance_id === loop.target;
				incoming = {
					...config,
					attempt_id: attemptKey(config.review_plan, config.instance_id, currentAttempt + 1),
					predecessor: feedback ? loop.reviewer : config.predecessor,
					predecessor_attempt: feedback ? currentAttempt : currentAttempt + 1,
				};
				const nextDisp = dispositionPath(incoming.session_dir, activeKey(incoming));
				if (existsSync(nextDisp)) {
					settleReviewDisposition(incoming, nextDisp);
					config = incoming;
					completed = true;
					heartbeat(incoming);
					settleNow();
					return;
				}
			}

			const cancel = readCancellation(incoming);
			if (cancel.error) {
				failClosedCancelError(cancel.error, undefined, incoming);
				return;
			}
			if (cancel.cancelled) {
				recordCancelled(cancel.reason ?? "Run or node cancelled", undefined, false, incoming);
				return;
			}
			if (inbound.content.startsWith(`bootstrap-cancel:${incoming.token}:${incoming.instance_id}`)) {
				recordCancelled(inbound.content.split("\n").slice(1).join("\n").trim() || "Run or node cancelled", undefined, false, incoming);
				return;
			}
			if (!inbound.content.includes(`bootstrap-handoff:${incoming.token}:`)) return;

			if (isManagedWorker(incoming)) {
				authoritativeBrief ??= verifyFactoryReleaseAuthority(incoming);
				requireManagedTaskInput(incoming, authoritativeBrief);
				verifyManagedBoundReviewPlan(incoming.factory_managed!, incoming.task_id, incoming.review_plan, incoming.roster ?? []);
			} else {
				verifyStandaloneTaskInput(incoming);
			}

			const upstreamIndexFile = join(incoming.session_dir, "upstream-index.json");
			const upstreamIndex: UpstreamIndex | undefined = existsSync(upstreamIndexFile)
				? readUpstreamIndex(incoming.session_dir, incoming.task_id)
				: undefined;

			const isJoin = !revising && inboundSources.length > 1;
			if (isJoin) {
				const prefix = `bootstrap-handoff:${incoming.token}:`;
				const idx = inbound.content.indexOf(prefix);
				const sourceInstanceId = idx >= 0 ? inbound.content.slice(idx + prefix.length).split(/\s/)[0] : "";
				if (!inboundSources.includes(sourceInstanceId)) {
					try {
						recordHandoffRejection(incoming, {
							at: new Date().toISOString(),
							kind: "run",
							severity: "notification",
							reason: idx < 0 ? "the notification is not for this run's handoff (token mismatch)" : `${JSON.stringify(sourceInstanceId)} is not an inbound edge of ${incoming.instance_id}`,
						});
					} catch { /* ignore */ }
					return;
				}
				const expected = parseWorkerReady(readJson<unknown>(readyPath(incoming.session_dir, sourceInstanceId)));
				const sessionOf = (srcId: string): string | undefined => {
					try { return readJson<WorkerReady>(readyPath(incoming.session_dir, srcId)).session_id; } catch { return undefined; }
				};
				const decision = evaluateJoinHandoff({
					config: incoming,
					inboundInstances: inboundSources,
					sourceInstanceId,
					expectedSession: expected.session_id,
					senderSession: inbound.sender_session,
					ignoreSender: inbound.ignoreSender,
					content: inbound.content,
					loadPredecessor: srcId => {
						const srcLoop = reviewLoopFor(incoming.review_plan, srcId);
						let srcAttempt: number | undefined;
						if (srcLoop) {
							const fin = readFinalization(incoming.session_dir, incoming.task_id, srcLoop, srcId);
							if (!fin) return undefined;
							srcAttempt = attemptNumber(fin.attempt_id);
						}
						const p = resultPath(incoming.session_dir, sourceKey(incoming, srcId, srcAttempt));
						return existsSync(p) ? parseCompletion(readJson<unknown>(p), sourceExpectation(incoming, srcId, srcAttempt)) : undefined;
					},
					sessionOf,
				});
				if (decision.outcome === "duplicate") return;
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection, decision.sourceInstanceId); } catch { /* ignore */ }
					if (decision.rejection.severity === "integrity") {
						const node = sourceNode(incoming, decision.sourceInstanceId);
						const reason = `Handoff rejected from ${node}: ${decision.rejection.reason}`;
						endWithoutExecuting("needs_attention", reason, [{ node_id: node, state: "needs_attention", reason }], "Handoff validation failed", undefined, incoming);
					}
					return;
				}
				joinWakeSources.add(sourceInstanceId);
				if (decision.outcome === "wait") {
					const joinState = evaluateJoinAdmission(incoming, inboundSources);
					if (joinState.outcome === "blocked") {
						endWithoutExecuting("blocked", joinState.reason, joinState.causes, "Join aborted by upstream failure", undefined, incoming);
					}
					return;
				}
				for (const edge of decision.edges) {
					const blockers = validateUpstreamAdmission({ config: incoming, predecessor: edge.predecessor, sourceInstanceId: edge.sourceInstanceId, upstreamIndex, includeChecks: false });
					if (blockers.length) throw new Error(blockers.join("; "));
				}
				const recheck = evaluateJoinAdmission(incoming, inboundSources);
				if (recheck.outcome === "blocked") {
					endWithoutExecuting("blocked", recheck.reason, recheck.causes, "Join aborted by upstream failure", undefined, incoming);
					return;
				}
				if (recheck.outcome === "wait") {
					scheduleHandoffRetry(inbound);
					return;
				}
				if (!tryAdmitOwnership()) {
					startOwnershipPoll(() => void tryAdmitInboundMessage(inbound));
					return;
				}
				const claimed = claimJoinHandoff(incoming, decision.edges);
				if (claimed.outcome === "duplicate") return;
				config = incoming;
				completed = false;
				delivered = false;
				started = false;
				startedAt = undefined;
				activityAt = Date.now();
				await executeAdmittedCommand();
				return;
			}

			if (incoming.predecessor) {
				const ready = parseWorkerReady(readJson<unknown>(readyPath(incoming.session_dir, incoming.predecessor)));
				const sourceLoop = reviewLoopFor(incoming.review_plan, incoming.predecessor);
				if (!revising && sourceLoop && sourceLoop !== loop) {
					const fin = readFinalization(incoming.session_dir, incoming.task_id, sourceLoop, incoming.predecessor);
					if (!fin) return;
					incoming = { ...incoming, predecessor_attempt: attemptNumber(fin.attempt_id) };
				}
				const predPath = resultPath(incoming.session_dir, predecessorKey(incoming));
				const decision = evaluateHandoff({
					config: incoming,
					expectedSession: ready.session_id,
					senderSession: inbound.sender_session,
					ignoreSender: inbound.ignoreSender,
					content: inbound.content,
					loadPredecessor: () => parseCompletion(readJson<unknown>(predPath), predecessorExpectation(incoming)),
				});
				if (decision.outcome === "duplicate") return;
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection); } catch { /* ignore */ }
					if (decision.rejection.severity === "integrity") {
						recordFailure(`Handoff rejected: ${decision.rejection.reason}`, incoming);
						if (revising) config = incoming;
						completed = true;
						settleNow();
					}
					return;
				}
				const predecessor = decision.predecessor;
				const feedback = revising && Boolean(loop) && incoming.instance_id === loop!.target;
				if (feedback && reviewVerdict(loop!, predecessor.result) !== "reject") {
					throw new Error("Feedback requires a rejecting review");
				}
				if (!revising && sourceLoop && sourceLoop !== loop &&
					(sourceLoop.reviewer !== incoming.predecessor || reviewVerdict(sourceLoop, predecessor.result) !== "approve")) {
					throw new Error("Forward handoff requires approval from the review loop");
				}
				const blockers = validateUpstreamAdmission({ config: incoming, predecessor, upstreamIndex, includeChecks: false });
				if (blockers.length) throw new Error(blockers.join("; "));
				const verdict = admission(incoming, { completion: predecessor });
				if (!verdict.admit) {
					if (verdict.outcome === "blocked") {
						endWithoutExecuting("blocked", verdict.reason, verdict.causes, "Chain dependency failed", undefined, incoming);
					} else {
						const _exhaustive: "wait" = verdict.outcome;
						void _exhaustive;
						scheduleHandoffRetry(inbound);
					}
					return;
				}
				if (!tryAdmitOwnership()) {
					startOwnershipPoll(() => void tryAdmitInboundMessage(inbound));
					return;
				}
				const claimed = claimHandoff(incoming, decision, ready.session_id);
				if (claimed.outcome === "rejected") {
					try { recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "conflict", severity: "notification", reason: claimed.reason }); } catch { /* ignore */ }
					return;
				}
				config = incoming;
				completed = false;
				delivered = false;
				started = false;
				startedAt = undefined;
				activityAt = Date.now();
				handoffRetryAttempts = 0;
				transientWaitSince = undefined;
				await executeAdmittedCommand();
			}
		} catch (error) {
			if (isTransientDbError(error)) {
				scheduleHandoffRetry(inbound);
				return;
			}
			if (isCorruptDbError(error)) {
				const reason = `Command node admission requires attention: ${errorMessage(error)}`;
				endWithoutExecuting("needs_attention", reason, [{ node_id: incoming.node_id, state: "needs_attention", reason }], reason, undefined, incoming);
				return;
			}
			if (revising) config = incoming;
			recordFailure(`Command node admission failed: ${errorMessage(error)}`, incoming);
			completed = true;
			heartbeat(incoming);
			settleNow();
		} finally {
			admissionInProgress = false;
		}
	};

	const scheduleHandoffRetry = (inbound: { sender_session?: string; content: string }) => {
		if (!canAdmitIdleOrParked() || handoffRetryTimer) return;
		transientWaitSince ??= Date.now();
		const waitLimit = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		if (Date.now() - transientWaitSince > waitLimit) {
			const reason = `Command node handoff admission waited past ${waitLimit}ms`;
			endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason);
			return;
		}
		const baseMs = Math.max(pollIntervalMs, 50);
		const delayMs = Math.min(2000, baseMs * (2 ** Math.min(handoffRetryAttempts, 6)));
		handoffRetryAttempts++;
		handoffRetryTimer = setTimeout(() => {
			handoffRetryTimer = undefined;
			if (canAdmitIdleOrParked()) {
				void tryAdmitInboundMessage(inbound);
			}
		}, delayMs);
		handoffRetryTimer.unref?.();
	};

	const startOwnershipPoll = (retry: () => void) => {
		if (ownershipTimer || !canAdmitIdleOrParked()) return;
		const ownershipWaitMs = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		const waitingSince = Date.now();
		const predecessors = config.topology === "graph" ? graphPredecessors(config) : undefined;
		ownershipTimer = setInterval(() => {
			if (!canAdmitIdleOrParked()) {
				if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
				return;
			}
			try {
				const evalResult = checkOwnership();
				if (evalResult.admitted) {
					if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
					retry();
					return;
				}
				const ownershipWait = handoffOwnershipWait(config);
				const stalled = findStalledOwnershipHolders(
					config,
					evalResult.waiting_on,
					ownershipWait?.updated_at,
					waitingSince,
					ownershipWaitMs,
					predecessors,
				);
				if (stalled) {
					if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
					endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
				}
			} catch (error) {
				if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
				recordFailure(`Ownership wait error: ${errorMessage(error)}`);
				completed = true;
				settleNow();
			}
		}, pollIntervalMs);
		ownershipTimer.unref?.();
	};

	const startPredecessorWatcher = () => {
		if (inboundSources.length === 0 || completed) return;
		const waitingSince = Date.now();
		const dependencyWaitMs = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		const sourceLoop = reviewLoopFor(config.review_plan, config.predecessor ?? "");
		const awaitedLoop = sourceLoop !== ownLoop(config) ? sourceLoop : undefined;
		const predecessors = config.topology === "graph" ? graphPredecessors(config) : undefined;
		const upstreamInstances = predecessors ? graphAncestors(predecessors, inboundSources) : (awaitedLoop?.members ?? inboundSources);
		const sourcePaths = new Map(inboundSources.map(src => [src, predecessors ? graphAncestors(predecessors, [src]) : upstreamInstances]));
		let lastChainCheckoutWaitAt: number | undefined;
		predecessorTimer = scheduleIdlePoll("predecessor", () => {
			if (completed || started || holdForAttention) return;
			const ownDisposition = dispositionPath(config.session_dir, activeKey(config));
			if (existsSync(ownDisposition)) {
				settleReviewDisposition(config, ownDisposition);
				releaseOwnershipForDisposition(ownDisposition);
				completed = true;
				holdForAttention = true;
				heartbeat();
				settleNow();
				return;
			}
			try {
				if (inboundSources.length > 1) {
					const joinDecision = evaluateJoinAdmission(config, inboundSources);
					if (joinDecision.outcome === "blocked") {
						endWithoutExecuting("blocked", joinDecision.reason, joinDecision.causes, "Join dependency failed");
						return;
					}
					const withoutOffers = config.handoff_protocol ? inboundSources.filter(src => !existsSync(handoffOfferPath(config.session_dir, activeKey(config), src))) : [];
					const ownershipWait = handoffOwnershipWait(config);
					if (joinDecision.outcome === "admit" && (ownershipTimer || ownershipWait)) {
						if (!ownershipTimer && ownershipWait && withoutOffers.length === 0) {
							const ownership = checkOwnership();
							if (!ownership.admitted) {
								const stalled = findStalledOwnershipHolders(config, ownership.waiting_on, ownershipWait.updated_at, waitingSince, dependencyWaitMs, predecessors);
								if (stalled) endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
								return;
							}
						}
						return;
					}
					const upstream = readUpstreamProgress(config, upstreamInstances, predecessors);
					const expired = (ids: Iterable<string>) => Date.now() - latestUpstreamProgress(upstream, ids, waitingSince) > dependencyWaitMs;
					const unresolved = new Set([
						...(joinDecision.outcome === "wait" ? joinDecision.pendingSources : []),
						...withoutOffers,
					]);
					const unheard = inboundSources.filter(src => !joinWakeSources.has(src));
					let sources = unresolved.size ? [...unresolved] : unheard.length ? unheard : inboundSources;
					const waits = hasHumanWait(upstream) ? sources.map(src => upstreamHumanWait(config, src, upstream, predecessors)) : [];
					if (waits.some(Boolean)) {
						sources = sources.filter((src, i) => waits[i] !== "live" &&
							!hasLiveCheckoutAdmissionWait(config, upstream, sourcePaths.get(src)!) && expired(sourcePaths.get(src)!));
						if (!sources.length) return;
					} else {
						const liveCheckoutWait = sources.some(src => hasLiveCheckoutAdmissionWait(config, upstream, sourcePaths.get(src)!));
						if (liveCheckoutWait) {
							sources = sources.filter(src => !hasLiveCheckoutAdmissionWait(config, upstream, sourcePaths.get(src)!) && expired(sourcePaths.get(src)!));
							if (!sources.length) return;
						} else if (!expired(upstreamInstances)) return;
					}
					const names = sources.map(src => sourceNode(config, src));
					const reason = `No upstream progress or handoff from ${names.join(", ")} for ${dependencyWaitMs}ms`;
					const causes = sources.map((src, index): CauseRef => {
						const state = executionOf(sourceRecord(config, src))?.state;
						if (state === "succeeded" || state === "partial") {
							const detail = withoutOffers.includes(src)
								? (ownershipWait ? "its previously validated handoff offer is missing" : "its handoff never arrived")
								: "its handoff offer is on record but no notification admitted the join";
							return { node_id: names[index], state: "needs_attention", reason: `${names[index]} finished (${state}) but ${detail}` };
						}
						return { node_id: names[index], state: state && state !== "pending" ? state : "needs_attention", reason: processState(config, src) === "exited" ? `${names[index]} process exited without recording an outcome` : reason };
					});
					const missing = causes.filter(cause => cause.reason !== reason).map(cause => cause.reason);
					endWithoutExecuting("needs_attention", [reason, ...missing].join("; "), causes, "Join dependency failed");
					return;
				}
				if (config.predecessor) {
					const status = evaluateSinglePredecessorStatus(config, awaitedLoop);
					if (status.blocked) {
						endWithoutExecuting("blocked", status.blocked.reason, status.blocked.causes, "Chain dependency failed");
						return;
					}
					const ownershipWait = status.record.completion && handoffOwnershipWait(status.incoming);
					if (ownershipTimer || ownershipWait) {
						if (!ownershipTimer && ownershipWait) {
							const ownership = checkOwnership();
							if (!ownership.admitted) {
								const stalled = findStalledOwnershipHolders(status.incoming, ownership.waiting_on, ownershipWait.updated_at, waitingSince, dependencyWaitMs, predecessors);
								if (stalled) endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
								return;
							}
						}
						return;
					}
					const progressPath = join(config.session_dir, `${config.predecessor}.progress.json`);
					const progress = existsSync(progressPath) ? readJson<ProgressSnapshot>(progressPath) : undefined;
					const upstream = predecessors || awaitedLoop ? readUpstreamProgress(config, upstreamInstances, predecessors) : undefined;
					const chainPredecessor = predecessors || status.execution ? undefined : workingChainPredecessor(config, config.predecessor, progress);
					if (!status.execution) {
						if (predecessors && upstream && hasHumanWait(upstream) && upstreamHumanWait(config, config.predecessor, upstream, predecessors) === "live") return;
						if (predecessors && upstream && hasLiveCheckoutAdmissionWait(config, upstream, sourcePaths.get(config.predecessor) ?? [config.predecessor])) return;
						if (config.topology === "chain") {
							if (hasLiveChainCheckoutWait(config, config.predecessor)) {
								lastChainCheckoutWaitAt = Date.now();
								return;
							}
						} else if (liveCheckoutAdmissionWait(config, config.predecessor, progress)) return;
						if (chainPredecessor && humanWait(config, chainPredecessor.id, chainPredecessor.progress) === "live" && processState(config, config.predecessor) !== "exited") return;
					}
					const lastActivity = upstream ? latestUpstreamProgress(upstream, upstreamInstances, waitingSince)
						: status.record.completion ? Date.parse(status.record.completion.completed_at)
						: status.record.disposition ? Date.parse(status.record.disposition.recorded_at)
						: chainPredecessor ? progressTimestamp(chainPredecessor.progress) : waitingSince;
					if (Date.now() - Math.max(lastActivity, lastChainCheckoutWaitAt ?? -Infinity) <= dependencyWaitMs) return;
					if (progress?.token === config.token && progress.state === "working" && Number.isFinite(progress.activity_at)) {
						const hbAge = Math.max(0, Date.now() - progress.updated_at);
						const proc = processState(config, config.predecessor);
						const detail = proc === "exited" ? "process exited" : hbAge > HEARTBEAT_STALE_MS ? "heartbeat stale" : proc === "alive" ? "live but stalled" : "liveness unknown";
						const msg = `No useful progress or handoff from ${config.predecessor} for ${dependencyWaitMs}ms (last heartbeat ${hbAge}ms ago — ${detail})`;
						endWithoutExecuting("needs_attention", msg, [{ node_id: predecessorNode(config), state: "needs_attention", reason: msg }], "Chain dependency failed");
						return;
					}
					endWithoutExecuting("needs_attention", `No upstream progress or handoff for ${dependencyWaitMs}ms`, [], "Dependency wait timeout");
				}
			} catch (error) {
				if (isTransientDbError(error)) {
					let lastProgress = waitingSince;
					try { lastProgress = latestUpstreamProgress(readUpstreamProgress(config, upstreamInstances, predecessors), upstreamInstances, waitingSince); } catch { /* ignore */ }
					if (Date.now() - lastProgress <= dependencyWaitMs) return;
					const reason = `Dependency admission requires attention: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason);
					return;
				}
				if (isCorruptDbError(error)) {
					const reason = `Dependency admission requires attention: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason);
					return;
				}
				recordFailure(errorMessage(error));
				completed = true;
				settleNow();
			}
		}, Math.max(pollIntervalMs, 100));
		predecessorTimer.unref?.();
	};

	const startComsEndpoint = async (): Promise<void> => {
		if (options.skipComsServer) return;
		socketPath = join(tmpdir(), `bs-cmd-${randomUUID().slice(0, 12)}.sock`);
		server = createServer((conn: Socket) => {
			let buf = "";
			const safeWrite = (payload: string) => {
				if (conn.destroyed || !conn.writable) return;
				try { conn.write(payload, () => { /* ignore EPIPE if client closed */ }); } catch { /* ignore */ }
			};
			conn.on("error", () => { /* peer closed connection */ });
			conn.on("data", chunk => {
				buf += chunk.toString("utf8");
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const msg = JSON.parse(line) as { type?: string; msg_id?: string; sender_session?: string; prompt?: string };
						if (msg.type === "ping") {
							safeWrite(JSON.stringify({ type: "pong" }) + "\n");
						} else if (msg.type === "prompt" && typeof msg.prompt === "string") {
							safeWrite(JSON.stringify({ type: "ack", msg_id: msg.msg_id ?? "" }) + "\n");
							if (msg.prompt.startsWith(`bootstrap-cancel:${config.token}:${config.instance_id}`)) {
								const reason = msg.prompt.split("\n").slice(1).join("\n").trim() || "Cancelled";
								if (!started && !completed) {
									recordCancelled(reason);
								} else if (completed && ownLoop(config) && delivered && !holdForAttention) {
									const loop = ownLoop(config)!;
									const nextAttempt = attemptNumber(config.attempt_id) + 1;
									if (revisionReserved(config.session_dir, config.task_id, loop, nextAttempt)) {
										const next = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
										recordCancelled(reason, undefined, false, next);
									}
								}
							} else if (released && (inboundSources.length > 0 || ownLoop(config) !== undefined)) {
								void tryAdmitInboundMessage({ sender_session: msg.sender_session, content: msg.prompt });
							}
						}
					} catch { /* ignore malformed frame */ }
				}
			});
		});
		await new Promise<void>((resolveBind, rejectBind) => {
			server!.once("error", rejectBind);
			server!.listen(socketPath, () => {
				server!.off("error", rejectBind);
				resolveBind();
			});
		});
		const agentsDir = join(config.coms_dir, "projects", config.coms_project, "agents");
		mkdirSync(agentsDir, { recursive: true });
		registryPath = join(agentsDir, `${config.instance_id}.json`);
		atomicJson(registryPath, {
			pid: process.pid,
			name: config.instance_id,
			session_id: sessionId,
			endpoint: socketPath,
			cwd: config.project_cwd,
			model: "(none)",
		});
	};

	const start = async () => {
		try {
			await startComsEndpoint();
			const ready: WorkerReady = {
				version: 1,
				task_id: config.task_id,
				token: config.token,
				instance_id: config.instance_id,
				pid: process.pid,
				session_id: sessionId,
				name: config.instance_id,
				endpoint: socketPath,
				model: "(none)",
				...(processStartTime(process.pid) ? { start_time: processStartTime(process.pid) } : {}),
				...resolveReadyHostMetadata(config, options.env ?? process.env),
			};
			atomicJson(readyPath(config.session_dir, config.instance_id), ready);
			heartbeat();

			const deadline = Date.now() + config.ready_timeout_ms;
			while (!released) {
				if (options.holdRelease) await options.holdRelease;
				if (existsSync(join(config.session_dir, "abort.json"))) {
					throw new Error("Dispatcher aborted the bootstrap run");
				}
				const releasePath = join(config.session_dir, "release.json");
				const managed = isManagedWorker(config);
				// Check release.json before preCancel so a restarted post-release runner reaches .pgid.json
				// orphan handling; when release.json is present, release validation errors win over pending cancel.
				if (managed ? pathEntryExists(releasePath) : existsSync(releasePath)) {
					if (managed) {
						authoritativeBrief = verifyFactoryReleaseAuthority(config);
						requireManagedTaskInput(config, authoritativeBrief);
					} else {
						const rel = readJson<{ task_id: string; token: string; factory_managed?: unknown }>(releasePath);
						if (rel.task_id !== config.task_id || rel.token !== config.token) throw new Error("Invalid bootstrap release token");
						if (rel.factory_managed !== undefined) throw new Error("Contradictory release marker: factory_managed metadata on standalone run");
						verifyStandaloneTaskInput(config);
					}
					released = true;
					break;
				}
				const preCancel = readCancellation();
				if (preCancel.error) {
					failClosedCancelError(preCancel.error);
					return;
				}
				if (preCancel.cancelled) {
					recordCancelled(preCancel.reason ?? "Cancelled before release");
					return;
				}
				if (Date.now() >= deadline) throw new Error("Dispatcher did not release the bootstrap readiness barrier");
				await delay(pollIntervalMs);
			}

			// Restart / already settled checks: restore latest review-loop attempt before inspecting durable state.
			if (config.review_plan) {
				const latest = latestReviewAttempt({
					dir: config.session_dir,
					runId: config.task_id,
					plan: config.review_plan,
					instance: config.instance_id,
					node: config.node_id,
					predecessor: config.predecessor,
				});
				if (latest.number > 1) {
					config = {
						...config,
						attempt_id: attemptKey(config.review_plan, config.instance_id, latest.number),
						predecessor: latest.source,
						predecessor_attempt: latest.sourceAttempt,
					};
				}
			}
			const priorPath = resultPath(config.session_dir, activeKey(config));
			if (existsSync(priorPath)) {
				const prior = parseCompletion(readJson<unknown>(priorPath), ownExpectation(config));
				completed = true;
				const loop = ownLoop(config);
				if (!loop) {
					settleNow();
					return;
				}
				delivered = deliverySettled(config, prior);
				const finalized = Boolean(readFinalization(config.session_dir, config.task_id, loop, config.instance_id))
					|| Boolean(readFinalization(config.session_dir, config.task_id, loop, loop.reviewer));
				if (config.write_paths?.length && existsSync(ownershipPath(config.session_dir, config.instance_id))) {
					try {
						const existingOwn = parseOwnershipRecord(readJson<unknown>(ownershipPath(config.session_dir, config.instance_id)), ownershipExpectation(config));
						if (existingOwn.state === "admitted") ownershipAdmitted = true;
					} catch { /* retain unusable ownership record */ }
				}
				// Without settled delivery a restarted command runner cannot re-park for revisions.
				// Exit so a rejected review surfaces the dead feedback edge instead of waiting indefinitely.
				if (finalized || !delivered) {
					if (finalized && ownershipAdmitted) persistOwnership("released");
					heartbeat();
					settleNow();
					return;
				}
				heartbeat();
			}
			if (!completed) {
				const existingPgFile = commandProcessGroupPath(config.session_dir, activeKey(config));
				let hadLiveOrphanOnRestart = false;
				let priorPgRecord: CommandProcessGroupRecord | undefined;
				if (pathEntryExists(existingPgFile)) {
					try {
						priorPgRecord = parseCommandProcessGroupRecord(
							readRegularJsonNoSymlink<unknown>(existingPgFile, "command process group record"),
							ownExpectation(config),
						);
					} catch (error) {
						const reason = `unusable process group record on restart: ${errorMessage(error)}`;
						endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason, undefined, config, { writerMaySurvive: true });
						return;
					}
					if (pgAlive(priorPgRecord.pgid, priorPgRecord.start_time)) {
						hadLiveOrphanOnRestart = true;
						const killed = await killPg(priorPgRecord.pgid, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, priorPgRecord.start_time);
						if (!killed || pgAlive(priorPgRecord.pgid, priorPgRecord.start_time)) {
							const reason = `restarted command node found live orphaned process group ${priorPgRecord.pgid} and could not confirm termination`;
							endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason, undefined, config, { writerMaySurvive: true });
							return;
						}
					}
				}
				const existingDisp = dispositionPath(config.session_dir, activeKey(config));
				if (existsSync(existingDisp) || (config.review_plan && existsSync(errorFile()))) {
					settleReviewDisposition(config, existingDisp);
					// Like the agent worker, leave the saved disposition and ownership untouched on restart.
					completed = true;
					holdForAttention = true;
					settleNow();
					return;
				}
				const postCancel = readCancellation();
				if (postCancel.error) {
					failClosedCancelError(postCancel.error);
					return;
				}
				if (postCancel.cancelled) {
					const baseReason = postCancel.reason ?? "Run or node cancelled";
					const cancelReason = hadLiveOrphanOnRestart
						? `${baseReason} (stopped orphaned command process group; prior side effects could not be undone)`
						: baseReason;
					recordCancelled(cancelReason);
					return;
				}
				if (priorPgRecord) {
					const reason = `command process group ${priorPgRecord.pgid} was already started before this command node restarted; the command is not re-run automatically`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], "Command node restarted after spawning its command");
					return;
				}

				const attemptNum = attemptNumber(config.attempt_id);
				const isJoinRestart = inboundSources.length > 1 && attemptNum === 1;
				const hasSingleClaim = !isJoinRestart && (inboundSources.length >= 1 || (attemptNum > 1 && Boolean(config.predecessor)));
				if (isJoinRestart && existsSync(handoffClaimPath(config.session_dir, activeKey(config)))) {
					const claim = parseJoinHandoffClaim(readJson<unknown>(handoffClaimPath(config.session_dir, activeKey(config))));
					const reason = `join handoffs (${claim.handoff_ids.join(", ")}) were accepted but no result was recorded before this command node restarted; the command is not re-run automatically`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], "Command node restarted after accepting its task");
					return;
				}
				if (hasSingleClaim && existsSync(handoffClaimPath(config.session_dir, activeKey(config), handoffSourceScope(config)))) {
					const reason = `handoff from ${predecessorNode(config)} was accepted but no result was recorded before this command node restarted; the command is not re-run automatically`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], "Command node restarted after accepting its task");
					return;
				}
			}

			heartbeatTimer = setInterval(() => heartbeat(), 1000);
			heartbeatTimer.unref?.();
			cancelTimer = scheduleIdlePoll("cancel", () => {
				if (completed) {
					const loop = ownLoop(config);
					if (!loop || !delivered || holdForAttention) return;
					try {
						let finalization = readFinalization(config.session_dir, config.task_id, loop, config.instance_id);
						if (!finalization) {
							const nextAttempt = attemptNumber(config.attempt_id) + 1;
							if (revisionReserved(config.session_dir, config.task_id, loop, nextAttempt)) {
								const next = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
								const cancel = readCancellation(next);
								if (cancel.error) { failClosedCancelError(cancel.error, undefined, next); return; }
								if (cancel.cancelled) {
									recordCancelled(cancel.reason ?? "Run or node cancelled", undefined, false, next);
									return;
								}
								if (loop.reviewer === config.instance_id) {
									settleReviewDisposition(next, dispositionPath(config.session_dir, activeKey(next)));
									finalization = readFinalization(config.session_dir, config.task_id, loop, config.instance_id);
								}
							}
						}
						if (finalization) {
							if (config.attempt_id !== finalization.attempt_id) {
								config = { ...config, attempt_id: finalization.attempt_id };
								startedAt = activityAt = undefined;
							}
							if (ownershipAdmitted) persistOwnership("released");
							heartbeat();
							settleNow();
						}
					} catch (error) {
						recordFailure(errorMessage(error));
						settleNow();
					}
					return;
				}
				if (started || holdForAttention) return;
				const ownDisposition = dispositionPath(config.session_dir, activeKey(config));
				if (existsSync(ownDisposition)) {
					attachCheckoutWaitDiagnostic();
					settleReviewDisposition(config, ownDisposition);
					releaseOwnershipForDisposition(ownDisposition);
					completed = true;
					holdForAttention = true;
					heartbeat();
					settleNow();
					return;
				}
				const cancel = readCancellation();
				if (cancel.error) {
					failClosedCancelError(cancel.error);
					return;
				}
				if (cancel.cancelled) {
					recordCancelled(cancel.reason ?? "Run or node cancelled");
				}
			}, pollIntervalMs);
			cancelTimer.unref?.();

			const scanPendingOffers = async () => {
				if (!released || stopped || holdForAttention || !config.handoff_protocol) return;
				const loop = ownLoop(config);
				const parkedReload = completed && Boolean(loop) && delivered;
				if (!parkedReload && (completed || started)) return;
				let incoming = config;
				let revising = false;
				let sources = inboundSources;
				if (parkedReload && loop) {
					const nextAttempt = attemptNumber(config.attempt_id) + 1;
					if (readFinalization(config.session_dir, config.task_id, loop, config.instance_id)
						|| readFinalization(config.session_dir, config.task_id, loop, loop.reviewer)) return;
					if (!revisionReserved(config.session_dir, config.task_id, loop, nextAttempt)) return;
					revising = true;
					const feedback = config.instance_id === loop.target;
					incoming = {
						...config,
						attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt),
						predecessor: feedback ? loop.reviewer : config.predecessor,
						predecessor_attempt: feedback ? nextAttempt - 1 : nextAttempt,
					};
					sources = incoming.predecessor ? [incoming.predecessor] : inboundSources;
				} else if (sources.length === 0) {
					return;
				}
				const scan = findPendingReleaseOffer(incoming, sources, { revising });
				if (scan.status === "wake" || scan.status === "mismatch") {
					const failed = isOfferResultFailure(incoming, scan.offer);
					await tryAdmitInboundMessage({
						content: handoffNotification({ ...incoming, instance_id: scan.sourceInstanceId }, scan.offer, scan.offer.result_path, failed),
						ignoreSender: true,
					});
				} else if (scan.status === "corrupt") {
					const reason = scan.isJoin
						? `Handoff rejected from ${sourceNode(incoming, scan.sourceInstanceId)}: ${scan.reason}`
						: scan.reason;
					try {
						recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "offer", severity: "integrity", reason }, scan.sourceInstanceId);
					} catch { /* ignore */ }
					if (scan.isJoin) {
						endWithoutExecuting("needs_attention", reason, [{ node_id: sourceNode(incoming, scan.sourceInstanceId), state: "needs_attention", reason }], "Handoff validation failed", undefined, incoming);
					} else {
						if (revising) config = incoming;
						recordFailure(`Handoff rejected: ${reason}`, incoming);
						completed = true;
						heartbeat(incoming);
						settleNow();
					}
				}
			};

			if (inboundSources.length === 0) {
				const startRoot = () => {
					if (completed || started || holdForAttention) return;
					try {
						if (!tryAdmitOwnership()) {
							startOwnershipPoll(startRoot);
							return;
						}
						void executeAdmittedCommand().catch(error => {
							failClosedCancelError(`Command node execution failed: ${errorMessage(error)}`);
						});
					} catch (error) {
						failClosedCancelError(`Command node root start failed: ${errorMessage(error)}`);
					}
				};
				if (options.skipComsServer) {
					// Wait for explicit beforeStart() in runFixture, mirroring workerFromConfig.
					await scanPendingOffers();
					return;
				}
				startRoot();
				await scanPendingOffers();
			} else {
				startPredecessorWatcher();
				await scanPendingOffers();
			}
		} catch (error) {
			recordFailure(errorMessage(error));
			completed = true;
			settleNow();
		}
	};

	const beforeStart = async (event: { systemPrompt?: string; messageType?: string; message?: { customType?: string; details?: { sender_session?: string }; content?: string } } = {}) => {
		const parkedRevision = completed && Boolean(ownLoop(config)) && delivered && !holdForAttention;
		if ((completed && !parkedRevision) || !released) return;
		if (!parkedRevision && inboundSources.length === 0) {
			if (!started && !holdForAttention) {
				try {
					if (!tryAdmitOwnership()) {
						startOwnershipPoll(() => void beforeStart());
						return;
					}
					await executeAdmittedCommand();
				} catch (error) {
					failClosedCancelError(`Command node execution failed: ${errorMessage(error)}`);
				}
			}
			return;
		}
		if (event.messageType === "custom" && event.message?.customType === "coms-inbound" && typeof event.message.content === "string") {
			await tryAdmitInboundMessage({ sender_session: event.message.details?.sender_session, content: event.message.content });
		}
	};

	const shutdown = async (reason: "quit" | "reload" = "reload") => {
		if (activeShutdownPromise) return activeShutdownPromise;
		activeShutdownPromise = (async () => {
			if (stopped) return;
			stopped = true;
			checkoutWaitAbort?.abort();
			stopTimers();
			if (activeChildPgid) {
				const killed = await killPg(activeChildPgid, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, activeChildPgStartTime);
				if (!killed && !completed) {
					failClosedCancelError(`Shutdown could not confirm termination of process group ${activeChildPgid}`);
				}
			}
			if (reason === "quit") {
				try {
					const ready = readJson<WorkerReady>(readyPath(config.session_dir, config.instance_id));
					atomicJson(readyPath(config.session_dir, config.instance_id), { ...ready, pid: 2147483646 });
				} catch { /* ignore */ }
			}
			closeComsServer();
		})();
		return activeShutdownPromise;
	};

	return {
		config,
		sent,
		start,
		beforeStart,
		shutdown,
		vanish: () => {
			if (stopped) return;
			stopped = true;
			checkoutWaitAbort?.abort();
			stopTimers();
			closeComsServer();
			try {
				const ready = readJson<WorkerReady>(readyPath(config.session_dir, config.instance_id));
				atomicJson(readyPath(config.session_dir, config.instance_id), { ...ready, pid: 2147483646 });
			} catch { /* ignore */ }
		},
		waitUntilSettled: () => settledPromise,
		getActivePgid: () => activeChildPgid,
	};
}

export async function runCommandCli(configPath: string): Promise<void> {
	const driver = createCommandDriver(configPath);
	const handleSignal = () => {
		void driver.shutdown("quit").finally(() => process.exit(1));
	};
	process.on("SIGTERM", handleSignal);
	process.on("SIGINT", handleSignal);
	process.on("SIGHUP", handleSignal);
	await driver.start();
	await driver.waitUntilSettled();
}

const isDirectEntry = (() => {
	const script = process.argv[1];
	if (!script) return false;
	try { return import.meta.url === pathToFileURL(resolve(script)).href; }
	catch { return false; }
})();

if (isDirectEntry) {
	const flagIdx = process.argv.indexOf("--bootstrap-worker-config");
	const configPath = flagIdx >= 0 ? process.argv[flagIdx + 1] : undefined;
	if (!configPath) {
		console.error("Usage: command-runner.ts --bootstrap-worker-config <config.json>");
		process.exit(2);
	}
	await runCommandCli(configPath);
}
