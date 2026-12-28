/** Shared pure admission, release-verification, and record-reading helpers for agent workers and deterministic command nodes. */
import { existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { HEARTBEAT_STALE_MS, humanWaitStartedAt, type ProgressSnapshot } from "./cancellation.ts";
import { hostBackendOf, type HostBackendName, type HostNodeRef } from "./host-backend.ts";
import { handoffClaimPath, handoffOfferPath, handoffSourceScope, latestReviewAttempt, reviewDeliveryClaimed } from "./handoff.ts";
import { requiredChecksOf, upstreamRequiredChecks, verifyEvidence } from "./evidence.ts";
import { inspectFactoryReleaseState, isFactoryTaskId, resolveCheckoutIdentity } from "./factory-evidence.ts";
import { readDecisionDirection } from "./factory-requests.ts";
import { assessRiskLane, closedLaneBlockedDetails, verifyLoopRequiredChecks } from "./lanes.ts";
import { decideAdmission, effectiveDependencyPolicy, executionFromResult, type AdmissionDecision, type CauseRef, type NodeExecution } from "./outcomes.ts";
import { ownershipPath, parseOwnershipRecord, type OwnershipAdmissionRecord, type OwnershipWaitDetail } from "./ownership.ts";
import { attemptKey, attemptNumber, blockedReviewForwardEdge, isFallbackInstance, readFinalization, revisionSourceForAttempt, reviewLoopFor, reviewRoutes, reviewVerdict, type ReviewLoop } from "./review-loop.ts";
import { verifyLaunchTimeEvidenceAtAdmission } from "./launch-evidence.ts";
import { parseTaskInput, sha256Text, taskInputPath, type TaskInputRecord } from "./contracts.ts";
import { ladderCanStillMove, readNodeCancelCause, resolveLadderNodeSpeaker, resolveLadderPredecessorSource } from "./ladder-state.ts";
import { readLadderFinal, resolveLadderAttemptRecord } from "./ladder-speaker.ts";
import {
	assertNoSymlinkPath, dependencyPolicyOf, dispositionPath, errorMessage, expectedResultVersion, factoryRunPath, inboundEdgesOf,
	parseCompletion, parseDisposition, parseManifest, parseWorkerReady, pathEntryExists, processAlive, readJson, readRegularJsonNoSymlink, readyPath, resultPath,
	type CompletionExpectation, type Disposition, type WorkerCompletion, type WorkerConfig,
} from "./session-store.ts";

/** What a worker's own result file must say about itself. */
export function ownExpectation(config: WorkerConfig): CompletionExpectation {
	const version = expectedResultVersion(config);
	return {
		run_id: config.task_id,
		instance_id: config.instance_id,
		node_id: config.node_id,
		persona_name: config.persona_name,
		attempt_id: config.attempt_id,
		kind: config.kind ?? "agent",
		...(config.kind === "command" ? { command: config.command, args: config.args, working_directory: config.working_directory } : {}),
		...(version !== undefined ? { version } : {}),
	};
}

/** Ownership records are per-instance across loop attempts, so review-plan runs validate without attempt_id. */
export function ownershipExpectation(config: WorkerConfig): CompletionExpectation {
	return {
		run_id: config.task_id,
		instance_id: config.instance_id,
		node_id: config.node_id,
		persona_name: config.persona_name,
		attempt_id: config.review_plan ? attemptKey(config.review_plan, config.instance_id, 1) : config.attempt_id,
	};
}

export function activeKey(config: WorkerConfig): string {
	return attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id));
}

export function sourceKey(config: WorkerConfig, source: string, sourceAttempt?: number): string {
	return attemptKey(config.review_plan, source, sourceAttempt ?? (source === config.predecessor ? config.predecessor_attempt : undefined));
}

export function predecessorKey(config: WorkerConfig): string {
	return sourceKey(config, config.predecessor!);
}

export function ownLoop(config: WorkerConfig) {
	return reviewLoopFor(config.review_plan, config.succession?.root_instance_id ?? config.instance_id);
}

export function sourceNode(config: WorkerConfig, sourceInstanceId: string): string {
	const direct = config.roster?.find(member => member.instance_id === sourceInstanceId)?.node_id;
	if (direct) return direct;
	const loop = reviewLoopFor(config.review_plan, sourceInstanceId);
	if (isFallbackInstance(loop, sourceInstanceId)) {
		return config.roster?.find(member => member.instance_id === loop.target)?.node_id ?? loop.on_reject;
	}
	return sourceInstanceId;
}

export function predecessorNode(config: WorkerConfig): string {
	return sourceNode(config, config.predecessor!);
}

/** What a predecessor's result file must say; the roster (when present) says which node and kind it is. */
export function sourceExpectation(config: WorkerConfig, sourceInstanceId: string, sourceAttempt?: number): CompletionExpectation {
	let member = config.roster?.find(item => item.instance_id === sourceInstanceId);
	if (!member) {
		const loop = reviewLoopFor(config.review_plan, sourceInstanceId);
		if (isFallbackInstance(loop, sourceInstanceId)) {
			const targetMember = config.roster?.find(item => item.instance_id === loop.target);
			member = {
				instance_id: sourceInstanceId,
				node_id: targetMember?.node_id ?? loop.on_reject,
				persona_name: loop.fallback.persona,
				sub_task: targetMember?.sub_task ?? "",
				kind: "agent",
			};
		}
	}
	if (!member?.kind) {
		try {
			const manifest = parseManifest(readJson<unknown>(join(config.session_dir, "manifest.json")), config.task_id);
			const launch = manifest.pane_manifest.find(item => item.instance_id === sourceInstanceId);
			if (launch) {
				member = {
					instance_id: launch.instance_id,
					node_id: launch.node_id,
					persona_name: launch.persona_name,
					sub_task: member?.sub_task ?? "",
					...(launch.kind ? { kind: launch.kind } : {}),
					...(launch.command !== undefined ? { command: launch.command } : {}),
					...(launch.args !== undefined ? { args: launch.args } : {}),
					...(launch.working_directory !== undefined ? { working_directory: launch.working_directory } : {}),
				};
			}
		} catch { /* fall back to roster metadata */ }
	}
	const version = expectedResultVersion(config);
	return {
		run_id: config.task_id,
		instance_id: sourceInstanceId,
		node_id: member?.node_id,
		persona_name: member?.persona_name,
		...(member?.kind ? { kind: member.kind } : {}),
		...(member?.kind === "command" ? { command: member.command, args: member.args, working_directory: member.working_directory } : {}),
		...(config.review_plan ? { attempt_id: sourceKey(config, sourceInstanceId, sourceAttempt) } : {}),
		...(version !== undefined ? { version } : {}),
	};
}

export function predecessorExpectation(config: WorkerConfig): CompletionExpectation {
	return sourceExpectation(config, config.predecessor!);
}

