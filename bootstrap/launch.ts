/**
 * Run launch: request-key-then-run lock order, evidence preparation before Host start,
 * bounded parallel Host startup with partial-handle draining, readiness verification,
 * synchronous release handoff, and exclusive `release.json` publication.
 *
 * Consumes prepared launch data (`PreparedPlan` / `PreparedLaunchData`), never `PlanPreview`.
 */
import { spawn } from "node:child_process";
import { assertDelegateCredentialPolicy } from "./delegate-config.ts";
import { DELEGATE_VERSION, DELEGATE_EXTENSIONS } from "./delegate-evidence.ts";
import { resolveRunnerCapabilities } from "./node-runner-capabilities.ts";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureSessionDir, generateTaskId, parseToolList, piAgentDir } from "./bootstrap-utils.ts";
import { cancelPath, DEFAULT_CANCEL_GRACE_MS, runCancelPath } from "./cancellation.ts";
import { mergeBriefConstraints } from "./constraints.ts";
import { boundRosterEntries, buildTaskInputRecord, canonicalJson, parseTaskInput, taskInputPath, upstreamIndexPath, type OutputContract, type RosterEntry } from "./contracts.ts";
import { requiredChecksOf } from "./evidence.ts";
import { generateFactoryTaskId, ManagedManifestContradictionError, readAndValidateManagedManifest } from "./factory-evidence.ts";
import { HANDOFF_PROTOCOL } from "./handoff.ts";
import { executableOnPath, type Host, type HostPreflightResult } from "./host.ts";
import type { HostBackendName } from "./host-backend.ts";
import { assertLaunchTimeEvidencePinned, launchTimeEvidenceFingerprintFields, summarizeLaunchTimeEvidence } from "./launch-evidence.ts";
import { pinFactoryKnowledgeToSession } from "./knowledge.ts";
import type { PreviousRunReport } from "./restart-report.ts";
import { effectiveAllowedSkills, isProjectTrustedInStore, modelMatches, type ResolvedModelRung } from "./model-utils.ts";
import { WORKSPACE_STRATEGY } from "./ownership.ts";
import { DEFAULT_WRITE_SCOPE_MODE } from "./write-scope.ts";
import {
	assertManagedSessionParent, replayPlanMismatchError, requiredString, validateRequiredArtifactPaths,
	type PreparedLaunchData, type PreparedPlan, type ResolvedNodeIsolation, type RetainedFactoryDefinition,
} from "./planning.ts";
import { attemptKey, attemptNumber, fallbackAttemptNumber, fallbackInstanceForTarget, readEscalation, type ReviewLoop, type ReviewPlan } from "./review-loop.ts";
import { readBoundSuccessionSpec, successionRecordPath, type BoundSuccessionSpec, type SuccessionRecord } from "./succession-store.ts";
import { ladderSpecsPath, type BoundLadderSpecs } from "./ladder-state.ts";
import { personaContentSha256 } from "./planning.ts";
import { sha256Text } from "./contracts.ts";
import {
	assertNoSymlinkPath, atomicJson, atomicText, checkAbort, COMMAND_VERSION, CONSTRAINTS_VERSION,
	createDurableDirectoryPath, CURRENT_VERSION, delay, errorMessage,
	factoryRunPath, GRAPH_REVIEW_VERSION, GRAPH_VERSION, isRecord, JOIN_GRAPH_VERSION, KNOWLEDGE_VERSION, LANE_VERSION,
	nodeLabel, parseWorkerConfig, parseWorkerReady, processAlive, publishExclusive, readJson, readRegularJsonNoSymlink, readyPath,
	resolveRecordVersion, REVIEW_VERSION, SessionStore, unknownAllowedSkills, withRunLock, workerStartupMessages,
	type AgentLaunch, type BootstrapManifest, type FactoryManagedInfo, type WorkerConfig, type WorkerReady,
} from "./session-store.ts";

export const BOUND_FALLBACK_VERSION = 1;

export interface BoundFallbackSpec {
	version: typeof BOUND_FALLBACK_VERSION;
	run_id: string;
	token: string;
	reviewer_node_id: string;
	reviewer_instance_id: string;
	target_node_id: string;
	target_instance_id: string;
	fallback_instance_id: string;
	persona_name: string;
	persona_file: string;
	persona_source?: string;
	persona_content_sha256: string;
	system_prompt: string;
	system_prompt_sha256: string;
	model: string;
	thinking?: string;
	model_ladder?: ResolvedModelRung[];
	tools: string[];
	extensions: string[];
	allowed_skills?: string[];
	inherit_extensions: boolean;
	inherit_mcp: boolean;
	inherit_skills: boolean;
	context_files: boolean;
	coms_extension: string;
}

export const fallbackSpecPath = (sessionDir: string, targetInstanceId: string) =>
	join(sessionDir, `${targetInstanceId}.fallback.json`);

