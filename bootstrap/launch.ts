/**
 * Run launch: request-key-then-run lock order, evidence preparation before Host start,
 * bounded parallel Host startup with partial-handle draining, readiness verification,
 * synchronous release handoff, and exclusive `release.json` publication.
 *
 * Consumes prepared launch data (`PreparedPlan` / `PreparedLaunchData`), never `PlanPreview`.
 */
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureSessionDir, generateTaskId, parseToolList, piAgentDir } from "./bootstrap-utils.ts";
import { cancelPath, DEFAULT_CANCEL_GRACE_MS, runCancelPath } from "./cancellation.ts";
import { mergeBriefConstraints } from "./constraints.ts";
import { boundRosterEntries, buildTaskInputRecord, canonicalJson, taskInputPath, upstreamIndexPath, type OutputContract, type RosterEntry } from "./contracts.ts";
import { requiredChecksOf } from "./evidence.ts";
import { generateFactoryTaskId, ManagedManifestContradictionError, readAndValidateManagedManifest } from "./factory-evidence.ts";
import { HANDOFF_PROTOCOL } from "./handoff.ts";
import type { Host, HostPreflightResult } from "./host.ts";
import { assertLaunchTimeEvidencePinned, launchTimeEvidenceFingerprintFields, summarizeLaunchTimeEvidence } from "./launch-evidence.ts";
import { effectiveAllowedSkills, isProjectTrustedInStore, modelMatches } from "./model-utils.ts";
import { WORKSPACE_STRATEGY } from "./ownership.ts";
import { DEFAULT_WRITE_SCOPE_MODE } from "./write-scope.ts";
import {
	assertManagedSessionParent, replayPlanMismatchError, requiredString, validateRequiredArtifactPaths,
	type PreparedLaunchData, type PreparedPlan, type ResolvedNodeIsolation, type RetainedFactoryDefinition,
} from "./planning.ts";
import { attemptKey, type ReviewPlan } from "./review-loop.ts";
import {
	assertNoSymlinkPath, atomicJson, atomicText, checkAbort, COMMAND_VERSION, CONSTRAINTS_VERSION,
	createDurableDirectoryPath, CURRENT_VERSION, delay, errorMessage,
	factoryRunPath, GRAPH_REVIEW_VERSION, GRAPH_VERSION, JOIN_GRAPH_VERSION, LANE_VERSION,
	nodeLabel, parseWorkerReady, processAlive, publishExclusive, readJson, readyPath,
	REVIEW_VERSION, SessionStore, unknownAllowedSkills, withRunLock, workerStartupMessages,
	type AgentLaunch, type BootstrapManifest, type FactoryManagedInfo, type WorkerConfig, type WorkerReady,
} from "./session-store.ts";

export const HOST_LAUNCH_CONCURRENCY = 4;

export interface RegistryEntry {
	pid: number;
	name: string;
	session_id: string;
	endpoint: string;
	cwd: string;
	model: string;
}

export interface LaunchDeps {
	env: NodeJS.ProcessEnv;
	home: string;
	extensionDir: string;
	pollMs?: number;
	store: SessionStore;
	now: () => number;
	selectAndPreflightHost: (signal?: AbortSignal) => Promise<{ host: Host; preflight: HostPreflightResult }>;
	dispatcher: () => RegistryEntry | undefined;
	isFactoryManagedRun: (taskId: string, cwd?: string, loadedManifest?: BootstrapManifest) => boolean;
	reconcileRun: (manifest: BootstrapManifest, persist: boolean) => BootstrapManifest;
	persistPreReleaseCancel: (
		manifest: BootstrapManifest,
		reason: string,
		scope: "run" | "node",
		entries: AgentLaunch[],
		nowIso: string,
		graceMs: number,
		writeDispositions: boolean,
		problems: Map<string, string>,
	) => void;
	closeOwnedEntries: (
		manifest: BootstrapManifest,
		selected: AgentLaunch[],
		subset: boolean,
		signal?: AbortSignal,
		persist?: boolean,
	) => Promise<{ closed: string[] }>;
}

export interface ExecutePreparedLaunchParams extends PreparedLaunchData {
	taskId?: string;
	workspaceId?: string;
	host?: Host;
	preflight?: HostPreflightResult;
	factoryManaged?: FactoryManagedInfo;
	submittedBrief?: string;
	durableWrites?: boolean;
	beforeRelease?: (manifest: BootstrapManifest, markReleaseCommitted?: () => void) => Record<string, unknown>;
	signal?: AbortSignal;
	update?: (manifest: BootstrapManifest) => void;
}