/** Read the source outcome that governs admission. */
export function sourceRecord(config: WorkerConfig, sourceInstanceId: string, sourceAttempt?: number): { completion?: WorkerCompletion; disposition?: Disposition } {
	const srcLoop = reviewLoopFor(config.review_plan, sourceInstanceId);
	const sameLoopLadder = Boolean(srcLoop && srcLoop === ownLoop(config) &&
		((srcLoop.target === sourceInstanceId && srcLoop.builder_ladder_tries !== undefined) ||
			srcLoop.member_ladders?.includes(sourceInstanceId) ||
			(srcLoop.fallback?.instance_id === sourceInstanceId && Boolean(srcLoop.fallback.model_ladder?.length))));
	const ladderSource = sameLoopLadder
		? { state: "not_ladder" as const }
		: resolveLadderPredecessorSource(config.session_dir, config.task_id, sourceInstanceId);
	if (ladderSource.state === "waiting") return {};
	if (ladderSource.state === "done") {
		const final = ladderSource.final;
		const baseExpected = sourceExpectation(config, sourceInstanceId, sourceAttempt);
		const expected: CompletionExpectation = {
			...baseExpected,
			instance_id: final.last_instance_id,
			attempt_id: final.last_attempt_id,
		};
		const result = resultPath(config.session_dir, final.last_key);
		const disposition = dispositionPath(config.session_dir, final.last_key);
		if (existsSync(result)) {
			const completion = parseCompletion(readJson<unknown>(result), expected);
			return { completion };
		}
		if (existsSync(disposition)) {
			return { disposition: parseDisposition(readJson<unknown>(disposition), expected) };
		}
		if (final.final_outcome === "failure" || final.final_outcome === "exhausted" || final.final_outcome === "cancelled") {
			return {
				disposition: {
					version: 1,
					identity: {
						run_id: config.task_id,
						node_id: final.node_id,
						persona_name: expected.persona_name ?? final.node_id,
						attempt_id: final.last_attempt_id,
						instance_id: final.last_instance_id,
					},
					state: final.final_outcome === "cancelled" ? "cancelled" : "blocked",
					reason: final.reason,
					causes: [{
						node_id: final.node_id,
						state: final.final_outcome === "cancelled" ? "cancelled" : "failed",
						reason: final.reason,
					}],
					recorded_at: final.finalized_at,
				},
			};
		}
		return {};
	}
	const info = resolveSourceInfo(config, sourceInstanceId, sourceAttempt);
	if (!info) return {};
	const { expected, resultKey: key } = info;
	const retryingMember = sameLoopLadder && sourceInstanceId !== srcLoop?.target && !readLadderFinal(config.session_dir, config.task_id, sourceInstanceId);
	const result = resultPath(config.session_dir, key);
	const disposition = dispositionPath(config.session_dir, key);
	if (existsSync(result)) {
		const completion = parseCompletion(readJson<unknown>(result), expected);
		if (retryingMember && completion.result.status !== "success") {
			const destination = activeKey(config);
			if (completion.result.status !== "partial" || !existsSync(handoffOfferPath(config.session_dir, destination, sourceInstanceId))) return {};
		}
		const loop = reviewLoopFor(config.review_plan, sourceInstanceId);
		if (loop?.reviewer === sourceInstanceId && existsSync(disposition)) {
			const finalization = readFinalization(config.session_dir, config.task_id, loop, sourceInstanceId);
			if (finalization && attemptNumber(finalization.attempt_id) === attemptNumber(key) && finalization.finalized_by === "dispatcher" && reviewVerdict(loop, completion.result) === "reject") {
				const saved = parseDisposition(readJson<unknown>(disposition), expected);
				if (saved.state === "cancelled") return { disposition: saved };
			}
		}
		return { completion };
	}
	if (existsSync(disposition)) {
		const saved = parseDisposition(readJson<unknown>(disposition), expected);
		if (retryingMember && saved.state === "cancelled" && readNodeCancelCause(config.session_dir, config.task_id,
			saved.identity.node_id, saved.identity.persona_name, saved.identity.instance_id).isTimeout) return {};
		return { disposition: saved };
	}
	return {};
}

export function predecessorRecord(config: WorkerConfig): { completion?: WorkerCompletion; disposition?: Disposition } {
	return sourceRecord(config, config.predecessor!);
}

export function isManagedWorker(config: WorkerConfig): boolean {
	if (config.factory_managed !== undefined || isFactoryTaskId(config.task_id)) return true;
	try {
		return pathEntryExists(factoryRunPath(config.session_dir));
	} catch {
		return true;
	}
}

export function verifyFactoryReleaseAuthority(
	config: WorkerConfig,
): { taskId: string; text: string; digest: string } {
	const sidecarPath = factoryRunPath(config.session_dir);
	let hasSidecar = false;
	try { hasSidecar = pathEntryExists(sidecarPath); } catch { hasSidecar = true; }
	if (!config.factory_managed || !hasSidecar) {
		throw new Error("Contradictory or missing factory run metadata at release barrier");
	}
	if (
		config.project_cwd !== config.factory_managed.canonical_checkout
		|| config.session_dir !== join(config.factory_managed.canonical_checkout, ".pi", "agent-sessions", config.task_id)
	) {
		throw new Error("Worker configuration project or session path contradicts factory_managed metadata");
	}
	const check = inspectFactoryReleaseState({
		taskId: config.task_id,
		token: config.token,
		sessionDir: config.session_dir,
		primaryMeta: config.factory_managed,
	});
	if (check.kind !== "released") {
		const err = new Error(check.reason ?? "Factory release authorization is absent, unapproved, or mismatched") as Error & { errcode?: number; code?: string };
		if (check.db_errcode !== undefined) err.errcode = check.db_errcode;
		if (check.db_code !== undefined) err.code = check.db_code;
		throw err;
	}
	if (check.attempt_state === "settled" || check.attempt_state === "cleared") throw new Error(`This factory run is ${check.attempt_state}; a worker may not act on it`);
	if (typeof check.submitted_brief !== "string" || typeof check.submitted_brief_digest !== "string") {
		throw new Error("Factory release proof did not include authoritative accepted brief");
	}
	const liveCheckout = resolveCheckoutIdentity(config.project_cwd);
	if (
		liveCheckout.canonical_checkout !== config.factory_managed.canonical_checkout
		|| liveCheckout.checkout_key !== config.factory_managed.checkout_key
	) {
		throw new Error(
			`Project checkout physical identity changed before release (${liveCheckout.checkout_key} !== ${config.factory_managed.checkout_key})`,
		);
	}
	return {
		taskId: config.task_id,
		text: check.submitted_brief,
		digest: check.submitted_brief_digest,
	};
}

/** Verify that `taskInput.brief.learned_constraints` and `brief.constraints` agree with `cfg`. */
export function verifyTaskInputConstraints(cfg: WorkerConfig, taskInput: TaskInputRecord | undefined): void {
	verifyLaunchTimeEvidenceAtAdmission(cfg, taskInput);
}

export function requireManagedTaskInput(
	cfg: WorkerConfig,
	authoritativeBrief: { taskId: string; text: string; digest: string } | undefined,
): TaskInputRecord {
	const inputKey = attemptKey(cfg.review_plan, cfg.instance_id);
	const inputFile = taskInputPath(cfg.session_dir, inputKey);
	assertNoSymlinkPath(inputFile);
	if (!existsSync(inputFile)) {
		throw new Error(`Missing immutable factory task input: ${inputFile}`);
	}
	if (!lstatSync(inputFile).isFile()) {
		throw new Error(`Immutable factory task input must be a regular file: ${inputFile}`);
	}
	const expectedAttemptId = cfg.review_plan ? inputKey : cfg.attempt_id;
	if (!expectedAttemptId) {
		throw new Error("Missing attempt_id for factory-managed worker");
	}
	const parsed = parseTaskInput(readRegularJsonNoSymlink<unknown>(inputFile, "immutable factory task input"), {
		...ownExpectation(cfg),
		attempt_id: expectedAttemptId,
	});
	verifyTaskInputConstraints(cfg, parsed);
	if (!authoritativeBrief || authoritativeBrief.taskId !== cfg.task_id) {
		throw new Error("Missing authoritative accepted brief from factory release proof");
	}
	const submitted = parsed.brief.submitted_brief;
	if (typeof submitted !== "string" || submitted.length === 0) {
		throw new Error("Immutable factory task input is missing submitted_brief");
	}
	if (sha256Text(submitted) !== authoritativeBrief.digest || submitted !== authoritativeBrief.text) {
		throw new Error("Immutable factory task input submitted_brief does not match authoritative accepted brief");
	}
	if (cfg.submitted_brief !== undefined && cfg.submitted_brief !== authoritativeBrief.text) {
		throw new Error("Worker config submitted_brief does not match authoritative accepted brief");
	}
	return parsed;
}