/** Read and verify the bound fallback spec captured at launch against the bound review loop. */
export function readBoundFallbackSpec(
	sessionDir: string,
	loop: ReviewLoop,
	runId: string,
	token: string,
): BoundFallbackSpec {
	if (!loop.fallback?.instance_id) {
		throw new Error(`Loop ${loop.reviewer} has no bound fallback policy`);
	}
	const file = fallbackSpecPath(sessionDir, loop.target);
	assertNoSymlinkPath(file);
	const raw = readRegularJsonNoSymlink<unknown>(file, "bound fallback specification");
	if (!isRecord(raw) || raw.version !== BOUND_FALLBACK_VERSION ||
		raw.run_id !== runId || raw.token !== token ||
		raw.reviewer_instance_id !== loop.reviewer ||
		raw.target_instance_id !== loop.target ||
		raw.fallback_instance_id !== loop.fallback.instance_id ||
		raw.persona_name !== loop.fallback.persona ||
		(loop.fallback.persona_file !== undefined && raw.persona_file !== loop.fallback.persona_file) ||
		(loop.fallback.persona_content_sha256 !== undefined && raw.persona_content_sha256 !== loop.fallback.persona_content_sha256) ||
		(loop.fallback.model !== undefined && raw.model !== loop.fallback.model) ||
		(loop.fallback.thinking !== undefined && raw.thinking !== loop.fallback.thinking) ||
		typeof raw.system_prompt !== "string" ||
		typeof raw.system_prompt_sha256 !== "string" ||
		typeof raw.coms_extension !== "string" || !raw.coms_extension ||
		!Array.isArray(raw.tools) || !Array.isArray(raw.extensions) ||
		typeof raw.inherit_extensions !== "boolean" || typeof raw.inherit_mcp !== "boolean" ||
		typeof raw.inherit_skills !== "boolean" || typeof raw.context_files !== "boolean") {
		throw new Error(`Bound fallback specification for ${loop.target} is invalid or conflicts with the bound review plan`);
	}
	const actualPromptSha = createHash("sha256").update(raw.system_prompt).digest("hex");
	if (actualPromptSha !== raw.system_prompt_sha256 ||
		(loop.fallback.system_prompt_sha256 !== undefined && raw.system_prompt_sha256 !== loop.fallback.system_prompt_sha256)) {
		throw new Error(`Bound fallback specification system prompt digest mismatch for ${loop.target}`);
	}
	if (loop.fallback.tools !== undefined && JSON.stringify(raw.tools) !== JSON.stringify(loop.fallback.tools)) {
		throw new Error(`Bound fallback specification tools mismatch for ${loop.target}`);
	}
	if (loop.fallback.extensions !== undefined && JSON.stringify(raw.extensions) !== JSON.stringify(loop.fallback.extensions)) {
		throw new Error(`Bound fallback specification extensions mismatch for ${loop.target}`);
	}
	if (loop.fallback.allowed_skills !== undefined && JSON.stringify(raw.allowed_skills ?? null) !== JSON.stringify(loop.fallback.allowed_skills)) {
		throw new Error(`Bound fallback specification allowed_skills mismatch for ${loop.target}`);
	}
	if (loop.fallback.model_ladder !== undefined && JSON.stringify(raw.model_ladder ?? null) !== JSON.stringify(loop.fallback.model_ladder)) {
		throw new Error(`Bound fallback specification model_ladder mismatch for ${loop.target}`);
	}
	return raw as unknown as BoundFallbackSpec;
}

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
	previousRunReport?: PreviousRunReport;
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

function writeAgentWorkerLaunchFiles(params: {
	cwd: string;
	sessionDir: string;
	taskId: string;
	comsProject: string;
	entry: AgentLaunch;
	config: WorkerConfig;
	inputRecord: ReturnType<typeof buildTaskInputRecord>;
	inputKey: string;
	piBinary: string;
	coms: string;
	worker: string;
	extensions: string[];
	thinking?: string;
	allowedSkills?: string[];
	isolation: ResolvedNodeIsolation;
	herdrExt?: string;
	hostBackend: HostBackendName;
	comsMaxHops: number;
	durable: boolean;
}): { launcher: string; nodeEnvironment: Record<string, string> } {
	const configPath = join(params.sessionDir, `${params.entry.instance_id}.config.json`);
	atomicJson(taskInputPath(params.sessionDir, params.inputKey), params.inputRecord, params.durable);
	atomicJson(configPath, params.config, params.durable);
	const nodeEnvironment = {
		PI_COMS_DIR: params.config.coms_dir,
		PI_COMS_TIMEOUT_MS: "300000",
		PI_BOOTSTRAP_WORKER: "1",
	};
	const envExports = params.hostBackend === "hc"
		? "unset HERDR_ENV HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HERDR_SOCKET_PATH\n"
			+ "unset PI_FACTORY_DAEMON PI_FACTORY_DAEMON_SOCKET PI_FACTORY_DAEMON_PID PI_FACTORY_DAEMON_SUPERVISOR_PID\n"
			+ Object.entries(nodeEnvironment).map(([key, value]) => `export ${key}=${shellQuote(value)}\n`).join("")
		: "";
	const launcher = join(params.sessionDir, `${params.entry.instance_id}.sh`);
	const personaExtensions = [...new Set(params.extensions)].filter(ext => ext !== params.coms && ext !== params.worker);
	const args = buildAgentPiArgs({
		coms: params.coms,
		personaExtensions,
		worker: params.worker,
		instanceId: params.entry.instance_id,
		taskId: params.taskId,
		nodeLabelText: nodeLabel(params.entry),
		comsProject: params.comsProject,
		expectedModel: params.entry.expected_model,
		thinking: params.thinking,
		declaredTools: params.config.tools,
		herdrStateExtension: params.herdrExt,
		configPath,
		allowedSkills: params.allowedSkills,
		startupMessage: params.config.startup_message,
		isolation: params.isolation,
	});
	atomicText(launcher, `#!/bin/sh\ncd ${shellQuote(params.cwd)} || exit 1\n${envExports}export PI_COMS_MAX_HOPS=${shellQuote(String(params.comsMaxHops))}\nexec ${[params.piBinary, ...args].map(shellQuote).join(" ")}\n`, params.durable);
	return { launcher, nodeEnvironment };
}