/** POSIX quoting, used only inside the generated /bin/sh launcher script, which /bin/sh itself parses. */
export function shellQuote(value: string): string {
	if (value.includes("\0")) throw new Error("Shell arguments cannot contain NUL characters");
	return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** Build the Pi CLI argument list for a bootstrap agent node, enforcing isolated defaults unless opted out or pre-change bound. */
export function buildAgentPiArgs(params: {
	coms: string;
	personaExtensions: string[];
	worker: string;
	instanceId: string;
	taskId: string;
	nodeLabelText: string;
	comsProject: string;
	expectedModel: string;
	thinking?: string;
	declaredTools?: string[];
	herdrStateExtension?: string;
	configPath: string;
	allowedSkills?: string[];
	startupMessage: string;
	isolation: ResolvedNodeIsolation;
}): string[] {
	const neededBuiltinsAndState: string[] = [];
	if (!params.isolation.legacyUnisolated && !params.isolation.inheritExtensions) {
		if (params.isolation.inheritMcp) {
			neededBuiltinsAndState.push("builtin:mcp", "builtin:codemode", "builtin:tool-search");
		}
		if (params.expectedModel.startsWith("llama.cpp/")) neededBuiltinsAndState.push("builtin:llama.cpp");
		if (params.declaredTools?.includes("codemode")) neededBuiltinsAndState.push("builtin:codemode");
		if (params.declaredTools?.includes("tool_search")) neededBuiltinsAndState.push("builtin:tool-search");
		if (params.herdrStateExtension) neededBuiltinsAndState.push(params.herdrStateExtension);
	}
	const orderedExtensions = [
		params.coms,
		...params.personaExtensions,
		...neededBuiltinsAndState,
		params.worker,
	];
	const seenExtensions = new Set<string>();
	const explicitExtensions: string[] = [];
	for (const ext of orderedExtensions) {
		if (!seenExtensions.has(ext)) {
			seenExtensions.add(ext);
			explicitExtensions.push("-e", ext);
		}
	}
	const isolationFlags = params.isolation.legacyUnisolated
		? []
		: [
			...(params.isolation.inheritExtensions ? [] : ["--no-extensions"]),
			...(params.isolation.inheritMcp ? [] : ["--no-mcp"]),
			...(params.isolation.contextFiles ? [] : ["--no-context-files"]),
			"--no-prompt-templates",
			"--no-themes",
			"--offline",
			...(params.allowedSkills !== undefined && params.allowedSkills.length === 0 ? ["--no-skills"] : []),
		];
	return [
		...isolationFlags,
		...explicitExtensions,
		"--cname", params.instanceId,
		"--purpose", `Bootstrap ${params.taskId}: ${params.nodeLabelText}`,
		"--project", params.comsProject,
		"--model", params.expectedModel,
		...(params.thinking !== undefined ? ["--thinking", params.thinking] : []),
		"--bootstrap-worker-config", params.configPath,
		...(params.allowedSkills === undefined ? [] : ["--allowed-skills", params.allowedSkills.join(",") || "none"]),
		...workerStartupMessages(params.startupMessage, params.allowedSkills !== undefined),
	];
}

function checkAllowedSkills(entry: AgentLaunch, ready: WorkerReady): void {
	if (!ready.unmatched_skills?.length) return;
	entry.error = unknownAllowedSkills(entry.persona_name, ready.unmatched_skills);
	throw new Error(`${nodeLabel(entry)}: ${entry.error}`);
}

/**
 * Locate `herdr-agent-state.ts` for isolated Herdr launches.
 * Prefer Pi's global `<agentDir>/extensions/herdr-agent-state.ts`; fall back to
 * `<cwd>/.pi/extensions/herdr-agent-state.ts` only when `cwd` is trusted in Pi's trust store.
 */
function herdrStateExtension(cwd: string, agentDir: string): string | undefined {
	const readCandidate = (candidate: string): string | undefined => {
		try {
			if (statSync(candidate).isFile()) {
				accessSync(candidate, constants.R_OK);
				return realpathSync(candidate);
			}
		} catch { /* try next */ }
		return undefined;
	};
	const globalCandidate = readCandidate(join(agentDir, "extensions", "herdr-agent-state.ts"));
	if (globalCandidate) return globalCandidate;
	const projectCandidate = readCandidate(join(cwd, ".pi", "extensions", "herdr-agent-state.ts"));
	if (projectCandidate && isProjectTrustedInStore(cwd, agentDir)) return projectCandidate;
	return undefined;
}

function assertManagedLocalManifestIntact(manifest: BootstrapManifest): void {
	if (!manifest.factory_managed) return;
	readAndValidateManagedManifest({
		manifestPath: join(manifest.session_dir, "manifest.json"),
		taskId: manifest.task_id,
		expectedToken: manifest.token,
		expectedSessionDir: manifest.session_dir,
		expectedMeta: manifest.factory_managed,
		sourceLabel: "run manifest.json",
	});
}

/**
 * Execute a prepared launch under the `requestKey -> taskId` lock hierarchy:
 * prepare durable evidence before Host start, launch nodes through a bounded parallel pool
 * retaining partial handles, verify readiness, run the synchronous `beforeRelease` handoff,
 * and publish `release.json` (never writing definite `abort.json` after an uncertain commit).
 */
export async function executePreparedLaunch(
	deps: LaunchDeps,
	params: ExecutePreparedLaunchParams,
): Promise<BootstrapManifest> {
	const { prepared, fingerprint, samePlan, signal, update } = params;
	const durable = !!params.durableWrites;
	const {
		cwd, cleanup, cleanupSettleMs, goal, acceptance_criteria, constraints, form,
		collaborationMode, failurePolicy, writeScope, nodes, readyTimeout, taskTimeout, dependencyWaitTimeout,
		livenessTimeout, cancelGrace, mapped, coms, worker, piBinary, commandNodeBinary,
		instances, inbound, outbound, attempts, ownershipSchedule, decisionPlan, lanes,
		launchEvidence, learnedConstraints,
	} = prepared;
	const effectiveConstraints = mergeBriefConstraints(constraints, learnedConstraints);
	const evidenceSummary = summarizeLaunchTimeEvidence(launchEvidence);
	const learnedSummary = evidenceSummary.learned_constraints;
	const instanceFor = (id: string) => instances[nodes.findIndex(node => node.node_id === id)];
	const reviewPlan: ReviewPlan | undefined = decisionPlan && {
		max_total_attempts: decisionPlan.max_total_attempts,
		max_total_attempts_source: decisionPlan.max_total_attempts_source,
		node_count: nodes.length,
		loops: [...decisionPlan.decisions].map(([id, decision]) => ({
			...decision, reviewer: instanceFor(id), target: instanceFor(decision.on_reject), members: decision.loop_body.map(instanceFor),
		})),
	};
	const comsMaxHops = Math.max(5, (decisionPlan?.max_total_attempts ?? nodes.length) + 2);
	const requestKey = params.requestId ? createHash("sha256").update(requiredString(params.requestId, "request_id")).digest("hex") : randomUUID();
	return withRunLock(join(deps.store.indexRoot, requestKey), async () => {
		const requestPath = join(deps.store.indexRoot, `request-${requestKey}.json`);
		if (existsSync(requestPath)) {
			const existing = readJson<{ fingerprint: string; task_id: string; learned_constraints_digest?: string; factory_managed?: unknown }>(requestPath);
			if (existing.factory_managed !== undefined || params.factoryManaged !== undefined || deps.isFactoryManagedRun(existing.task_id, cwd)) {
				throw new Error(`Refusing direct replay of factory-managed request_id (run ${existing.task_id})`);
			}
			if (!samePlan(existing)) throw replayPlanMismatchError(deps.store, existing, learnedSummary?.digest);
			// The original launcher may have died mid-launch: return a reconciled view, never a stale "launching".
			return withRunLock(join(deps.store.indexRoot, existing.task_id), async () => deps.reconcileRun(deps.store.load(existing.task_id), true), undefined, signal);
		}
		validateRequiredArtifactPaths(prepared.nodes, cwd, params.artifactValidation ?? "publication");
		assertManagedSessionParent(cwd);
		const selectedHost = params.host && params.preflight
			? { host: params.host, preflight: params.preflight }
			: await deps.selectAndPreflightHost(signal);
		const { host, preflight } = selectedHost;
		const workspaceId = params.workspaceId ?? preflight.workspace_id;
		checkAbort(signal);
		const taskId = params.taskId ?? generateTaskId(prepared.task);
		// Hold the run lock before the manifest exists, so nobody can mistake this launch for an interrupted one.
		return withRunLock(join(deps.store.indexRoot, taskId), async () => {
			const sessionDir = ensureSessionDir(cwd, taskId, durable);
			const dispatcher = deps.dispatcher();
			const hasJoin = inbound.some(edges => edges.length > 1);
			const hasCommandNode = mapped.some(({ node }) => node.kind === "command");
			const activeLanes = decisionPlan ? lanes : undefined;
			const manifestVersion = learnedConstraints
				? CONSTRAINTS_VERSION
				: activeLanes
				? LANE_VERSION
				: hasCommandNode
				? COMMAND_VERSION
				: reviewPlan
				? (prepared.topology === "graph" ? GRAPH_REVIEW_VERSION : REVIEW_VERSION)
				: prepared.topology === "graph" ? (hasJoin ? JOIN_GRAPH_VERSION : GRAPH_VERSION) : CURRENT_VERSION;
			const manifest: BootstrapManifest = {
				...(params.factoryManaged ? { factory_managed: params.factoryManaged } : {}),
				version: manifestVersion, ...(reviewPlan ? { review_plan: reviewPlan } : {}), ...(activeLanes ? { lanes: activeLanes } : {}), ...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}), request_form: form, collaboration_mode: collaborationMode, failure_policy: failurePolicy, workspace_strategy: WORKSPACE_STRATEGY, host_backend: host.backend,
				task_id: taskId, task: prepared.task, topology: prepared.topology,
				...(params.hasExplicitCleanupPolicy || params.factoryManaged || prepared.topology === "graph"
					? { cleanup_policy: { version: 1, mode: cleanup, settle_ms: cleanupSettleMs } } : {}),
				project_cwd: cwd, session_dir: sessionDir, workspace_id: workspaceId, coms_project: `boot-${taskId}`,
				dispatcher_coms_name: dispatcher?.name, dispatcher_session_id: dispatcher?.session_id,
				status: "launching", phase: "planned", token: randomUUID(), created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
				...(writeScope.mode !== DEFAULT_WRITE_SCOPE_MODE || writeScope.source !== "built-in" ? { write_scope_mode: writeScope.mode } : {}),
				...(taskTimeout !== undefined ? { task_timeout_ms: taskTimeout } : {}),
				...(dependencyWaitTimeout !== undefined ? { dependency_wait_timeout_ms: dependencyWaitTimeout } : {}),
				...(livenessTimeout !== undefined ? { liveness_timeout_ms: livenessTimeout } : {}),
				...(cancelGrace !== undefined ? { cancel_grace_ms: cancelGrace } : {}),
				pane_manifest: mapped.map(({ node, def, resolvedModel }, i) => {
					const waits = ownershipSchedule.waitsFor.get(instances[i]) ?? [];
					const effectiveTaskTimeout = node.task_timeout_ms ?? taskTimeout;
					const effectiveDepWait = node.inbound_edges.length > 0 ? (node.dependency_wait_timeout_ms ?? dependencyWaitTimeout) : undefined;
					return {
						...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
						node_id: node.node_id, persona_name: def.name, attempt_id: attempts[i], instance_id: instances[i], expected_coms_name: instances[i], expected_model: resolvedModel.model, label: `${taskId}:${instances[i]}`,
						step: node.step, predecessor: inbound[i][0],
						successor: outbound[i][0],
						...(prepared.topology === "graph" ? { inbound_edges: inbound[i] } : {}),
						status: "planned",
						...(node.dependency_policy ? { dependency_policy: node.dependency_policy } : {}),
						...(node.join_policy ? { join_policy: node.join_policy } : {}),
						...(requiredChecksOf(node).length ? { required_checks: requiredChecksOf(node) } : {}),
						...(node.read_paths !== undefined ? { read_paths: node.read_paths } : {}),
						...(node.write_paths !== undefined ? { write_paths: node.write_paths } : {}),
						...(node.write_scope_paths !== undefined ? { write_scope_paths: node.write_scope_paths } : {}),
						...(waits.length ? { ownership_wait_for: waits } : {}),
						...(effectiveTaskTimeout !== undefined ? { task_timeout_ms: effectiveTaskTimeout } : {}),
						...(effectiveDepWait !== undefined ? { dependency_wait_timeout_ms: effectiveDepWait } : {}),
					};
				}),
			};
			deps.store.assertDirectory(manifest);
			deps.store.save(manifest, durable);
			if (params.factoryManaged) {
				const runMarker = { ...params.factoryManaged, task_id: taskId };
				atomicJson(factoryRunPath(sessionDir), runMarker, true);
				const indexRunMarker = deps.store.factoryRunIndexPath(taskId);
				createDurableDirectoryPath(dirname(indexRunMarker));
				atomicJson(indexRunMarker, runMarker, true);
			}
			// Atomic, complete reservation: a concurrent process must not create a second fleet for the same key,
			// and a crash can never leave an empty or partial reservation behind.
			if (durable) createDurableDirectoryPath(deps.store.indexRoot);
			else mkdirSync(deps.store.indexRoot, { recursive: true, mode: 0o700 });
			const requestRecord = {
				fingerprint,
				task_id: taskId,
				project_cwd: cwd,
				...(params.planId ? { plan_id: params.planId } : {}),
				...(learnedSummary ? { learned_constraints_digest: learnedSummary.digest } : {}),
				...(params.factoryManaged ? { factory_managed: params.factoryManaged } : {}),
			};
			if (!publishExclusive(requestPath, JSON.stringify(requestRecord), durable)) {
				if (params.factoryManaged) {
					throw new Error(`Factory request reservation ${params.requestId} already exists`);
				}
				// Nothing was launched for this losing plan: remove its files instead of leaving an orphan run behind.
				try { deps.store.assertDirectory(manifest); rmSync(sessionDir, { recursive: true }); deps.store.removeUnlaunchedIndex(taskId); }
				catch { manifest.status = "error"; manifest.error = "Concurrent request reservation won by another invocation"; try { deps.store.save(manifest); } catch { /* best effort */ } }
				const existing = readJson<{ fingerprint: string; task_id: string; learned_constraints_digest?: string; factory_managed?: unknown }>(requestPath);
				if (existing.factory_managed !== undefined || deps.isFactoryManagedRun(existing.task_id, cwd)) {
					throw new Error(`Refusing direct replay of factory-managed request_id (run ${existing.task_id})`);
				}
				if (!samePlan(existing)) throw replayPlanMismatchError(deps.store, existing, learnedSummary?.digest);
				return deps.store.load(existing.task_id);
			}
			const fullRoster: RosterEntry[] = mapped.map(({ node, def }, i) => ({
				instance_id: instances[i],
				node_id: node.node_id,
				persona_name: def.name,
				...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
				...(node.step !== undefined ? { step: node.step } : {}),
				...(node.role !== undefined ? { role: node.role } : {}),
				...(node.ownership !== undefined ? { ownership: node.ownership } : {}),
				...(node.read_paths !== undefined ? { read_paths: node.read_paths } : {}),
				...(node.write_paths !== undefined ? { write_paths: node.write_paths } : {}),
				...(hasJoin ? { inbound_edges: inbound[i] } : {}),
				sub_task: node.sub_task,
			}));
			const roster = boundRosterEntries(fullRoster);
			const upstreamContracts: Record<string, { output_contract?: OutputContract; required_checks?: string[] }> = {};
			for (let i = 0; i < mapped.length; i++) {
				const { node } = mapped[i];
				if (node.output_contract || node.required_checks?.length) {
					upstreamContracts[instances[i]] = {
						...(node.output_contract ? { output_contract: node.output_contract } : {}),
						...(node.required_checks?.length ? { required_checks: node.required_checks } : {}),
					};
				}
			}
			atomicJson(upstreamIndexPath(sessionDir), { version: 2, run_id: taskId, updated_at: new Date().toISOString(), entries: [] }, durable);
			// Reserved seam for later memory work to persist launch-time evidence before Host startup (currently before the launch rollback try block).
			assertLaunchTimeEvidencePinned({ evidence: launchEvidence, manifest });
			const saveLaunchManifest = (): void => {
				if (params.factoryManaged) assertManagedLocalManifestIntact(manifest);
				deps.store.save(manifest, durable);
			};
			let releaseWritten = false;
			let releaseCommitted = false;
			let preserveManifests = false;
			let recoveryPersistError: unknown;
			const persistRecoveryHandles = (): void => {
				if (!preserveManifests) return;
				try {
					deps.store.saveLaunchHandlesRecovery(manifest, durable);
					recoveryPersistError = undefined;
				} catch (persistErr) {
					recoveryPersistError = persistErr;
				}
			};
			const recordRecoveryPersistFailure = (extraErrors: string[] = []): void => {
				const allErrors = [...extraErrors];
				if (recoveryPersistError !== undefined) {
					allErrors.unshift(`launch handle recovery persistence failed: ${errorMessage(recoveryPersistError)}`);
				}
				if (!allErrors.length) return;
				manifest.cleanup_errors = allErrors;
				manifest.error += `; ${allErrors.join("; ")}`;
				if (recoveryPersistError === undefined) return;
				try {
					deps.store.saveLaunchHandlesError(manifest, allErrors, durable);
				} catch {
					try {
						if (params.factoryManaged) {
							assertNoSymlinkPath(sessionDir);
							if (!lstatSync(sessionDir).isDirectory()) throw new Error("Session directory is not a directory");
						}
						atomicJson(join(sessionDir, "launch-recovery-error.json"), {
							version: 1,
							task_id: taskId,
							token: manifest.token,
							errors: allErrors,
						}, durable);
					} catch { /* best effort when both indexRoot and sessionDir are unwritable */ }
				}
			};
			try {
				const herdrExt = host.backend === "herdr"
					? herdrStateExtension(cwd, piAgentDir(deps.env, deps.home))
					: undefined;
				const prepareNodeLaunch = (i: number) => {
					const { node, def, extensions, resolvedModel, isolation } = mapped[i];
					const entry = manifest.pane_manifest[i];
					const waits = ownershipSchedule.waitsFor.get(entry.instance_id) ?? [];
					const config: WorkerConfig = {
						...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
						...(params.factoryManaged ? { factory_managed: params.factoryManaged } : {}),
						...(params.factoryManaged && node.intervention ? { intervention: node.intervention } : {}),
						...(params.submittedBrief !== undefined ? { submitted_brief: params.submittedBrief } : {}),
						version: manifestVersion, ...(reviewPlan ? { review_plan: reviewPlan } : {}), ...(activeLanes ? { lanes: activeLanes } : {}), ...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}), task_id: taskId, token: manifest.token, session_dir: sessionDir, project_cwd: cwd,
						coms_dir: deps.env.PI_COMS_DIR ?? join(deps.home, ".pi", "coms"), coms_project: manifest.coms_project,
						instance_id: entry.instance_id, node_id: node.node_id, persona_name: def.name, attempt_id: entry.attempt_id,
						persona: def.systemPrompt, expected_model: entry.expected_model,
						tools: parseToolList(def.tools), sub_task: node.sub_task,
						topology: prepared.topology, step: node.step, predecessor: entry.predecessor, successor: entry.successor,
						...(prepared.topology === "graph" ? { inbound_edges: inbound[i], outbound_edges: outbound[i] } : {}),
						dependency_policy: node.dependency_policy,
						...(node.join_policy !== undefined ? { join_policy: node.join_policy } : {}),
						collaboration_mode: collaborationMode,
						failure_policy: failurePolicy,
						...(writeScope.mode !== DEFAULT_WRITE_SCOPE_MODE || writeScope.source !== "built-in" ? { write_scope_mode: writeScope.mode } : {}),
						// Chains and graphs hand results over durably: the source records an offer, the destination claims it before model work (handoff.ts).
						...(prepared.topology === "chain" || prepared.topology === "graph" ? { handoff_protocol: HANDOFF_PROTOCOL } : {}),
						startup_message: `bootstrap-start:${manifest.token}:${entry.instance_id}`, ready_timeout_ms: readyTimeout + nodes.length * 30_000 + 15_000,
						...(entry.task_timeout_ms !== undefined ? { task_timeout_ms: entry.task_timeout_ms } : {}),
						...(entry.dependency_wait_timeout_ms !== undefined ? { dependency_wait_timeout_ms: entry.dependency_wait_timeout_ms } : {}),
						...(livenessTimeout !== undefined ? { liveness_timeout_ms: livenessTimeout } : {}),
						...(cancelGrace !== undefined ? { cancel_grace_ms: cancelGrace } : {}),
						task: prepared.task,
						...(goal !== undefined ? { goal } : {}),
						...(acceptance_criteria !== undefined ? { acceptance_criteria } : {}),
						...(effectiveConstraints !== undefined ? { constraints: effectiveConstraints } : {}),
						...(node.role !== undefined ? { role: node.role } : {}),
						...(node.ownership !== undefined ? { ownership: node.ownership } : {}),
						...(node.read_paths !== undefined ? { read_paths: node.read_paths } : {}),
						...(node.write_paths !== undefined ? { write_paths: node.write_paths } : {}),
						...(node.write_scope_paths !== undefined ? { write_scope_paths: node.write_scope_paths } : {}),
						...(waits.length ? { ownership_wait_for: waits } : {}),
						...(node.acceptance_criteria !== undefined ? { node_acceptance_criteria: node.acceptance_criteria } : {}),
						...(node.constraints !== undefined ? { node_constraints: node.constraints } : {}),
						...(node.output_contract !== undefined ? { output_contract: node.output_contract } : {}),
						...(node.required_checks !== undefined ? { required_checks: node.required_checks } : {}),
						...(Object.keys(upstreamContracts).length > 0 ? { upstream_contracts: upstreamContracts } : {}),
						roster,
					};
					const inputRecord = buildTaskInputRecord({
						identity: { run_id: taskId, node_id: node.node_id, persona_name: def.name, attempt_id: entry.attempt_id!, instance_id: entry.instance_id },
						brief: {
							task: prepared.task,
							goal: goal ?? prepared.task,
							...(acceptance_criteria !== undefined ? { acceptance_criteria } : {}),
							...(effectiveConstraints !== undefined ? { constraints: effectiveConstraints } : {}),
							...(learnedSummary !== undefined ? { learned_constraints: learnedSummary } : {}),
							...(params.submittedBrief !== undefined ? { submitted_brief: params.submittedBrief } : {}),
						},
						assignment: {
							...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
							sub_task: node.sub_task,
							...(node.role !== undefined ? { role: node.role } : {}),
							...(node.ownership !== undefined ? { ownership: node.ownership } : {}),
							...(node.read_paths !== undefined ? { read_paths: node.read_paths } : {}),
							...(node.write_paths !== undefined ? { write_paths: node.write_paths } : {}),
							...(waits.length ? { ownership_wait_for: waits } : {}),
							...(node.acceptance_criteria !== undefined ? { acceptance_criteria: node.acceptance_criteria } : {}),
							...(node.constraints !== undefined ? { constraints: node.constraints } : {}),
							...(node.output_contract !== undefined ? { output_contract: node.output_contract } : {}),
							...(node.required_checks !== undefined ? { required_checks: node.required_checks } : {}),
						},
						roster: fullRoster,
						...(Object.keys(upstreamContracts).length > 0 ? { upstream_contracts: upstreamContracts } : {}),
					});
					atomicJson(taskInputPath(sessionDir, attemptKey(reviewPlan, entry.instance_id)), inputRecord, durable);
					const configPath = join(sessionDir, `${entry.instance_id}.config.json`);
					atomicJson(configPath, config, durable);
					const nodeEnvironment = {
						PI_COMS_DIR: config.coms_dir,
						PI_COMS_TIMEOUT_MS: "300000",
					};
					const envExports = host.backend === "hc"
						? "unset HERDR_ENV HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HERDR_SOCKET_PATH\n"
							+ Object.entries(nodeEnvironment).map(([key, value]) => `export ${key}=${shellQuote(value)}\n`).join("")
						: "";
					// Only the short launcher path crosses the user's shell/PTY. All arbitrary task text and command args stay in files.
					const launcher = join(sessionDir, `${entry.instance_id}.sh`);
					if (node.kind === "command") {
						const commandRunner = realpathSync(join(deps.extensionDir, "bootstrap", "command-runner.ts"));
						accessSync(commandRunner, constants.R_OK);
						if (!commandNodeBinary) throw new Error(`Node ${node.node_id}: missing resolved Node binary for command-runner`);
						const runnerArgs = ["--experimental-strip-types", commandRunner, "--bootstrap-worker-config", configPath];
						atomicText(launcher, `#!/bin/sh\ncd ${shellQuote(cwd)} || exit 1\n${envExports}exec ${[commandNodeBinary, ...runnerArgs].map(shellQuote).join(" ")}\n`, durable);
					} else {
						const personaExtensions = [...new Set(extensions)].filter(ext => ext !== coms && ext !== worker);
						const args = buildAgentPiArgs({
							coms,
							personaExtensions,
							worker,
							instanceId: entry.instance_id,
							taskId,
							nodeLabelText: nodeLabel(entry),
							comsProject: manifest.coms_project,
							expectedModel: entry.expected_model,
							thinking: resolvedModel.thinking,
							declaredTools: config.tools,
							herdrStateExtension: herdrExt,
							configPath,
							allowedSkills: effectiveAllowedSkills(def.allowedSkills, isolation),
							startupMessage: config.startup_message,
							isolation,
						});
						atomicText(launcher, `#!/bin/sh\ncd ${shellQuote(cwd)} || exit 1\n${envExports}export PI_COMS_MAX_HOPS=${shellQuote(String(comsMaxHops))}\nexec ${[piBinary, ...args].map(shellQuote).join(" ")}\n`, durable);
					}
					return { entry, launcher, nodeEnvironment };
				};

				let nextIndex = 0;
				let firstError: unknown;
				const saveLaunchState = (updatePhase?: string): void => {
					if (preserveManifests) {
						persistRecoveryHandles();
						return;
					}
					if (updatePhase !== undefined) manifest.phase = updatePhase;
					try {
						saveLaunchManifest();
					} catch (saveError) {
						if (saveError instanceof ManagedManifestContradictionError) {
							preserveManifests = true;
							persistRecoveryHandles();
						}
						if (firstError === undefined) firstError = saveError;
						throw saveError;
					}
				};
				const launchWorker = async (): Promise<void> => {
					while (true) {
						if (firstError !== undefined || signal?.aborted) return;
						const i = nextIndex++;
						if (i >= mapped.length) return;
						const entry = manifest.pane_manifest[i];
						try {
							const { launcher, nodeEnvironment } = prepareNodeLaunch(i);
							entry.status = "creating";
							saveLaunchState(`creating:${entry.instance_id}`);
							update?.(manifest);
							const handle = await host.launchNode({
								name: entry.label,
								runId: taskId,
								instanceId: entry.instance_id,
								directory: cwd,
								launcher,
								environment: nodeEnvironment,
								preflight,
								onUpdate: partial => {
									if (partial.tab_id !== undefined) entry.tab_id = partial.tab_id;
									if (partial.pane_id !== undefined) entry.pane_id = partial.pane_id;
									if (partial.terminal_id !== undefined) entry.terminal_id = partial.terminal_id;
									if (partial.host_ref !== undefined) entry.host_ref = partial.host_ref;
									if (partial.phase === "created") {
										entry.status = "tab_created";
										saveLaunchState();
									}
								},
							}, signal);
							entry.host_ref = handle.host_ref;
							if (handle.tab_id !== undefined) entry.tab_id = handle.tab_id;
							if (handle.pane_id !== undefined) entry.pane_id = handle.pane_id;
							if (handle.terminal_id !== undefined) entry.terminal_id = handle.terminal_id;
							entry.status = "launch_submitted";
							saveLaunchState();
						} catch (error) {
							entry.error = errorMessage(error);
							if (error instanceof ManagedManifestContradictionError) {
								preserveManifests = true;
								persistRecoveryHandles();
							}
							if (firstError === undefined) firstError = error;
							return;
						}
					}
				};
				const workerCount = Math.min(HOST_LAUNCH_CONCURRENCY, mapped.length);
				const workerResults = await Promise.allSettled(Array.from({ length: workerCount }, () => launchWorker()));
				for (const workerResult of workerResults) {
					if (workerResult.status === "rejected" && firstError === undefined) {
						firstError = workerResult.reason;
					}
				}
				if (preserveManifests) {
					persistRecoveryHandles();
				}
				if (firstError !== undefined) {
					throw firstError;
				}
				checkAbort(signal);
				manifest.phase = "waiting-ready"; saveLaunchManifest(); update?.(manifest);
				const deadline = deps.now() + readyTimeout;
				while (manifest.pane_manifest.some(entry => entry.status !== "ready")) {
					checkAbort(signal);
					if (existsSync(runCancelPath(sessionDir))) throw new Error("Bootstrap run was cancelled before release");
					for (const entry of manifest.pane_manifest) {
						if (existsSync(cancelPath(sessionDir, entry.instance_id))) throw new Error("Bootstrap run was cancelled before release");
						const scopedFailure = join(sessionDir, `${attemptKey(reviewPlan, entry.instance_id)}.error.json`);
						const failure = existsSync(scopedFailure) ? scopedFailure : join(sessionDir, `${entry.instance_id}.error.json`);
						if (existsSync(failure)) {
							entry.error = String(readJson<{ error: string }>(failure).error);
							throw new Error(`${nodeLabel(entry)}: ${entry.error}`);
						}
						if (entry.status === "ready" || !existsSync(readyPath(sessionDir, entry.instance_id))) continue;
						const ready = parseWorkerReady(readJson<unknown>(readyPath(sessionDir, entry.instance_id)));
						const modelOk = entry.kind === "command"
							? (ready.model === "(none)" && !ready.kept_skills?.length && !ready.unmatched_skills?.length)
							: (typeof ready.model === "string" && modelMatches(entry.expected_model, ready.model));
						if (ready.task_id !== taskId || ready.token !== manifest.token || ready.instance_id !== entry.instance_id || ready.name !== entry.expected_coms_name || !modelOk || !ready.session_id || !ready.endpoint || !Number.isInteger(ready.pid)) throw new Error(`Invalid readiness acknowledgement for ${nodeLabel(entry)}`);
						if (entry.kind !== "command") checkAllowedSkills(entry, ready);
						if (!processAlive(ready)) throw new Error(`${nodeLabel(entry)} exited after acknowledging readiness`);
						entry.status = "ready"; saveLaunchManifest(); update?.(manifest);
					}
					if (manifest.pane_manifest.every(entry => entry.status === "ready")) break;
					if (deps.now() >= deadline) throw new Error(`Readiness timeout. Not ready: ${manifest.pane_manifest.filter(entry => entry.status !== "ready").map(entry => nodeLabel(entry)).join(", ")}`);
					await delay(deps.pollMs ?? 100, signal);
				}
				checkAbort(signal);
				if (existsSync(runCancelPath(sessionDir)) || manifest.pane_manifest.some(entry => existsSync(cancelPath(sessionDir, entry.instance_id)))) {
					throw new Error("Bootstrap run was cancelled before release");
				}
				// A worker may have exited after its first acknowledgement while another was starting.
				for (const entry of manifest.pane_manifest) {
					const ready = parseWorkerReady(readJson<unknown>(readyPath(sessionDir, entry.instance_id)));
					const modelOk = entry.kind === "command"
						? (ready.model === "(none)" && !ready.kept_skills?.length && !ready.unmatched_skills?.length)
						: modelMatches(entry.expected_model, ready.model);
					if (ready.task_id !== taskId || ready.token !== manifest.token || !modelOk || ready.instance_id !== entry.instance_id) throw new Error(`Readiness changed before release for ${nodeLabel(entry)}`);
					if (entry.kind !== "command") checkAllowedSkills(entry, ready);
					if (!processAlive(ready)) throw new Error(`${nodeLabel(entry)} exited before work was released`);
					const registry = readJson<RegistryEntry>(join(deps.env.PI_COMS_DIR ?? join(deps.home, ".pi", "coms"), "projects", manifest.coms_project, "agents", `${entry.instance_id}.json`));
					if (registry.pid !== ready.pid || registry.session_id !== ready.session_id || registry.name !== entry.instance_id) throw new Error(`Coms identity changed before release for ${nodeLabel(entry)}`);
				}
				// No async gap between final authority/trust fence + SQLite release authorization and release.json publication.
				const releaseFactoryMeta = params.beforeRelease
					? params.beforeRelease(manifest, () => { releaseCommitted = true; })
					: undefined;
				const releasePath = join(sessionDir, "release.json");
				const releasePayload = {
					task_id: taskId,
					token: manifest.token,
					...(releaseFactoryMeta ? { factory_managed: releaseFactoryMeta } : {}),
				};
				if (params.factoryManaged || params.beforeRelease) {
					releaseCommitted = true;
					if (!publishExclusive(releasePath, JSON.stringify(releasePayload, null, 2) + "\n", durable)) {
						throw new Error(`Contradictory release.json already exists after release authorization commit for run "${taskId}"`);
					}
				} else {
					atomicJson(releasePath, releasePayload, durable);
				}
				releaseWritten = true;
				for (const entry of manifest.pane_manifest) entry.status = "released";
				manifest.status = "applied"; manifest.phase = "released"; saveLaunchManifest(); update?.(manifest);
			} catch (error) {
				const preservePersistedManifests = preserveManifests || error instanceof ManagedManifestContradictionError;
				if (preservePersistedManifests) {
					preserveManifests = true;
					persistRecoveryHandles();
				}
				if (releaseWritten) {
					if (preservePersistedManifests) {
						manifest.status = "error";
						manifest.phase = "uncertain";
						manifest.error = errorMessage(error);
						recordRecoveryPersistFailure();
						return manifest;
					}
					// Children are already working; an abort marker now would be ignored and the run is not failed.
					for (const entry of manifest.pane_manifest) entry.status = "released";
					manifest.status = "applied"; manifest.phase = "released"; manifest.error = `Work was released, but recording that failed: ${errorMessage(error)}`;
					try { saveLaunchManifest(); } catch { /* the returned manifest is authoritative */ }
					return manifest;
				}
				if (releaseCommitted) {
					// SQLite release authorization committed or may have committed; a valid marker may already be linked.
					// Never write abort.json or falsely declare pre-release failure.
					manifest.status = "error";
					manifest.phase = "uncertain";
					manifest.error = errorMessage(error);
					if (!preservePersistedManifests) {
						try { saveLaunchManifest(); }
						catch (persistenceError) { manifest.error += `; recovery-state persistence failed: ${errorMessage(persistenceError)}`; }
					} else {
						recordRecoveryPersistFailure();
					}
					return manifest;
				}
				const preReleaseCancelled = !!(signal?.aborted || existsSync(runCancelPath(sessionDir)) || manifest.pane_manifest.some(entry => existsSync(cancelPath(sessionDir, entry.instance_id))));
				manifest.status = "error"; manifest.phase = preReleaseCancelled ? "cancelled" : "failed"; manifest.error = errorMessage(error);
				// Unreleased children see this marker and shut down, instead of waiting forever.
				try {
					if (params.factoryManaged) {
						assertNoSymlinkPath(sessionDir);
						if (!lstatSync(sessionDir).isDirectory()) throw new Error("Session directory is not a directory");
					}
					atomicJson(join(sessionDir, "abort.json"), { task_id: taskId, token: manifest.token, error: manifest.error }, durable);
				} catch { /* index remains recovery source */ }
				if (preReleaseCancelled && existsSync(sessionDir)) {
					const nowIso = new Date(deps.now()).toISOString();
					const graceMs = manifest.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS;
					try {
						deps.persistPreReleaseCancel(manifest, manifest.error, "run", manifest.pane_manifest, nowIso, graceMs, true, new Map());
					} catch { /* best effort */ }
				}
				if (!preservePersistedManifests) {
					try { saveLaunchManifest(); }
					catch (persistenceError) { manifest.error += `; recovery-state persistence failed: ${errorMessage(persistenceError)}`; }
				} else {
					try {
						await deps.closeOwnedEntries(manifest, manifest.pane_manifest, false, undefined, false);
					} catch (closeErr) {
						manifest.cleanup_errors = [...(manifest.cleanup_errors ?? []), `emergency handle close failed: ${errorMessage(closeErr)}`];
					}
					recordRecoveryPersistFailure(manifest.cleanup_errors ?? []);
				}
			}
			return manifest;
		}, undefined, signal);
	}, undefined, signal);
}