/** Verify the immutable attempt-1 task input for a standalone (direct-run) node on any attempt. */
export function verifyStandaloneTaskInput(cfg: WorkerConfig): TaskInputRecord | undefined {
	const inputKey = attemptKey(cfg.review_plan, cfg.instance_id);
	const inputFile = taskInputPath(cfg.session_dir, inputKey);
	assertNoSymlinkPath(inputFile);
	if (!pathEntryExists(inputFile)) {
		if (cfg.learned_constraints !== undefined || cfg.factory_knowledge !== undefined) {
			throw new Error(`Missing immutable task input: ${inputFile}`);
		}
		return undefined;
	}
	const expectedAttemptId = cfg.review_plan ? inputKey : cfg.attempt_id;
	const parsed = parseTaskInput(readRegularJsonNoSymlink<unknown>(inputFile, "immutable task input"), {
		...ownExpectation(cfg),
		attempt_id: expectedAttemptId,
	});
	verifyTaskInputConstraints(cfg, parsed);
	return parsed;
}

export function graphPredecessors(config: WorkerConfig): Map<string, string[]> {
	let nodes: ReadonlyArray<{ instance_id: string; predecessor?: string; inbound_edges?: string[] }> = config.roster ?? [];
	// V3 graph rosters omit dependencies, but their manifest records the graph.
	try {
		const manifest = parseManifest(readJson<unknown>(join(config.session_dir, "manifest.json")), config.task_id);
		if (manifest.topology === "graph" && manifest.token === config.token) nodes = manifest.pane_manifest;
	} catch { /* use the dependencies available in the worker configuration */ }
	return new Map(nodes.map(node => [node.instance_id, inboundEdgesOf(node)]));
}

export function graphAncestors(predecessors: Map<string, string[]>, inbound: string[]): Set<string> {
	const ancestors = new Set(inbound);
	for (const id of ancestors) for (const parent of predecessors.get(id) ?? []) ancestors.add(parent);
	return ancestors;
}

export function executionOf(record: { completion?: WorkerCompletion; disposition?: Disposition }): NodeExecution | undefined {
	if (record.completion) return { ...executionFromResult(record.completion.result.status), reason: record.completion.result.summary };
	if (record.disposition) return { state: record.disposition.state, causes: record.disposition.causes, reason: record.disposition.reason };
}

/**
 * Shared ladder-aware source resolver answering "which instance and attempt speaks for this node?"
 * Returns `undefined` while a ladder node has not finished yet.
 */
export function resolveSourceInfo(config: WorkerConfig, srcId: string, srcAttempt?: number): {
	readyInstanceId: string;
	resultKey: string;
	expected: CompletionExpectation;
	attemptId?: string;
} | undefined {
	const srcLoop = reviewLoopFor(config.review_plan, srcId);
	const sameLoopLadder = Boolean(srcLoop && srcLoop === ownLoop(config) &&
		((srcLoop.target === srcId && srcLoop.builder_ladder_tries !== undefined) ||
			srcLoop.member_ladders?.includes(srcId) ||
			(srcLoop.fallback?.instance_id === srcId && Boolean(srcLoop.fallback.model_ladder?.length))));
	if (sameLoopLadder) {
		const attNum = srcAttempt ?? config.predecessor_attempt ?? 1;
		const resolved = resolveLadderAttemptRecord(config.session_dir, config.task_id, srcId, attNum, Boolean(config.review_plan));
		return {
			readyInstanceId: resolved.instance_id,
			resultKey: resolved.key,
			attemptId: resolved.attempt_id,
			expected: {
				...sourceExpectation(config, srcId, attNum),
				instance_id: resolved.instance_id,
				attempt_id: resolved.attempt_id,
			},
		};
	}
	const speaker = resolveLadderNodeSpeaker(config.session_dir, config.task_id, srcId);
	if (speaker.state === "waiting") return undefined;
	if (speaker.state === "done") {
		const final = speaker.final;
		return {
			readyInstanceId: final.last_instance_id,
			resultKey: final.last_key,
			attemptId: final.last_attempt_id,
			expected: {
				...sourceExpectation(config, srcId, srcAttempt),
				instance_id: final.last_instance_id,
				attempt_id: final.last_attempt_id,
			},
		};
	}
	const key = sourceKey(config, srcId, srcAttempt);
	return {
		readyInstanceId: srcId,
		resultKey: key,
		attemptId: config.review_plan ? key : undefined,
		expected: sourceExpectation(config, srcId, srcAttempt),
	};
}

/** May this edge admit the node, given what its source recorded, the effective dependency policy, and the evidence its required checks have now? */
export function admissionForEdge(
	config: WorkerConfig,
	sourceInstanceId: string,
	record: { completion?: WorkerCompletion; disposition?: Disposition },
	sourceAttempt?: number,
): AdmissionDecision {
	const execution = executionOf(record);
	const node_id = sourceNode(config, sourceInstanceId);
	if (!execution) return { admit: false, outcome: "wait", reason: `${node_id} has not recorded an outcome` };
	const reported = execution.state === "succeeded" || execution.state === "partial";
	const required = upstreamRequiredChecks(config, sourceInstanceId);
	// Finding D: read required-check evidence from the winning ladder instance/key, not the root!
	const info = reported ? resolveSourceInfo(config, sourceInstanceId, sourceAttempt) : undefined;
	const checks = reported
		? verifyEvidence(
			config.session_dir,
			info?.readyInstanceId ?? sourceInstanceId,
			config.project_cwd,
			required,
			config.task_id,
			info?.resultKey ?? sourceKey(config, sourceInstanceId, sourceAttempt),
		).map(({ check, status }) => ({ name: check, status }))
		: [];
	const policy = inboundEdgesOf(config).length > 1
		? effectiveDependencyPolicy(config.join_policy, dependencyPolicyOf(config, true))
		: dependencyPolicyOf(config, true)!;
	return decideAdmission({ policy, predecessor: { node_id, execution }, checks });
}

/** Error thrown when reading factory direction storage for a closed-lane gate fails non-transiently (e.g. corrupt/missing DB). */
export class LaneDirectionDbError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "LaneDirectionDbError";
	}
}

/** Classify transient database lock/busy errors by SQLite/Node error code first, falling back to message patterns. */
export function isTransientDbError(error: unknown): boolean {
	const rawErrcode = (error as { errcode?: unknown } | undefined)?.errcode;
	const baseErrcode = typeof rawErrcode === "number" ? (rawErrcode & 0xff) : undefined;
	if (baseErrcode === 5 /* SQLITE_BUSY */ || baseErrcode === 6 /* SQLITE_LOCKED */) return true;
	const code = (error as { code?: unknown } | undefined)?.code;
	if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code === "EBUSY" || code === "EAGAIN") return true;
	const msg = errorMessage(error);
	return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg);
}