/** Shared launch-file materialization for any bound successor agent (review fallback or node failure). */
function prepareBoundAgentWorkerLaunch<TSpec extends {
	coms_extension: string;
	extensions: string[];
	persona_name: string;
	system_prompt: string;
	model: string;
	thinking?: string;
	model_ladder?: ResolvedModelRung[];
	tools: string[];
	allowed_skills?: string[];
	inherit_extensions: boolean;
	inherit_mcp: boolean;
	inherit_skills: boolean;
	context_files: boolean;
}>(params: {
	manifest: BootstrapManifest;
	rootInstanceId: string;
	successorInstanceId: string;
	attemptId: string;
	spec: TSpec;
	extensionDir: string;
	env: NodeJS.ProcessEnv;
	home: string;
	hostBackend: HostBackendName;
	predecessor?: string;
	predecessorAttempt?: number;
	successor?: string;
	handoffProtocol?: 1;
	successionBinding?: WorkerConfig["succession"];
	/** Override inherited model ladder (`null` = force no ladder; array = use this ladder). */
	modelLadderOverride?: ResolvedModelRung[] | null;
	escalationTrigger?: "rejection" | "failure" | "unreachable";
	inputAttemptId?: string;
	durable?: boolean;
}): { entry: AgentLaunch; launcher: string; nodeEnvironment: Record<string, string>; spec: TSpec; config: WorkerConfig } {
	const {
		manifest, rootInstanceId, successorInstanceId, attemptId, spec,
		extensionDir, env, home, hostBackend, durable = false,
	} = params;
	accessSync(spec.coms_extension, constants.R_OK);
	const worker = realpathSync(join(extensionDir, "bootstrap", "worker.ts"));
	accessSync(worker, constants.R_OK);
	const piBinary = executableOnPath("pi", env);
	for (const ext of spec.extensions) {
		accessSync(ext, constants.R_OK);
	}
	const targetConfigFile = join(manifest.session_dir, `${rootInstanceId}.config.json`);
	assertNoSymlinkPath(targetConfigFile);
	const targetConfig = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(targetConfigFile, "target worker config"));
	if (targetConfig.task_id !== manifest.task_id || targetConfig.token !== manifest.token || targetConfig.instance_id !== rootInstanceId) {
		throw new Error(`Target worker config for ${rootInstanceId} conflicts with run manifest`);
	}
	const targetInputKey = attemptKey(manifest.review_plan, rootInstanceId);
	const targetInputFile = taskInputPath(manifest.session_dir, targetInputKey);
	assertNoSymlinkPath(targetInputFile);
	const targetInput = parseTaskInput(readRegularJsonNoSymlink<unknown>(targetInputFile, "immutable target task input"), {
		run_id: manifest.task_id,
		instance_id: rootInstanceId,
		node_id: targetConfig.node_id,
		persona_name: targetConfig.persona_name,
		attempt_id: manifest.review_plan ? targetInputKey : (targetConfig.attempt_id ?? targetInputKey),
	});
	const fbLoop = manifest.review_plan?.loops.find(l => l.fallback?.instance_id === rootInstanceId);
	const targetEntry = manifest.pane_manifest.find(item => item.instance_id === rootInstanceId)
		?? (fbLoop ? manifest.pane_manifest.find(item => item.instance_id === fbLoop.target) : undefined);
	if (!targetEntry) throw new Error(`Missing manifest entry for target ${rootInstanceId}`);
	const entry: AgentLaunch = {
		...targetEntry,
		instance_id: successorInstanceId,
		attempt_id: attemptId,
		persona_name: spec.persona_name,
		label: `${manifest.task_id}:${successorInstanceId}`,
		expected_coms_name: successorInstanceId,
		expected_model: spec.model,
		predecessor: params.predecessor,
		successor: params.successor,
		status: "planned",
		tab_id: undefined,
		pane_id: undefined,
		terminal_id: undefined,
		host_ref: undefined,
		error: undefined,
	};
	const upstreamContracts = targetConfig.upstream_contracts ? { ...targetConfig.upstream_contracts } : {};
	if (upstreamContracts[rootInstanceId] && !upstreamContracts[successorInstanceId]) {
		upstreamContracts[successorInstanceId] = upstreamContracts[rootInstanceId];
	}
	const effectiveLadder = params.modelLadderOverride === null
		? undefined
		: params.modelLadderOverride ?? targetConfig.model_ladder;
	const successorConfig: WorkerConfig = {
		...targetConfig,
		instance_id: successorInstanceId,
		attempt_id: attemptId,
		persona_name: spec.persona_name,
		persona: spec.system_prompt,
		expected_model: spec.model,
		tools: [...spec.tools],
		predecessor: params.predecessor,
		predecessor_attempt: params.predecessorAttempt,
		successor: params.successor ?? targetConfig.successor,
		...(params.handoffProtocol !== undefined ? { handoff_protocol: params.handoffProtocol } : {}),
		...(params.successionBinding !== undefined ? { succession: params.successionBinding } : {}),
		...(params.escalationTrigger !== undefined ? { escalation_trigger: params.escalationTrigger } : {}),
		...(effectiveLadder ? { model_ladder: effectiveLadder, retain_hold_on_failure: true } : {}),
		...(targetConfig.ladder_budget ? { ladder_budget: targetConfig.ladder_budget } : {}),
		startup_message: `bootstrap-start:${manifest.token}:${successorInstanceId}`,
		...(Object.keys(upstreamContracts).length > 0 ? { upstream_contracts: upstreamContracts } : {}),
	};
	if (params.modelLadderOverride === null) {
		delete successorConfig.model_ladder;
		delete successorConfig.retain_hold_on_failure;
	}
	if (params.successionBinding) {
		delete successorConfig.predecessor;
		delete successorConfig.predecessor_attempt;
		delete successorConfig.inbound_edges;
	}
	const inputKey = attemptKey(manifest.review_plan, successorInstanceId);
	const successorInput = buildTaskInputRecord({
		identity: {
			run_id: manifest.task_id,
			node_id: targetConfig.node_id,
			persona_name: spec.persona_name,
			attempt_id: params.inputAttemptId ?? inputKey,
			instance_id: successorInstanceId,
		},
		brief: targetInput.brief,
		assignment: targetInput.assignment,
		roster: targetInput.roster,
		...(Object.keys(upstreamContracts).length > 0 ? { upstream_contracts: upstreamContracts } : {}),
	});
	const comsMaxHops = Math.max(5, (manifest.review_plan?.max_total_attempts ?? manifest.ladder_budget?.max_total_attempts ?? manifest.pane_manifest.length) + 2);
	const herdrExt = hostBackend === "herdr"
		? herdrStateExtension(manifest.project_cwd, piAgentDir(env, home))
		: undefined;
	const { launcher, nodeEnvironment } = writeAgentWorkerLaunchFiles({
		cwd: manifest.project_cwd,
		sessionDir: manifest.session_dir,
		taskId: manifest.task_id,
		comsProject: manifest.coms_project,
		entry,
		config: successorConfig,
		inputRecord: successorInput,
		inputKey,
		piBinary,
		coms: spec.coms_extension,
		worker,
		extensions: spec.extensions,
		thinking: spec.thinking,
		allowedSkills: spec.allowed_skills,
		isolation: {
			inheritExtensions: spec.inherit_extensions,
			inheritMcp: spec.inherit_mcp,
			inheritSkills: spec.inherit_skills,
			contextFiles: spec.context_files,
		},
		herdrExt,
		hostBackend,
		comsMaxHops,
		durable,
	});
	return { entry, launcher, nodeEnvironment, spec, config: successorConfig };
}