/** Launch a factory-managed run from already-prepared retained definition data. */
export async function launchFromPreparedDefinition(
	deps: LaunchDeps,
	options: {
		prepared: PreparedPlan;
		definition: RetainedFactoryDefinition;
		submittedBrief: string;
		signal?: AbortSignal;
		update?: (manifest: BootstrapManifest) => void;
		reserveAttempt: (workspaceId: string, candidateTaskId: string) => {
			request_id: string;
			task_id: string;
			factory_managed: FactoryManagedInfo;
		};
		beforeRelease: (manifest: BootstrapManifest, markReleaseCommitted?: () => void) => Record<string, unknown>;
		onBeforeReleaseError?: (taskId: string, error: string) => void;
	},
): Promise<BootstrapManifest> {
	const { prepared } = options;
	const { host, preflight } = await deps.selectAndPreflightHost(options.signal);
	const workspaceId = preflight.workspace_id;
	checkAbort(options.signal);
	const candidateTaskId = generateFactoryTaskId(prepared.task);
	const reserved = options.reserveAttempt(workspaceId, candidateTaskId);
	const fingerprint = createHash("sha256").update(canonicalJson({
		v: "factory-v1",
		factory_managed: reserved.factory_managed,
		submitted_brief: options.submittedBrief,
		definition: options.definition,
		...launchTimeEvidenceFingerprintFields(prepared.launchEvidence),
	})).digest("hex");
	try {
		const manifest = await executePreparedLaunch(deps, {
			prepared,
			fingerprint,
			samePlan: existing => existing.fingerprint === fingerprint,
			requestId: reserved.request_id,
			taskId: reserved.task_id,
			workspaceId,
			host,
			preflight,
			factoryManaged: reserved.factory_managed,
			submittedBrief: options.submittedBrief,
			durableWrites: true,
			artifactValidation: "publication",
			hasExplicitCleanupPolicy: true,
			beforeRelease: options.beforeRelease,
			signal: options.signal,
			update: options.update,
		});
		if (manifest.status === "error") {
			options.onBeforeReleaseError?.(reserved.task_id, manifest.error ?? "Factory launch failed before release");
		}
		return manifest;
	} catch (error) {
		options.onBeforeReleaseError?.(reserved.task_id, errorMessage(error));
		throw error;
	}
}