/** Return true if an error represents non-transient SQLite/factory DB corruption or unreadability. */
export function isCorruptDbError(error: unknown): boolean {
	if (error instanceof LaneDirectionDbError) return true;
	if (isTransientDbError(error)) return false;
	const rawErrcode = (error as { errcode?: unknown } | undefined)?.errcode;
	if (typeof rawErrcode === "number") return true;
	const code = (error as { code?: unknown } | undefined)?.code;
	return code === "ERR_SQLITE_ERROR";
}

function evaluateForwardLaneGate(
	config: WorkerConfig,
	sourceLoop: ReviewLoop,
	sourceInstanceId: string,
	sourceNodeId: string,
	sourceAttempt: number | undefined,
	record: { completion?: WorkerCompletion; disposition?: Disposition },
): Extract<AdmissionDecision, { admit: false }> | undefined {
	if (!config.lanes || sourceLoop === ownLoop(config) || sourceInstanceId !== sourceLoop.reviewer) return undefined;
	const execution = executionOf(record);
	// `succeeded` can only come from a completion; disposition states deliberately exclude it.
	if (execution?.state !== "succeeded" || reviewVerdict(sourceLoop, record.completion!.result) !== "approve") return undefined;
	const attempt = sourceAttempt
		?? (record.completion?.identity?.attempt_id ? attemptNumber(record.completion.identity.attempt_id) : undefined)
		?? (sourceInstanceId === config.predecessor ? config.predecessor_attempt : undefined)
		?? 1;
	const assessment = assessRiskLane({
		sessionDir: config.session_dir,
		runId: config.task_id,
		projectCwd: config.project_cwd,
		lanes: config.lanes,
		reviewerInstance: sourceLoop.reviewer,
		reviewerNodeId: sourceNodeId,
		attempt,
		reviewPlan: config.review_plan,
		liveIfNoAfterSnapshot: false,
	});
	if (assessment.lane === "contained") return undefined;
	if (assessment.lane === "closed") {
		if (!config.factory_managed) {
			const blocked = closedLaneBlockedDetails(sourceNodeId, assessment);
			return { admit: false, outcome: "blocked", reason: blocked.reason, causes: blocked.causes };
		}
		const pathsText = assessment.deciding_paths.length > 0 ? assessment.deciding_paths.join(", ") : (assessment.reason ?? "unknown scope");
		try {
			const { binding, approveInterventionEnabled } = readDecisionDirection(config.factory_managed.state_db_path, {
				factory_id: config.factory_managed.factory_id,
				input_id: config.factory_managed.input_id,
				attempt_id: config.factory_managed.attempt_id,
				task_id: config.task_id,
				node_id: sourceNodeId,
				node_attempt_id: attemptKey(config.review_plan, sourceLoop.reviewer, attempt),
			}, config.review_plan, config.roster ?? []);
			if (!approveInterventionEnabled) {
				const blocked = closedLaneBlockedDetails(sourceNodeId, assessment);
				return { admit: false, outcome: "blocked", reason: blocked.reason, causes: blocked.causes };
			}
			if (!binding || binding.verdict !== sourceLoop.approve) {
				const reason = `${sourceNodeId} approval in closed risk lane (${pathsText}) cannot route without a recorded human approval choice for attempt ${attempt}`;
				return { admit: false, outcome: "blocked", reason, causes: [{ node_id: sourceNodeId, state: "blocked", reason }] };
			}
		} catch (error) {
			const msg = errorMessage(error);
			if (isTransientDbError(error) || /Request .+ is still open/i.test(msg)) {
				return {
					admit: false,
					outcome: "wait",
					reason: `${sourceNodeId} approval in closed risk lane (${pathsText}) is waiting on direction state: ${msg}`,
				};
			}
			if (/Factory attempt is fenced|verdict.*contradicts|was not received|Missing or contradictory approval binding|direction approval table is missing|bound decision requires version/i.test(msg)) {
				const reason = `${sourceNodeId} approval in closed risk lane (${pathsText}) cannot route: ${msg}`;
				return { admit: false, outcome: "blocked", reason, causes: [{ node_id: sourceNodeId, state: "blocked", reason }] };
			}
			throw new LaneDirectionDbError(msg, { cause: error });
		}
	}
	const loopChecks = verifyLoopRequiredChecks({
		sessionDir: config.session_dir,
		projectCwd: config.project_cwd,
		taskId: config.task_id,
		loopMembers: sourceLoop.members,
		reviewPlan: config.review_plan,
		attempt,
		upstreamContracts: config.upstream_contracts,
	});
	if (loopChecks.blockers.length > 0) {
		const unknownSuffix = assessment.unknown_scope ? ` (unknown change scope${assessment.reason ? `: ${assessment.reason}` : ""})` : "";
		const reason = `${sourceNodeId} approval in ${assessment.lane} risk lane${unknownSuffix} cannot route: ${loopChecks.blockers.join("; ")}`;
		const causes: CauseRef[] = loopChecks.checks
			.filter(entry => entry.status !== "passing")
			.map(entry => ({
				node_id: entry.instance_id === sourceLoop.reviewer ? sourceNodeId : sourceNode(config, entry.instance_id),
				state: "blocked" as const,
				reason: `check "${entry.check}": ${entry.status} evidence`,
				check: { name: entry.check, evidence: entry.status },
			}));
		return { admit: false, outcome: "blocked", reason, causes };
	}
	return undefined;
}

export function admission(
	config: WorkerConfig,
	record: { completion?: WorkerCompletion; disposition?: Disposition },
	finalization?: ReturnType<typeof readFinalization>,
): AdmissionDecision {
	const loop = reviewLoopFor(config.review_plan, config.predecessor!);
	const resolvedFinalization = finalization ?? (config.lanes && loop && loop !== ownLoop(config) ? readFinalization(config.session_dir, config.task_id, loop, config.predecessor!) : undefined);
	if (loop && resolvedFinalization) {
		const blocked = blockedReviewForwardEdge(loop, resolvedFinalization, predecessorNode(config), executionOf(record), record.completion?.result);
		if (blocked) return blocked;
	}
	if (config.lanes && loop) {
		const laneBlocked = evaluateForwardLaneGate(
			config,
			loop,
			config.predecessor!,
			predecessorNode(config),
			resolvedFinalization ? attemptNumber(resolvedFinalization.attempt_id) : config.predecessor_attempt,
			record,
		);
		if (laneBlocked) return laneBlocked;
	}
	return admissionForEdge(config, config.predecessor!, record);
}

/** True when a single-predecessor result is a failure whose handoff was never claimed by this destination attempt. */
export function hasUnclaimedPredecessorFailure(
	config: WorkerConfig,
	record: { completion?: WorkerCompletion; disposition?: Disposition },
): boolean {
	return record.completion?.result.status === "failure"
		&& !existsSync(handoffClaimPath(config.session_dir, activeKey(config), handoffSourceScope(config)));
}

/** Return true when `offer.result_path` parses as a valid completion with `status === "failure"`. */
export function isOfferResultFailure(
	config: WorkerConfig,
	offer: { source: { instance_id: string; attempt_id: string }; result_path: string },
): boolean {
	try {
		if (existsSync(offer.result_path)) {
			const info = resolveSourceInfo(config, offer.source.instance_id, attemptNumber(offer.source.attempt_id));
			const comp = parseCompletion(readJson<unknown>(offer.result_path), info?.expected ??
				sourceExpectation(config, offer.source.instance_id, attemptNumber(offer.source.attempt_id)));
			return comp.result.status === "failure";
		}
	} catch { /* admission validates the saved result */ }
	return false;
}