/** Validate bound fallback prerequisites without substitution and materialize worker config, input, and launcher script. */
export function prepareFallbackWorkerLaunch(params: {
	manifest: BootstrapManifest;
	loop: ReviewLoop;
	extensionDir: string;
	env: NodeJS.ProcessEnv;
	home: string;
	hostBackend: HostBackendName;
	durable?: boolean;
}): { entry: AgentLaunch; launcher: string; nodeEnvironment: Record<string, string>; spec: BoundFallbackSpec; config: WorkerConfig } {
	const { manifest, loop, extensionDir, env, home, hostBackend, durable = false } = params;
	const spec = readBoundFallbackSpec(manifest.session_dir, loop, manifest.task_id, manifest.token);
	const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
	const fallbackAttempt = esc?.fallback_attempt ?? fallbackAttemptNumber(loop);
	const isFailureTrigger = esc?.trigger_kind === "failure" || esc?.trigger_kind === "unreachable";
	const predecessor = isFailureTrigger
		? (esc!.trigger_instance_id ?? loop.target)
		: loop.reviewer;
	const predecessorAttempt = isFailureTrigger
		? attemptNumber(esc!.trigger_builder_attempt_id)
		: (esc?.trigger_attempt ?? (loop.max_revisions + 1));
	if (spec.model_ladder?.length) {
		const boundLadder: BoundLadderSpecs = {
			version: 1,
			run_id: manifest.task_id,
			token: manifest.token,
			node_id: spec.target_node_id,
			root_instance_id: spec.fallback_instance_id,
			persona_name: spec.persona_name,
			persona_file: spec.persona_file,
			...(spec.persona_source !== undefined ? { persona_source: spec.persona_source } : {}),
			persona_content_sha256: spec.persona_content_sha256,
			system_prompt: spec.system_prompt,
			system_prompt_sha256: spec.system_prompt_sha256,
			rungs: spec.model_ladder.map(rung => ({ ...rung })),
			tools: [...spec.tools],
			extensions: [...spec.extensions],
			...(spec.allowed_skills !== undefined ? { allowed_skills: [...spec.allowed_skills] } : {}),
			inherit_extensions: spec.inherit_extensions,
			inherit_mcp: spec.inherit_mcp,
			inherit_skills: spec.inherit_skills,
			context_files: spec.context_files,
			coms_extension: spec.coms_extension,
		};
		atomicJson(ladderSpecsPath(manifest.session_dir, spec.fallback_instance_id), boundLadder, durable);
	}
	return prepareBoundAgentWorkerLaunch({
		manifest,
		rootInstanceId: loop.target,
		successorInstanceId: spec.fallback_instance_id,
		attemptId: `${spec.fallback_instance_id}.${fallbackAttempt}`,
		spec,
		extensionDir,
		env,
		home,
		hostBackend,
		predecessor,
		predecessorAttempt,
		successor: loop.reviewer,
		modelLadderOverride: spec.model_ladder?.length ? spec.model_ladder : null,
		...(esc?.trigger_kind !== undefined ? { escalationTrigger: esc.trigger_kind } : {}),
		durable,
	});
}

/** Validate bound node-failure succession prerequisites without substitution and materialize successor worker launch files. */
export function prepareNodeSuccessionWorkerLaunch(params: {
	manifest: BootstrapManifest;
	record: SuccessionRecord;
	extensionDir: string;
	env: NodeJS.ProcessEnv;
	home: string;
	hostBackend: HostBackendName;
	durable?: boolean;
}): { entry: AgentLaunch; launcher: string; nodeEnvironment: Record<string, string>; spec: BoundSuccessionSpec; config: WorkerConfig } {
	const { manifest, record, extensionDir, env, home, hostBackend, durable = false } = params;
	const spec = readBoundSuccessionSpec(manifest.session_dir, record, manifest.token);
	const inputKey = attemptKey(manifest.review_plan, spec.successor_instance_id);
	return prepareBoundAgentWorkerLaunch({
		manifest,
		rootInstanceId: record.root_instance_id,
		successorInstanceId: spec.successor_instance_id,
		attemptId: record.successor_attempt_id,
		spec,
		extensionDir,
		env,
		home,
		hostBackend,
		handoffProtocol: HANDOFF_PROTOCOL,
		successionBinding: {
			version: 1,
			kind: "node_failure",
			root_instance_id: record.root_instance_id,
			sequence: record.sequence,
			predecessor_instance_id: record.predecessor_instance_id,
			predecessor_attempt_id: record.predecessor_attempt_id,
			handoff_id: record.handoff_id,
			input_digest: record.input_digest,
			record_path: successionRecordPath(manifest.session_dir, record.root_instance_id, record.sequence),
		},
		inputAttemptId: manifest.review_plan ? inputKey : record.successor_attempt_id,
		durable,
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
	const factoryKnowledge = launchEvidence.factory_knowledge;
	const knowledgeSummary = evidenceSummary.factory_knowledge;
	const instanceFor = (id: string) => instances[nodes.findIndex(node => node.node_id === id)];
	const reviewPlan: ReviewPlan | undefined = decisionPlan && {
		max_total_attempts: decisionPlan.max_total_attempts,
		max_total_attempts_source: decisionPlan.max_total_attempts_source,
		node_count: nodes.length,
		loops: [...decisionPlan.decisions].map(([id, decision]) => {
			const reviewer = instanceFor(id);
			const target = instanceFor(decision.on_reject);
			const memberLadders = decision.loop_body.filter(member => member !== decision.on_reject &&
				mapped.find(entry => entry.node.node_id === member)?.modelLadder).map(instanceFor);
			return {
				...(memberLadders.length ? { member_ladders: memberLadders } : {}),
				...decision,
				...(decision.fallback ? { fallback: { ...decision.fallback, instance_id: fallbackInstanceForTarget(target) } } : {}),
				reviewer,
				target,
				members: decision.loop_body.map(instanceFor),
			};
		}),
	};
	const comsMaxHops = Math.max(5, (decisionPlan?.max_total_attempts ?? prepared.ladderBudget?.max_total_attempts ?? nodes.length) + 2);
	const requestKey = params.requestId ? createHash("sha256").update(requiredString(params.requestId, "request_id")).digest("hex") : randomUUID();
	return withRunLock(join(deps.store.indexRoot, requestKey), async () => {
		const requestPath = join(deps.store.indexRoot, `request-${requestKey}.json`);
		if (existsSync(requestPath)) {
			const existing = readJson<{ fingerprint: string; task_id: string; learned_constraints_digest?: string; factory_knowledge_digest?: string; factory_managed?: unknown }>(requestPath);
			if (existing.factory_managed !== undefined || params.factoryManaged !== undefined || deps.isFactoryManagedRun(existing.task_id, cwd)) {
				throw new Error(`Refusing direct replay of factory-managed request_id (run ${existing.task_id})`);
			}
			if (!samePlan(existing)) throw replayPlanMismatchError(deps.store, existing, learnedSummary?.digest, knowledgeSummary?.digest);
			// The original launcher may have died mid-launch: return a reconciled view, never a stale "launching".
			return withRunLock(join(deps.store.indexRoot, existing.task_id), async () => deps.reconcileRun(deps.store.load(existing.task_id), true), undefined, signal);
		}
		validateRequiredArtifactPaths(prepared.nodes, cwd, params.artifactValidation ?? "publication");
		assertManagedSessionParent(cwd);
		for (const { node } of mapped) {
			if (node.kind === "delegate" && node.delegate) {
				assertDelegateCredentialPolicy(node.delegate, node.node_id);
			}
		}
		const modes = mapped.map(({ node }) => resolveRunnerCapabilities(node)?.launch_mode ?? "host_terminal");
		const selectedHost = modes.includes("host_terminal")
			? params.host && params.preflight ? { host: params.host, preflight: params.preflight } : await deps.selectAndPreflightHost(signal)
			: undefined;
		const { host, preflight } = selectedHost ?? {};
		const workspaceId = params.workspaceId ?? preflight?.workspace_id ?? "headless";
		checkAbort(signal);
		const taskId = params.taskId ?? generateTaskId(prepared.task);
		// Hold the run lock before the manifest exists, so nobody can mistake this launch for an interrupted one.
		return withRunLock(join(deps.store.indexRoot, taskId), async () => {
			const sessionDir = ensureSessionDir(cwd, taskId, durable);
			const dispatcher = deps.dispatcher();
			const hasJoin = inbound.some(edges => edges.length > 1);
			const hasCommandNode = mapped.some(({ node }) => node.kind === "command");
			const runner_kinds = [...new Set(mapped.map(({ node }) => node.kind ?? "agent"))];
			const activeLanes = decisionPlan || runner_kinds.includes("delegate") ? lanes : undefined;
			const delegateEnvelope = runner_kinds.includes("delegate") ? { runner_kinds, runner_extensions: DELEGATE_EXTENSIONS } : {};
			const hasModelLadder = mapped.some(entry => entry.modelLadder !== undefined)
				|| [...(prepared.fallbackSpecs?.values() ?? [])].some(spec => spec.modelLadder !== undefined);
			const manifestVersion = resolveRecordVersion({
				hasModelLadder,
				hasDelegate: runner_kinds.includes("delegate"),
				hasKnowledge: Boolean(factoryKnowledge),
				hasConstraints: Boolean(learnedConstraints),
				hasLanes: Boolean(activeLanes),
				hasCommand: hasCommandNode,
			}) ?? (reviewPlan
				? (prepared.topology === "graph" ? GRAPH_REVIEW_VERSION : REVIEW_VERSION)
				: prepared.topology === "graph" ? (hasJoin ? JOIN_GRAPH_VERSION : GRAPH_VERSION) : CURRENT_VERSION);
			const manifest: BootstrapManifest = {
				...(params.factoryManaged ? { factory_managed: params.factoryManaged } : {}),
				version: manifestVersion, ...(reviewPlan ? { review_plan: reviewPlan } : {}), ...(hasModelLadder && prepared.ladderBudget ? { ladder_budget: prepared.ladderBudget } : {}), ...(activeLanes ? { lanes: activeLanes } : {}), ...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}), ...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}), request_form: form, collaboration_mode: collaborationMode, failure_policy: failurePolicy, workspace_strategy: WORKSPACE_STRATEGY, host_backend: host?.backend, ...delegateEnvelope,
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
				pane_manifest: mapped.map(({ node, def, resolvedModel, modelLadder }, i) => {
					const waits = ownershipSchedule.waitsFor.get(instances[i]) ?? [];
					const effectiveTaskTimeout = node.task_timeout_ms ?? taskTimeout;
					const effectiveDepWait = node.inbound_edges.length > 0 ? (node.dependency_wait_timeout_ms ?? dependencyWaitTimeout) : undefined;
					return {
						...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
						...(node.kind === "delegate" ? { kind: "delegate" as const, delegate: node.delegate } : {}),
						...(modelLadder ? { model_ladder: modelLadder } : {}),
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
				...(knowledgeSummary ? { factory_knowledge_digest: knowledgeSummary.digest } : {}),
				...(params.factoryManaged ? { factory_managed: params.factoryManaged } : {}),
			};
			if (!publishExclusive(requestPath, JSON.stringify(requestRecord), durable)) {
				if (params.factoryManaged) {
					throw new Error(`Factory request reservation ${params.requestId} already exists`);
				}
				// Nothing was launched for this losing plan: remove its files instead of leaving an orphan run behind.
				try { deps.store.assertDirectory(manifest); rmSync(sessionDir, { recursive: true }); deps.store.removeUnlaunchedIndex(taskId); }
				catch { manifest.status = "error"; manifest.error = "Concurrent request reservation won by another invocation"; try { deps.store.save(manifest); } catch { /* best effort */ } }
				const existing = readJson<{ fingerprint: string; task_id: string; learned_constraints_digest?: string; factory_knowledge_digest?: string; factory_managed?: unknown }>(requestPath);
				if (existing.factory_managed !== undefined || deps.isFactoryManagedRun(existing.task_id, cwd)) {
					throw new Error(`Refusing direct replay of factory-managed request_id (run ${existing.task_id})`);
				}
				if (!samePlan(existing)) throw replayPlanMismatchError(deps.store, existing, learnedSummary?.digest, knowledgeSummary?.digest);
				return deps.store.load(existing.task_id);
			}
			const fullRoster: RosterEntry[] = mapped.map(({ node, def }, i) => ({
				instance_id: instances[i],
				node_id: node.node_id,
				persona_name: def.name,
				...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
				...(node.kind === "delegate" ? { kind: "delegate" as const, delegate: node.delegate } : {}),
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
			for (const loop of reviewPlan?.loops ?? []) {
				if (loop.fallback?.instance_id && upstreamContracts[loop.target]) {
					upstreamContracts[loop.fallback.instance_id] = upstreamContracts[loop.target];
				}
			}
			for (const [reviewerNodeId, spec] of prepared.fallbackSpecs ?? []) {
				const reviewerInstance = instanceFor(reviewerNodeId);
				const targetInstance = instanceFor(spec.targetNodeId);
				const boundSpec: BoundFallbackSpec = {
					version: BOUND_FALLBACK_VERSION,
					run_id: taskId,
					token: manifest.token,
					reviewer_node_id: reviewerNodeId,
					reviewer_instance_id: reviewerInstance,
					target_node_id: spec.targetNodeId,
					target_instance_id: targetInstance,
					fallback_instance_id: fallbackInstanceForTarget(targetInstance),
					persona_name: spec.def.name,
					persona_file: spec.def.file,
					...(spec.def.source !== undefined ? { persona_source: spec.def.source } : {}),
					persona_content_sha256: spec.personaContentSha256,
					system_prompt: spec.def.systemPrompt,
					system_prompt_sha256: spec.systemPromptSha256,
					model: spec.resolvedModel.model,
					...(spec.resolvedModel.thinking !== undefined ? { thinking: spec.resolvedModel.thinking } : {}),
					...(spec.modelLadder ? { model_ladder: spec.modelLadder.map(rung => ({ ...rung })) } : {}),
					tools: parseToolList(spec.def.tools),
					extensions: [...spec.extensions],
					...(effectiveAllowedSkills(spec.def.allowedSkills, spec.isolation) !== undefined ? { allowed_skills: effectiveAllowedSkills(spec.def.allowedSkills, spec.isolation) } : {}),
					inherit_extensions: spec.isolation.inheritExtensions,
					inherit_mcp: spec.isolation.inheritMcp,
					inherit_skills: spec.isolation.inheritSkills,
					context_files: spec.isolation.contextFiles,
					coms_extension: coms,
				};
				atomicJson(fallbackSpecPath(sessionDir, targetInstance), boundSpec, durable);
			}
			// Bind all ladder rungs' persona specs at launch so later escalation never does live substitution.
			for (let i = 0; i < mapped.length; i++) {
				const { node, def, extensions, modelLadder, isolation } = mapped[i]!;
				if (!modelLadder?.length) continue;
				const rootInstanceId = instances[i]!;
				const resolvedSkills = effectiveAllowedSkills(def.allowedSkills, isolation);
				const boundLadder: BoundLadderSpecs = {
					version: 1,
					run_id: taskId,
					token: manifest.token,
					node_id: node.node_id,
					root_instance_id: rootInstanceId,
					persona_name: def.name,
					persona_file: def.file,
					...(def.source !== undefined ? { persona_source: def.source } : {}),
					persona_content_sha256: personaContentSha256(def),
					system_prompt: def.systemPrompt,
					system_prompt_sha256: sha256Text(def.systemPrompt),
					rungs: modelLadder.map(rung => ({ ...rung })),
					tools: parseToolList(def.tools),
					extensions: [...new Set(extensions)],
					...(resolvedSkills !== undefined ? { allowed_skills: resolvedSkills } : {}),
					inherit_extensions: isolation.inheritExtensions,
					inherit_mcp: isolation.inheritMcp,
					inherit_skills: isolation.inheritSkills,
					context_files: isolation.contextFiles,
					coms_extension: coms,
				};
				atomicJson(ladderSpecsPath(sessionDir, rootInstanceId), boundLadder, durable);
			}
			atomicJson(upstreamIndexPath(sessionDir), { version: 2, run_id: taskId, updated_at: new Date().toISOString(), entries: [] }, durable);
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
				if (launchEvidence.factory_knowledge_loaded) {
					pinFactoryKnowledgeToSession(sessionDir, launchEvidence.factory_knowledge_loaded, durable);
				}
				assertLaunchTimeEvidencePinned({ evidence: launchEvidence, manifest, sessionDir });
				const herdrExt = host?.backend === "herdr"
					? herdrStateExtension(cwd, piAgentDir(deps.env, deps.home))
					: undefined;
				const prepareNodeLaunch = (i: number) => {
					const { node, def, extensions, resolvedModel, modelLadder, isolation } = mapped[i];
					const entry = manifest.pane_manifest[i];
					const waits = ownershipSchedule.waitsFor.get(entry.instance_id) ?? [];
					const config: WorkerConfig = {
						...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
						...(params.factoryManaged ? { factory_managed: params.factoryManaged } : {}),
						...(node.kind === "delegate" ? { kind: "delegate" as const, delegate: node.delegate } : {}),
						...(modelLadder ? { model_ladder: modelLadder, retain_hold_on_failure: true } : {}),
						...(hasModelLadder && prepared.ladderBudget ? { ladder_budget: prepared.ladderBudget } : {}),
						...delegateEnvelope,
						...(params.factoryManaged && node.intervention ? { intervention: node.intervention } : {}),
						...(params.submittedBrief !== undefined ? { submitted_brief: params.submittedBrief } : {}),
						...(params.previousRunReport !== undefined ? { previous_run_report: params.previousRunReport } : {}),
						// Without a decision plan, scope worker lanes to delegates so their attempts stay exclusive/attributable without serializing parallel non-delegate siblings.
						version: manifestVersion, ...(reviewPlan ? { review_plan: reviewPlan } : {}), ...((decisionPlan || node.kind === "delegate") && activeLanes ? { lanes: activeLanes } : {}), ...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}), ...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}), task_id: taskId, token: manifest.token, session_dir: sessionDir, project_cwd: cwd,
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
							...(knowledgeSummary !== undefined ? { factory_knowledge: knowledgeSummary } : {}),
							...(params.submittedBrief !== undefined ? { submitted_brief: params.submittedBrief } : {}),
							...(params.previousRunReport !== undefined ? { previous_run_report: params.previousRunReport } : {}),
						},
						assignment: {
							...(node.kind === "command" ? { kind: "command" as const, command: node.command!, args: node.args ?? [], working_directory: node.working_directory ?? cwd } : {}),
							...(node.kind === "delegate" ? { kind: "delegate" as const } : {}),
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
					const headless = modes[i] === "headless_process";
					// Command identifies the legacy runner entry point, not its launch mode.
					if (headless || node.kind === "command") {
						atomicJson(taskInputPath(sessionDir, attemptKey(reviewPlan, entry.instance_id)), inputRecord, durable);
						const configPath = join(sessionDir, `${entry.instance_id}.config.json`);
						atomicJson(configPath, node.kind === "delegate" ? { ...config, delegate_input_hash: inputRecord.input_hash } : config, durable);
						const nodeEnvironment = {
							PI_COMS_DIR: config.coms_dir,
							PI_COMS_TIMEOUT_MS: "300000",
							PI_BOOTSTRAP_WORKER: "1",
						};
						const envExports = host?.backend === "hc"
							? "unset HERDR_ENV HERDR_PANE_ID HERDR_TAB_ID HERDR_WORKSPACE_ID HERDR_SOCKET_PATH\n"
								+ "unset PI_FACTORY_DAEMON PI_FACTORY_DAEMON_SOCKET PI_FACTORY_DAEMON_PID PI_FACTORY_DAEMON_SUPERVISOR_PID\n"
								+ Object.entries(nodeEnvironment).map(([key, value]) => `export ${key}=${shellQuote(value)}\n`).join("")
							: "";
						// Only the short launcher path crosses the user's shell/PTY. All arbitrary task text and command args stay in files.
						const launcher = join(sessionDir, `${entry.instance_id}.sh`);
						const commandRunner = realpathSync(join(deps.extensionDir, "bootstrap", headless ? "node-runner.ts" : "command-runner.ts"));
						accessSync(commandRunner, constants.R_OK);
						if (!commandNodeBinary) throw new Error(`Node ${node.node_id}: missing resolved Node binary for command-runner`);
						const runnerArgs = ["--experimental-strip-types", commandRunner, "--bootstrap-worker-config", configPath];
						if (headless) return { entry, launcher, nodeEnvironment, headlessArgs: runnerArgs };
						atomicText(launcher, `#!/bin/sh\ncd ${shellQuote(cwd)} || exit 1\n${envExports}exec ${[commandNodeBinary, ...runnerArgs].map(shellQuote).join(" ")}\n`, durable);
						return { entry, launcher, nodeEnvironment };
					}
					if (!host) throw new Error(`Node ${entry.node_id} needs a Host terminal`);
					const { launcher, nodeEnvironment } = writeAgentWorkerLaunchFiles({
						cwd,
						sessionDir,
						taskId,
						comsProject: manifest.coms_project,
						entry,
						config,
						inputRecord,
						inputKey: attemptKey(reviewPlan, entry.instance_id),
						piBinary,
						coms,
						worker,
						extensions,
						thinking: resolvedModel.thinking,
						allowedSkills: effectiveAllowedSkills(def.allowedSkills, isolation),
						isolation,
						herdrExt,
						hostBackend: host.backend,
						comsMaxHops,
						durable,
					});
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
							const { launcher, nodeEnvironment, headlessArgs } = prepareNodeLaunch(i);
							entry.status = "creating";
							saveLaunchState(`creating:${entry.instance_id}`);
							update?.(manifest);
							if (headlessArgs) {
								const headlessEnv: NodeJS.ProcessEnv = { ...deps.env, ...nodeEnvironment };
								delete headlessEnv.PI_FACTORY_DAEMON;
								delete headlessEnv.PI_FACTORY_DAEMON_SOCKET;
								delete headlessEnv.PI_FACTORY_DAEMON_PID;
								delete headlessEnv.PI_FACTORY_DAEMON_SUPERVISOR_PID;
								const runner = spawn(commandNodeBinary, headlessArgs, { cwd, detached: true, stdio: "ignore", env: headlessEnv });
								await new Promise<void>((resolve, reject) => { runner.once("spawn", resolve); runner.once("error", reject); });
								runner.unref();
								entry.status = "launch_submitted";
								saveLaunchState();
								continue;
							}
							if (!host || !preflight) throw new Error(`Node ${entry.node_id} needs a Host terminal`);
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
						const modelOk = entry.kind === "command" || entry.kind === "delegate"
							? (ready.model === "(none)" && !ready.kept_skills?.length && !ready.unmatched_skills?.length)
							: (typeof ready.model === "string" && modelMatches(entry.expected_model, ready.model));
						if (ready.task_id !== taskId || ready.token !== manifest.token || ready.instance_id !== entry.instance_id || ready.name !== entry.expected_coms_name || !modelOk || !ready.session_id || !ready.endpoint || !Number.isInteger(ready.pid)) throw new Error(`Invalid readiness acknowledgement for ${nodeLabel(entry)}`);
						if (entry.kind !== "command" && entry.kind !== "delegate") checkAllowedSkills(entry, ready);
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
					const modelOk = entry.kind === "command" || entry.kind === "delegate"
						? (ready.model === "(none)" && !ready.kept_skills?.length && !ready.unmatched_skills?.length)
						: modelMatches(entry.expected_model, ready.model);
					if (ready.task_id !== taskId || ready.token !== manifest.token || !modelOk || ready.instance_id !== entry.instance_id) throw new Error(`Readiness changed before release for ${nodeLabel(entry)}`);
					if (entry.kind !== "command" && entry.kind !== "delegate") checkAllowedSkills(entry, ready);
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
		previousRunReport?: PreviousRunReport;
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
	const modes = prepared.mapped.map(({ node }) => resolveRunnerCapabilities(node)?.launch_mode ?? "host_terminal");
	const selectedHost = modes.includes("host_terminal")
		? await deps.selectAndPreflightHost(options.signal)
		: undefined;
	const { host, preflight } = selectedHost ?? {};
	const workspaceId = preflight?.workspace_id ?? "headless";
	checkAbort(options.signal);
	const candidateTaskId = generateFactoryTaskId(prepared.task);
	const reserved = options.reserveAttempt(workspaceId, candidateTaskId);
	const fingerprint = createHash("sha256").update(canonicalJson({
		v: "factory-v1",
		factory_managed: reserved.factory_managed,
		submitted_brief: options.submittedBrief,
		...(options.previousRunReport !== undefined ? { previous_run_report: { restart_id: options.previousRunReport.restart_id, report_digest: options.previousRunReport.report_digest } } : {}),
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
			...(options.previousRunReport !== undefined ? { previousRunReport: options.previousRunReport } : {}),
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