export function evaluateJoinAdmission(config: WorkerConfig, inbound: string[]):
	| { outcome: "admit" }
	| { outcome: "wait"; pendingSources: string[] }
	| { outcome: "blocked"; reason: string; causes: CauseRef[] } {
	const pendingSources: string[] = [];
	const blockedReasons: string[] = [];
	const allCauses: CauseRef[] = [];
	const seenCause = new Set<string>();
	const pushCauses = (causes: CauseRef[]) => {
		for (const cause of causes) {
			const key = `${cause.node_id}/${cause.state}/${cause.check?.name ?? ""}`;
			if (!seenCause.has(key)) { seenCause.add(key); allCauses.push(cause); }
		}
	};
	const destLoop = ownLoop(config);
	for (const src of inbound) {
		const srcLoop = reviewLoopFor(config.review_plan, src);
		let sourceAttempt: number | undefined;
		let finalization: ReturnType<typeof readFinalization>;
		if (srcLoop && srcLoop !== destLoop) {
			finalization = readFinalization(config.session_dir, config.task_id, srcLoop, src);
			if (!finalization) {
				pendingSources.push(src);
				continue;
			}
			sourceAttempt = attemptNumber(finalization.attempt_id);
		} else if (srcLoop) {
			const expected = revisionSourceForAttempt(config.session_dir, config.task_id, srcLoop, config.instance_id, attemptNumber(config.attempt_id), src);
			if (expected.predecessor !== src) { pendingSources.push(src); continue; }
			sourceAttempt = expected.predecessor_attempt;
		}
		const rec = sourceRecord(config, src, sourceAttempt);
		const execution = executionOf(rec);
		if (!execution || execution.state === "needs_attention") {
			pendingSources.push(src);
			continue;
		}
		const closed = srcLoop && finalization
			? blockedReviewForwardEdge(srcLoop, finalization, sourceNode(config, src), execution, rec.completion?.result)
			: undefined;
		if (closed) {
			blockedReasons.push(closed.reason);
			pushCauses(closed.causes);
			continue;
		}
		if (config.lanes && srcLoop) {
			const laneDecision = evaluateForwardLaneGate(config, srcLoop, src, sourceNode(config, src), sourceAttempt, rec);
			if (laneDecision) {
				if (laneDecision.outcome === "wait") {
					pendingSources.push(src);
				} else {
					blockedReasons.push(laneDecision.reason);
					pushCauses(laneDecision.causes);
				}
				continue;
			}
		}
		const dec = admissionForEdge(config, src, rec, sourceAttempt);
		if (!dec.admit) {
			if (dec.outcome === "wait") {
				pendingSources.push(src);
			} else {
				blockedReasons.push(dec.reason);
				pushCauses(dec.causes);
			}
		}
	}
	if (blockedReasons.length > 0) return { outcome: "blocked", reason: blockedReasons.join("; "), causes: allCauses };
	if (pendingSources.length > 0) return { outcome: "wait", pendingSources };
	return { outcome: "admit" };
}

/** Evaluate a single-predecessor edge, resolving awaited review-loop finalization before checking admission. */
export function evaluateSinglePredecessorStatus(
	config: WorkerConfig,
	awaitedLoop: ReviewLoop | undefined,
): {
	finalization: ReturnType<typeof readFinalization>;
	incoming: WorkerConfig;
	record: { completion?: WorkerCompletion; disposition?: Disposition };
	execution: NodeExecution | undefined;
	blocked?: Extract<AdmissionDecision, { admit: false; outcome: "blocked" }>;
} {
	const finalization = awaitedLoop && readFinalization(config.session_dir, config.task_id, awaitedLoop, config.predecessor!);
	const incoming = finalization ? { ...config, predecessor_attempt: attemptNumber(finalization.attempt_id) } : config;
	const record = (!awaitedLoop || finalization) ? predecessorRecord(incoming) : {};
	const execution = executionOf(record);
	let blocked: Extract<AdmissionDecision, { admit: false; outcome: "blocked" }> | undefined;
	if (config.version !== 1) {
		const closedEdge = awaitedLoop && blockedReviewForwardEdge(awaitedLoop, finalization, predecessorNode(config), execution, record.completion?.result);
		const decision = closedEdge ?? (execution && (record.disposition || record.completion!.delivery !== "sent" || hasUnclaimedPredecessorFailure(incoming, record))
			? admission(incoming, record, finalization)
			: undefined);
		if (decision && !decision.admit && decision.outcome === "blocked") {
			blocked = decision;
		}
	}
	return { finalization, incoming, record, execution, blocked };
}

/** Extract the best available useful-activity timestamp from a progress snapshot (never raw heartbeat if activity/start exists). */
export function progressTimestamp(p: ProgressSnapshot): number {
	if (Number.isFinite(p.activity_at)) return p.activity_at!;
	if (Number.isFinite(p.started_at)) return p.started_at!;
	return p.updated_at;
}

/** Inspect whether an instance's readiness record (or active ladder speaker's) still corresponds to a live OS process. */
export function processState(config: WorkerConfig, id: string): "alive" | "exited" | "unknown" {
	const speaker = resolveLadderNodeSpeaker(config.session_dir, config.task_id, id);
	const targetId = speaker.state === "done"
		? speaker.final.last_instance_id
		: speaker.state === "waiting"
			? speaker.active_instance_id
			: id;
	try {
		const ready = parseWorkerReady(readJson<unknown>(readyPath(config.session_dir, targetId)));
		if (ready.task_id === config.task_id && ready.token === config.token && ready.instance_id === targetId) {
			return processAlive(ready) ? "alive" : "exited";
		}
	} catch { /* unreadable readiness is not proof of life */ }
	return "unknown";
}

/** Classify whether an upstream instance has an active or lost human direction wait. */
export function humanWait(config: WorkerConfig, id: string, p: ProgressSnapshot | undefined): "live" | "lost" | undefined {
	if (!p || p.token !== config.token || humanWaitStartedAt(p) === undefined) return undefined;
	return Date.now() - p.updated_at <= HEARTBEAT_STALE_MS && processState(config, id) === "alive" ? "live" : "lost";
}

/** A checkout wait excuses dependency inactivity only while its explicit marker, heartbeat, and owner process are live. */
export function liveCheckoutAdmissionWait(config: WorkerConfig, id: string, p: ProgressSnapshot | undefined): boolean {
	return Boolean(p && p.token === config.token && p.state === "waiting" && Number.isFinite(p.checkout_wait_since) &&
		Number.isFinite(p.updated_at) && Date.now() - p.updated_at <= HEARTBEAT_STALE_MS && processState(config, id) === "alive");
}

export interface UpstreamProgress {
	snapshot?: ProgressSnapshot;
	activity?: number;
	settled?: boolean;
	/** True when an upstream model-ladder node has not finalized yet (even while waiting for dispatcher). */
	ladder_active?: boolean;
}

/** Read the latest attempt's progress, completion, and disposition activity timestamps for one upstream instance. */
export function readInstanceProgress(config: WorkerConfig, id: string, predecessors?: Map<string, string[]>): UpstreamProgress {
	const node: UpstreamProgress = {};
	const bump = (ts: number) => {
		if (Number.isFinite(ts) && (node.activity === undefined || ts > node.activity)) node.activity = ts;
	};
	const ladderSpeaker = resolveLadderNodeSpeaker(config.session_dir, config.task_id, id);
	if (ladderSpeaker.state !== "not_ladder") {
		for (const rec of ladderSpeaker.chain) {
			bump(Date.parse(rec.committed_at));
			bump(Date.parse(rec.updated_at));
		}
		if (ladderSpeaker.state === "done") {
			bump(Date.parse(ladderSpeaker.final.finalized_at));
			node.settled = true;
			return node;
		}
		// Finding 2 (r4): once a launching successor has reported ready, count the wait limit from its readiness.
		const latestSucc = ladderSpeaker.chain.at(-1);
		if (latestSucc?.phase === "launching") {
			const rdyFile = readyPath(config.session_dir, latestSucc.successor_instance_id);
			if (existsSync(rdyFile)) {
				try { bump(statSync(rdyFile).mtimeMs); } catch { /* ignore */ }
			}
		}
		// Finding A & F: only defer while the ladder can still move (never when stopped_for_attention, blocked, cancelled, or finished).
		node.ladder_active = ladderCanStillMove(config.session_dir, config.task_id, id, config.version);
		const activeId = ladderSpeaker.active_instance_id;
		const activeKeyId = ladderSpeaker.active_attempt_id && config.review_plan ? ladderSpeaker.active_attempt_id : activeId;
		const expected = { ...sourceExpectation(config, id), instance_id: activeId, ...(config.review_plan && ladderSpeaker.active_attempt_id ? { attempt_id: ladderSpeaker.active_attempt_id } : {}) };
		try {
			const p = readJson<ProgressSnapshot>(join(config.session_dir, `${activeId}.progress.json`));
			if (p.token === config.token) {
				node.snapshot = p;
				if (p.state === "working") bump(progressTimestamp(p));
			}
		} catch { /* no progress yet */ }
		if (activeId !== id) {
			try {
				const rp = readJson<ProgressSnapshot>(join(config.session_dir, `${id}.progress.json`));
				if (rp.token === config.token) {
					bump(progressTimestamp(rp));
				}
			} catch { /* ignore */ }
		}
		try {
			const res = resultPath(config.session_dir, activeKeyId);
			if (existsSync(res)) bump(Date.parse(parseCompletion(readJson<unknown>(res), expected).completed_at));
		} catch { /* ignore */ }
		try {
			const disp = dispositionPath(config.session_dir, activeKeyId);
			if (existsSync(disp)) bump(Date.parse(parseDisposition(readJson<unknown>(disp), expected).recorded_at));
		} catch { /* ignore */ }
		return node;
	}
	const member = config.roster?.find(m => m.instance_id === id);
	const predId = (member ? inboundEdgesOf(member)[0] : undefined)
		?? predecessors?.get(id)?.[0]
		?? (member ? config.roster?.[config.roster.indexOf(member) - 1]?.instance_id : undefined);
	const current = config.review_plan && member
		? latestReviewAttempt({
			dir: config.session_dir,
			runId: config.task_id,
			plan: config.review_plan,
			instance: id,
			node: member.node_id,
			predecessor: predId,
		})
		: undefined;
	const key = attemptKey(config.review_plan, id, current?.number);
	const expected = { ...sourceExpectation(config, id), ...(config.review_plan ? { attempt_id: key } : {}) };
	try {
		const p = readJson<ProgressSnapshot>(join(config.session_dir, `${id}.progress.json`));
		if (p.token === config.token && (!config.review_plan || p.attempt_id === key)) {
			node.snapshot = p;
			if (p.state === "working") bump(progressTimestamp(p));
		}
	} catch { /* no progress yet */ }
	try {
		const res = resultPath(config.session_dir, key);
		if (existsSync(res)) {
			bump(Date.parse(parseCompletion(readJson<unknown>(res), expected).completed_at));
			node.settled = true;
		}
	} catch { /* ignore */ }
	try {
		const disp = dispositionPath(config.session_dir, key);
		if (existsSync(disp)) {
			bump(Date.parse(parseDisposition(readJson<unknown>(disp), expected).recorded_at));
			node.settled = true;
		}
	} catch { /* ignore */ }
	return node;
}

/** Read progress snapshots and settled timestamps across a set of upstream instances. */
export function readUpstreamProgress(
	config: WorkerConfig,
	upstreamInstances: Iterable<string>,
	predecessors?: Map<string, string[]>,
): Map<string, UpstreamProgress> {
	const progress = new Map<string, UpstreamProgress>();
	for (const id of upstreamInstances) progress.set(id, readInstanceProgress(config, id, predecessors));
	return progress;
}

/** Return the most recent activity timestamp across `instances`, or undefined if none recorded any. */
export function latestInstanceActivity(
	config: WorkerConfig,
	instances: Iterable<string>,
	predecessors?: Map<string, string[]>,
): number | undefined {
	let latest: number | undefined;
	for (const id of instances) {
		const activity = readInstanceProgress(config, id, predecessors).activity;
		if (activity !== undefined && (latest === undefined || activity > latest)) latest = activity;
	}
	return latest;
}

/** Return the latest activity timestamp across `ids` in `nodes`, bounded below by `fallbackTs`. */
export function latestUpstreamProgress(nodes: Map<string, UpstreamProgress>, ids: Iterable<string>, fallbackTs: number): number {
	return Math.max(fallbackTs, ...Array.from(ids, id => nodes.get(id)?.activity ?? fallbackTs));
}

/** True when any unsettled upstream node currently records a human wait marker. */
export function hasHumanWait(nodes: Map<string, UpstreamProgress>): boolean {
	return Array.from(nodes.values()).some(({ snapshot, settled }) => !settled && snapshot && humanWaitStartedAt(snapshot) !== undefined);
}

/** Walk upstream from `source` through live, fresh, waiting nodes (or settled members of an unfinished review loop); a dead or working middle step stops the walk. */
export function hasLiveUnbrokenCheckoutWait(
	config: WorkerConfig,
	nodes: Map<string, UpstreamProgress>,
	source: string,
	predecessors?: Map<string, string[]>,
): boolean {
	const visited = new Set<string>();
	const stack = [source];
	while (stack.length) {
		const id = stack.pop()!;
		if (visited.has(id)) continue;
		visited.add(id);
		const node = nodes.get(id) ?? readInstanceProgress(config, id, predecessors);
		if (node.settled) {
			// A parked member of an unfinished review loop can have a saved attempt-1 result while another member waits for a checkout on a revision.
			const loop = config.review_plan ? reviewLoopFor(config.review_plan, id) : undefined;
			if (loop) {
				let finalized = false;
				try {
					finalized = Boolean(readFinalization(config.session_dir, config.task_id, loop, loop.reviewer));
				} catch {
					finalized = false;
				}
				if (!finalized) {
					for (const member of loop.members) {
						if (member !== id) stack.push(member);
					}
				}
			}
			continue;
		}
		const p = node.snapshot;
		if (!p || p.token !== config.token || p.state !== "waiting" ||
			!Number.isFinite(p.updated_at) || Date.now() - p.updated_at > HEARTBEAT_STALE_MS ||
			processState(config, id) !== "alive") continue;
		if (Number.isFinite(p.checkout_wait_since)) return true;
		for (const parent of predecessors?.get(id) ?? []) stack.push(parent);
	}
	return false;
}

/** Walk unresolved dependency paths from `source` to check whether a live or lost human wait explains waiting. */
export function upstreamHumanWait(
	config: WorkerConfig,
	source: string,
	nodes: Map<string, UpstreamProgress>,
	predecessors?: Map<string, string[]>,
): "live" | "lost" | undefined {
	const visit = new Set([source]);
	let lost = false;
	for (const id of visit) {
		const node = nodes.get(id);
		if (node?.settled) continue;
		const p = node?.snapshot;
		const wait = humanWait(config, id, p);
		if (wait === "live") return "live";
		if (wait === "lost") lost = true;
		if (p?.state === "working" || p?.state === "completed" || processState(config, id) === "exited") continue;
		for (const parent of predecessors?.get(id) ?? []) visit.add(parent);
	}
	return lost ? "lost" : undefined;
}

/** Return this node's ownership record when it is currently waiting on write-ownership holders. */
export function handoffOwnershipWait(cfg: WorkerConfig): OwnershipAdmissionRecord | undefined {
	const path = ownershipPath(cfg.session_dir, cfg.instance_id);
	if (cfg.version === 1 || !existsSync(path)) return undefined;
	const record = parseOwnershipRecord(readJson<unknown>(path), ownershipExpectation(cfg));
	if (record.state === "waiting") return record;
	return undefined;
}

/** Return all upstream instance IDs whose model ladders may defer this node's wait limit (covers graph ancestors and earlier chain steps). */
export function ladderAncestorInstances(
	config: WorkerConfig,
	inboundSources: readonly string[],
	predecessors?: Map<string, string[]>,
	awaitedLoopMembers?: readonly string[],
): string[] {
	if (predecessors) return [...graphAncestors(predecessors, [...inboundSources])];
	if (config.topology === "chain" && config.roster?.length) {
		const idx = config.roster.findIndex(m => m.instance_id === config.instance_id);
		if (idx > 0) return config.roster.slice(0, idx).map(m => m.instance_id);
	}
	return [...(awaitedLoopMembers ?? inboundSources)];
}

/** Build a linear predecessor map for a chain roster so graph/chain share one wait & human-wait evaluator. */
function chainPredecessorsMap(config: WorkerConfig): Map<string, string[]> | undefined {
	if (config.topology !== "chain" || !config.roster?.length) return undefined;
	const map = new Map<string, string[]>();
	for (let i = 1; i < config.roster.length; i++) {
		map.set(config.roster[i]!.instance_id, [config.roster[i - 1]!.instance_id]);
	}
	return map;
}

export interface DependentWaitParams {
	config: WorkerConfig;
	inboundSources: readonly string[];
	predecessors?: Map<string, string[]>;
	awaitedLoop?: ReviewLoop;
	waitingSince: number;
	/** Per-source wait-clock baselines updated only for sources with a live checkout wait (never resetting stalled siblings). */
	sourceWaitingSince?: ReadonlyMap<string, number>;
	dependencyWaitMs: number;
	joinWakeSources?: ReadonlySet<string>;
	pendingSources?: readonly string[];
	withoutOffers?: readonly string[];
	ownershipWait?: OwnershipAdmissionRecord;
	missingOffer?: boolean;
	singleExecution?: NodeExecution;
	nowMs?: number;
}

export type DependentWaitDecision =
	| { action: "wait"; resetSources?: string[] }
	| { action: "timeout"; reason: string; causes: CauseRef[]; label: string };

/**
 * Single shared wait-limit evaluator ("has this dependent waited too long?") used by both agent
 * workers and command/delegate runners, across graphs, chains, joins, and single predecessors.
 * Eliminates divergent chain vs graph and agent vs command wait logic.
 */
export function evaluateDependentWait(params: DependentWaitParams): DependentWaitDecision {
	const {
		config, inboundSources, awaitedLoop, waitingSince, sourceWaitingSince, dependencyWaitMs,
		joinWakeSources, pendingSources = [], withoutOffers = [],
		ownershipWait, missingOffer = false, singleExecution, nowMs = Date.now(),
	} = params;
	const isJoin = inboundSources.length > 1;
	const effectivePredecessors = params.predecessors ?? chainPredecessorsMap(config);
	const upstreamInstances = ladderAncestorInstances(config, inboundSources, effectivePredecessors, awaitedLoop?.members);
	const sourcePaths = new Map(inboundSources.map(src => [
		src,
		effectivePredecessors ? [...graphAncestors(effectivePredecessors, [src])] : upstreamInstances,
	]));

	let sources: string[];
	if (isJoin) {
		const unresolved = new Set([...pendingSources, ...withoutOffers]);
		const unheard = joinWakeSources ? inboundSources.filter(src => !joinWakeSources.has(src)) : [];
		sources = unresolved.size ? [...unresolved] : unheard.length ? unheard : [...inboundSources];
	} else {
		sources = [...inboundSources];
	}

	// Defer only while an ancestor ladder on this inbound path is waiting for the dispatcher to start
	// or finalize an attempt (never while running/hung, once ready, or when stopped/blocked/cancelled/done).
	sources = sources.filter(src => !hasActiveUpstreamLadder(config, sourcePaths.get(src) ?? [src]));
	if (!sources.length) return { action: "wait" };

	const upstream = readUpstreamProgress(config, upstreamInstances, effectivePredecessors);
	const baseFor = (src: string) => Math.max(waitingSince, sourceWaitingSince?.get(src) ?? waitingSince);
	const expired = (ids: Iterable<string>, base = waitingSince) => nowMs - latestUpstreamProgress(upstream, ids, base) > dependencyWaitMs;
	const expiredFor = (src: string, ids: Iterable<string>) => expired(ids, baseFor(src));

	if (isJoin || !singleExecution) {
		const waits = hasHumanWait(upstream) ? sources.map(src => upstreamHumanWait(config, src, upstream, effectivePredecessors)) : [];
		const checkoutSources = sources.filter(src => hasLiveUnbrokenCheckoutWait(config, upstream, src, effectivePredecessors));
		const checkoutSet = new Set(checkoutSources);
		if (waits.some(Boolean)) {
			// Human and checkout waits excuse only their own inbound path (and never across a dead or working middle step).
			sources = sources.filter((src, i) => waits[i] !== "live" &&
				!checkoutSet.has(src) && expiredFor(src, sourcePaths.get(src)!));
			if (!sources.length) return { action: "wait", ...(checkoutSources.length ? { resetSources: checkoutSources } : {}) };
		} else if (checkoutSources.length) {
			sources = sources.filter(src => !checkoutSet.has(src) && expiredFor(src, sourcePaths.get(src)!));
			if (!sources.length) return { action: "wait", resetSources: checkoutSources };
		} else if (sources.length === 1) {
			if (!expiredFor(sources[0]!, upstreamInstances)) return { action: "wait" };
		} else if (!expired(upstreamInstances)) {
			return { action: "wait" };
		} else if (sources.some(src => sourceWaitingSince?.has(src))) {
			const stalled = sources.filter(src => expiredFor(src, sourcePaths.get(src)!));
			if (!stalled.length) return { action: "wait" };
			sources = stalled;
		}
	} else if (!expiredFor(sources[0]!, upstreamInstances)) {
		return { action: "wait" };
	}

	if (!isJoin) {
		const predId = config.predecessor ?? sources[0]!;
		const predNode = sourceNode(config, predId);
		const state = singleExecution?.state;
		if (ownershipWait) {
			const msg = `${predNode} finished but ${missingOffer
				? "its previously validated handoff offer is missing"
				: "its handoff offer is on record but no notification admitted the node"}`;
			return {
				action: "timeout",
				reason: msg,
				causes: [{ node_id: predNode, state: state && state !== "pending" ? state : "needs_attention", reason: msg }],
				label: "Chain dependency failed",
			};
		}
		const speaker = resolveLadderNodeSpeaker(config.session_dir, config.task_id, predId);
		const activePredId = speaker.state === "done"
			? speaker.final.last_instance_id
			: speaker.state === "waiting"
				? speaker.active_instance_id
				: predId;
		const progress = upstream.get(predId)?.snapshot;
		if (progress?.token === config.token && progress.state === "working" && Number.isFinite(progress.activity_at)) {
			const hbAge = Math.max(0, nowMs - progress.updated_at);
			const proc = processState(config, predId);
			const detail = proc === "exited" ? "process exited" : hbAge > HEARTBEAT_STALE_MS ? "heartbeat stale" : proc === "alive" ? "live but stalled" : "liveness unknown";
			const msg = `No useful progress or handoff from ${activePredId} for ${dependencyWaitMs}ms (last heartbeat ${hbAge}ms ago — ${detail})`;
			return {
				action: "timeout",
				reason: msg,
				causes: [{ node_id: predNode, state: state && state !== "pending" ? state : "needs_attention", reason: msg }],
				label: "Chain dependency failed",
			};
		}
		const msg = `No predecessor progress or handoff from ${activePredId} for ${dependencyWaitMs}ms`;
		return {
			action: "timeout",
			reason: msg,
			causes: [{ node_id: predNode, state: state && state !== "pending" ? state : "needs_attention", reason: msg }],
			label: "Chain dependency failed",
		};
	}

	const names = sources.map(src => sourceNode(config, src));
	const reason = `No upstream progress or handoff from ${names.join(", ")} for ${dependencyWaitMs}ms`;
	const causes = sources.map((src, index): CauseRef => {
		const state = executionOf(sourceRecord(config, src))?.state;
		if (state === "succeeded" || state === "partial") {
			const detail = withoutOffers.includes(src)
				? (ownershipWait ? "its previously validated handoff offer is missing" : "its handoff never arrived")
				: "its handoff offer is on record but no notification admitted the join";
			return { node_id: names[index]!, state: "needs_attention", reason: `${names[index]} finished (${state}) but ${detail}` };
		}
		return { node_id: names[index]!, state: state && state !== "pending" ? state : "needs_attention", reason: processState(config, src) === "exited" ? `${names[index]} process exited without recording an outcome` : reason };
	});
	const missing = causes.filter(cause => cause.reason !== reason).map(cause => cause.reason);
	return {
		action: "timeout",
		reason: [reason, ...missing].join("; "),
		causes,
		label: "Join dependency failed",
	};
}

/** True when any instance in `instances` is a model ladder that can still move (Findings A & F). */
export function hasActiveUpstreamLadder(
	config: WorkerConfig,
	instances: Iterable<string>,
): boolean {
	for (const id of instances) {
		if (ladderCanStillMove(config.session_dir, config.task_id, id, config.version)) return true;
	}
	return false;
}

/** Identify any write-ownership holders that are uncertain or stalled past `dependencyWaitMs`. */
export function findStalledOwnershipHolders(
	cfg: WorkerConfig,
	waitingOn: OwnershipWaitDetail[],
	ownershipWaitSince: string | undefined,
	waitingSince: number,
	dependencyWaitMs: number,
	predecessors?: Map<string, string[]>,
): { stalled: OwnershipWaitDetail[]; reason: string; causes: CauseRef[]; message: string } | undefined {
	const recordedWait = ownershipWaitSince ? Date.parse(ownershipWaitSince) : Number.NaN;
	const stalled = waitingOn.filter(holder => {
		if (holder.status === "uncertain") return true;
		// Finding F: a holder whose ladder can still move must not time out waiting siblings while dispatcher is closed.
		if (hasActiveUpstreamLadder(cfg, [holder.instance_id])) return false;
		const loop = reviewLoopFor(cfg.review_plan, holder.instance_id);
		const tracked = loop
			? [...loop.members, ...(loop.fallback?.instance_id ? [loop.fallback.instance_id] : [])]
			: [holder.instance_id];
		const latest = latestInstanceActivity(cfg, tracked, predecessors);
		const lastActivity = latest ?? (Number.isFinite(recordedWait) ? recordedWait : waitingSince);
		return Date.now() - lastActivity > dependencyWaitMs;
	});
	if (stalled.length === 0) return undefined;
	const reason = `Timed out waiting for write ownership held by ${stalled.map(holder => holder.node_id).join(", ")}`;
	const causes: CauseRef[] = stalled.map((holder): CauseRef => ({
		node_id: holder.node_id,
		state: holder.status === "uncertain" ? "needs_attention" : "running",
		reason: holder.status === "uncertain" ? holder.reason : `${holder.reason}; no useful progress for ${dependencyWaitMs}ms`,
	}));
	const message = [reason, ...causes.map(cause => `${cause.node_id}: ${cause.reason}`)].join("; ");
	return { stalled, reason, causes, message };
}

/** Resolve `host_ref` and `pane_id` metadata to persist in `.ready.json` from the node's Host environment. */
export function resolveReadyHostMetadata(
	config: Pick<WorkerConfig, "session_dir" | "task_id" | "host_backend">,
	env: NodeJS.ProcessEnv = process.env,
): { host_ref?: HostNodeRef; pane_id?: string } {
	const paneId = env.HERDR_ENV === "1" ? env.HERDR_PANE_ID?.trim() || undefined : undefined;
	const hcTerminalId = typeof env.HC_TERMINAL_ID === "string" && !env.HC_TERMINAL_ID.includes("\0")
		? env.HC_TERMINAL_ID.trim() || undefined
		: undefined;
	let recordedBackend: HostBackendName | undefined = config.host_backend;
	const manifestFile = join(config.session_dir, "manifest.json");
	if (!recordedBackend && existsSync(manifestFile)) {
		try {
			recordedBackend = hostBackendOf(parseManifest(readJson<unknown>(manifestFile), config.task_id));
		} catch { /* unreadable manifest is surfaced on fallback if needed */ }
	}
	const useHcRef = recordedBackend === "hc"
		? Boolean(hcTerminalId)
		: recordedBackend === "herdr"
			? false
			: Boolean(hcTerminalId);
	const useHerdrRef = recordedBackend === "hc"
		? false
		: Boolean(paneId);
	const hostRef: HostNodeRef | undefined = useHcRef
		? { backend: "hc", address: hcTerminalId! }
		: useHerdrRef
			? { backend: "herdr", pane_id: paneId! }
			: undefined;
	return {
		...(hostRef ? { host_ref: hostRef } : {}),
		...(useHerdrRef && paneId ? { pane_id: paneId } : {}),
	};
}

/** True when a completion's outbound handoffs are sent, unneeded, or already claimed by every routed successor. */
export function deliverySettled(cfg: WorkerConfig, completion: WorkerCompletion): boolean {
	if (completion.delivery === "sent" || completion.delivery === "not_required") return true;
	return !!cfg.review_plan && !!completion.identity && reviewDeliveryClaimed(cfg.session_dir, completion,
		reviewRoutes(cfg.session_dir, completion.identity, cfg.review_plan, completion.result,
			// Deliberately omit contracts.ts's roster fallback: team runs share a roster with no deliverable outbound edges.
			cfg.outbound_edges ?? (cfg.successor ? [cfg.successor] : [])));
}
