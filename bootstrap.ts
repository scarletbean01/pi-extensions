/** Host-backed bootstrap (Herdr or hc): preflight → durable plan → readiness barrier → release → recoverable cleanup. */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { piAgentDir } from "./bootstrap/bootstrap-utils.ts";
import { MissingSteeringSessionError, scrubSteeringNoteText, STEERING_DISPLAY_MAX_CHARS } from "./bootstrap/steering.ts";
import { constraintsFileSnapshotState, formatLearnedConstraintsSummary, readProjectConstraints } from "./bootstrap/constraints.ts";
import { formatFactoryKnowledgeSummary } from "./bootstrap/knowledge.ts";
import { formatRiskLaneSummary } from "./bootstrap/lanes.ts";
import { formatHeldOutCheckConfirmDetail, formatHeldOutCheckLabel, formatHeldOutCheckResult, readHeldOutChecks, runHeldOutCheck, type HeldOutCheck } from "./bootstrap/held-out-check.ts";
import { BootstrapService, MAX_WAIT_MS, type GenerateRequest, type RunStatus } from "./bootstrap/lifecycle.ts";
import type { BroadcastSteeringTarget, BulkCancelSteeringTarget } from "./bootstrap/repair-cleanup.ts";
import { closestTrustDecision } from "./bootstrap/model-utils.ts";
import { buildMarkdownReport, formatAgentStates, formatAutomaticCleanup, formatCancelResult, formatLaunch, formatPlan, formatRecovery, formatReportDigest, formatRunList, formatRunOutcome, formatSteeringProjection, reportResultsMatchAgents } from "./bootstrap/reporting.ts";
import { createGraphWidgets } from "./bootstrap/graph-widget.ts";
import { wakeViaComs } from "./bootstrap/recovery.ts";
import { errorMessage, isRecord, MAX_CLEANUP_SETTLE_MS, pathEntryExists, type BootstrapManifest, type BootstrapResult } from "./bootstrap/session-store.ts";
import { DELEGATE_CAPABILITIES } from "./bootstrap/delegate-config.ts";
import { outputContractSchema, resultSchema } from "./bootstrap/schemas.ts";
import { applyExtensionDefaults } from "./themeMap.ts";
import { openBriefEditor } from "./factory/editor.ts";
import {
	classifyDaemonHeldRun,
	confirmationDigest,
	createDaemonControlServer,
	resolveDaemonSocketPath,
	resolveFactoryStatePath,
	type DaemonAdvanceError,
	type DaemonAdvanceErrorPhase,
	type DaemonHeldRun,
	type DaemonConfirmationPrompt,
	type DaemonControlServerHandle,
	type DaemonRequest,
	type DaemonResponse,
	type DaemonTakeoverFailure,
	type FactoryCommandMessage,
} from "./factory/daemon.ts";
import { sanitizeOperatorText } from "./factory/viewer/sanitize.ts";
import {
	buildQueueView,
	classifyHeldSettlement,
	formatDiscardFactoryChoice,
	formatQueueTable,
	formatRemovableInputChoice,
	listRemovableInputs,
	resolveInputTarget,
	sanitizeBriefPreview,
	type ClearChoices,
	type ClearIneligibleHold,
	type DiscardChoices,
	type DiscardFactoryChoice,
	type FactoryChoiceItem,
	type FactoryChoices,
	type RemovableInputEntry,
	type RespondChoices,
	type RespondRequestChoice,
	type RetryChoiceEntry,
	type RetryChoices,
	type RetryFactoryChoice,
} from "./factory/queue.ts";
import { classifyRunAttentionForDaemon, createDaemonRunLogStore, planDaemonRunLogLines, type DaemonRunLogStore } from "./factory/daemon-run-log.ts";
import { createFactoryQueueScheduler, type WatcherState } from "./factory/scheduler.ts";
import { assertRunnable, removeRunMarker, RUN_MANAGER_ENV, writeRunMarker } from "./factory/run-manager.ts";
import { readFactoryFile } from "./factory/draft.ts";
import { applyFactory } from "./factory/publication.ts";
import { formatFactoryMetricsJson, formatFactoryMetricsReport, projectFactoryMetrics } from "./factory/telemetry.ts";
import { listTemplates, materializeTemplate } from "./factory/templates.ts";
import { getFactoryViewerStatus, startFactoryViewer, stopFactoryViewer } from "./factory/viewer-command.ts";
import { INPUT_OUTCOME_KINDS, isInputFinal, isInputOutcomeKind, VERSION_PATTERN } from "./bootstrap/factory-records.ts";
import {
	assertFactoryStoreNotDeletedIgnoringHotJournal,
	createManagerAuthority,
	defaultFactoryStorePath,
	factoryOperations,
	formatDeletedFactoryError,
	inspectAddManagerConflict,
	listDaemonMembersForTakeover,
	MAX_BRIEF_BYTES,
	MAX_QUEUED_INPUTS,
	readFactoryDeletion,
	revokeManagerAuthority,
	validateFactoryToken,
	type BindingView,
	type ConstraintConfirmationBinding,
	type ConstraintConfirmationTarget,
	type ConstraintConflictDecision,
	type ConstraintConflictTarget,
	type Inspection,
	type ManagerAuthority,
	type SessionBinding,
	heldReleasedAttempt,
} from "./factory/operations.ts";
import type { ConstraintProposalView } from "./bootstrap/constraint-proposals.ts";

function response(text: string, details: Record<string, unknown>, isError = false) {
	return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) };
}

type LegacyCommandToolExecutor = (name: string, args: Record<string, unknown>, options?: { signal?: AbortSignal }) => Promise<unknown>;
type LegacyCommandToolResult = { isError?: boolean; content: Array<{ type: string; text?: string }> };
// In Pi 1.8 executeTool returns {toolCall, result, isError}, but wakeViaComs
// expects top-level content; failed coms_send in bootstrap_recover therefore
// throws while reading content.map. ExtensionCommandContext has no executeTool,
// so /factory redeliver also fails. Both defects predate ticket 02 and remain
// follow-ups; preserve the legacy runtime behavior here.
function commandWakeViaComs(ctx: ExtensionContext): ReturnType<typeof wakeViaComs> {
	const candidate = (ctx as ExtensionContext & { executeTool?: unknown }).executeTool;
	const executeTool = typeof candidate === "function" ? candidate as LegacyCommandToolExecutor : undefined;
	return wakeViaComs(async (name, args, options) => {
		if (!executeTool) throw new TypeError("ctx.executeTool is not a function");
		const raw = await executeTool.call(ctx, name, args, options);
		return raw as LegacyCommandToolResult;
	});
}

function publicManifest(manifest: BootstrapManifest): Record<string, unknown> {
	// Acknowledgement tokens are internal; callers only need identities and recovery state.
	const { token: _token, ...visible } = manifest;
	return visible;
}

/** Plain-language account of which version a factory-managed run is bound to and which of its settings stay live. */
type ManagedBinding =
	| (BindingView & { binding_verified: true; state_db_path: string })
	| { binding_verified: true; factory_id: string; bound_version: string; bound_retained: false; error: string; state_db_path: string }
	| { binding_verified: false; claimed_factory_id: string; claimed_bound_version: string; bound_retained: false; error: string };

function formatFactoryBinding(binding: ManagedBinding): string {
	if (!binding.binding_verified) {
		return `Factory version: UNVERIFIED (the run records ${binding.claimed_bound_version} of factory ${binding.claimed_factory_id}, but its own evidence does not confirm it). ${binding.error}`;
	}
	const full = "runtime_assumptions" in binding ? binding : undefined;
	const current = full?.current_version;
	const head = current === undefined
		? `Factory version: bound ${binding.bound_version}; current version unknown${full?.current_error ? ` (${full.current_error})` : ""}`
		: full!.bound_matches_current
			? `Factory version: bound ${binding.bound_version} (also the current version)${full!.current_error ? `; current version unverifiable: ${full!.current_error}` : ""}`
			: `Factory version: bound ${binding.bound_version}; current ${current} (this run keeps its bound version)${full!.current_error ? `; current version definition unverifiable: ${full!.current_error}` : ""}`;
	const lines = [binding.bound_retained ? `${head}.` : `${head}. Bound version unavailable: ${binding.error ?? "not retained"}`];
	if (full?.node_policies) {
		for (const [nodeId, policy] of Object.entries(full.node_policies)) {
			if (policy.kind === "command") {
				lines.push(`  ${nodeId}: deterministic command node (${policy.command} in ${policy.working_directory}; no persona, model, thinking level, tools, or skills)`);
				continue;
			}
			if (policy.kind === "delegate") {
				const posture = policy.unbounded_external_effects ? `${policy.permission_posture}, unbounded external effects` : policy.permission_posture;
				lines.push(`  ${nodeId}: headless delegate node (${policy.harness}, posture: ${posture}${policy.auth ? `, auth: ${policy.auth}` : ""}, revision: ${policy.revision})`);
				continue;
			}
			const extText = policy.extensions.mode === "isolated"
				? `extensions isolated (--no-extensions${policy.extensions.declared.length ? `; declared: ${policy.extensions.declared.join(", ")}` : ""})`
				: "extensions inherit live Pi extensions plus declared additions";
			const mcpText = policy.mcp
				? (policy.mcp.mode === "disabled" ? "mcp disabled (--no-mcp)" : "mcp inherits live Pi MCP servers")
				: "mcp inherits live Pi MCP servers";
			const parts = [
				policy.tools.mode === "inherit" ? "tools inherit live Pi runtime availability" : `tools declared (${policy.tools.names.join(", ") || "none"})`,
				policy.skills.mode === "inherit" ? "skills inherit live Pi runtime availability" : `skills declared (${policy.skills.names.join(", ") || "none"})`,
				extText,
				mcpText,
			];
			lines.push(`  ${nodeId}: ${parts.join("; ")}`);
		}
		lines.push("  Not frozen with the version: installed extension/skill contents, the Pi runtime, provider credentials and checkout contents.");
	}
	return lines.join("\n");
}

function hasProtectedProjectResources(projectCwd: string): boolean {
	for (const rel of [
		".pi/settings.json", ".pi/mcp.json", ".pi/extensions", ".pi/skills",
		".pi/prompts", ".pi/themes", ".pi/SYSTEM.md", ".pi/APPEND_SYSTEM.md",
	]) {
		if (existsSync(join(projectCwd, rel))) return true;
	}
	let current = resolve(projectCwd);
	for (;;) {
		if (existsSync(join(current, ".agents", "skills"))) return true;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return false;
}

function trustInstructions(agentDir: string, projectPath?: string, cachedSessionTrust = false): string {
	const trustPath = join(agentDir, "trust.json");
	const target = projectPath ?? "this project directory";
	const restartNote = cachedSessionTrust
		? " If this daemon is already running, restart it (or reload/re-evaluate session trust) after updating trust, then retry."
		: " Then retry.";
	return ` To trust it, open ${target} interactively in Pi and accept trust, or record it in ${trustPath}.${restartNote}`;
}

function assertProjectTrusted(
	ctx: { cwd?: string; isProjectTrusted?: () => boolean },
	agentDir: string,
	projectCwd?: string,
	operation = "Factory launch",
): void {
	if (typeof ctx.isProjectTrusted !== "function" || !ctx.isProjectTrusted()) {
		throw new Error(operation + " refused: project is not trusted in this Pi session." + trustInstructions(agentDir, ctx.cwd, true));
	}
	const trustPath = join(agentDir, "trust.json");
	let trustMap: Record<string, unknown> = {};
	if (existsSync(trustPath)) {
		try {
			const raw = JSON.parse(readFileSync(trustPath, "utf8")) as unknown;
			if (!isRecord(raw)) throw new Error("trust.json must be a JSON object");
			trustMap = raw;
		} catch (error) {
			throw new Error(`${operation} refused: unreadable trust store (${errorMessage(error)})`);
		}
	}
	let canonicalSessionCwd: string | undefined;
	if (typeof ctx.cwd === "string" && ctx.cwd.length > 0) {
		try { canonicalSessionCwd = realpathSync(ctx.cwd); } catch { canonicalSessionCwd = resolve(ctx.cwd); }
		if (closestTrustDecision(trustMap, canonicalSessionCwd) === false) {
			throw new Error(operation + " refused: project trust was denied or revoked in trust.json." + trustInstructions(agentDir, canonicalSessionCwd, true));
		}
	}
	if (projectCwd) {
		const decision = closestTrustDecision(trustMap, projectCwd);
		if (decision === false) {
			throw new Error(`${operation} refused: trust for ${projectCwd} was denied or revoked in trust.json.${trustInstructions(agentDir, projectCwd, false)}`);
		}
		if (canonicalSessionCwd !== projectCwd && decision !== true && hasProtectedProjectResources(projectCwd)) {
			const settingsPath = join(agentDir, "settings.json");
			let defaultTrust: unknown;
			if (existsSync(settingsPath)) {
				try {
					const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as unknown;
					if (isRecord(settings)) defaultTrust = settings.defaultProjectTrust;
				} catch {
					throw new Error(operation + " refused: unreadable Pi settings.json while verifying project trust");
				}
			}
			if (defaultTrust !== "always") {
				throw new Error(`${operation} refused: target checkout ${projectCwd} has protected project resources and is not trusted.${trustInstructions(agentDir, projectCwd, false)}`);
			}
		}
	}
}

class ConfirmationRequiredError extends Error {
	readonly prompt: DaemonConfirmationPrompt;
	constructor(prompt: DaemonConfirmationPrompt) {
		super("Confirmation required");
		this.name = "ConfirmationRequiredError";
		this.prompt = prompt;
	}
}

export default function (pi: ExtensionAPI) {
	const service = new BootstrapService({
		exec: (command, args, options) => pi.exec(command, args, options),
		extensionDir: dirname(fileURLToPath(import.meta.url)),
	});

	// Only add tools during a session: removing declarations invalidates prompt caches.
	const runTools = ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"];
	const lazyTools = [...runTools, "bootstrap_recover", "factory_inspect", "factory_propose_constraint"];
	const lazyToolSet = new Set(lazyTools);
	const activate = (...names: string[]) => {
		// Older embedding facades without tool selection keep their existing loadout.
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const current = pi.getActiveTools();
		const added = names.filter(name => !current.includes(name));
		if (added.length) pi.setActiveTools([...current, ...added]);
	};
	const reconcileLazyTools = (desired: ReadonlySet<string>) => {
		// Pi restores transcript tool names before session_start, including names held pending until extensions register them.
		// Reconcile only Bootstrap-owned lazy tools; preserve every other tool and its current order verbatim.
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		const current = pi.getActiveTools();
		const next = current.filter(name => !lazyToolSet.has(name) || desired.has(name));
		for (const name of lazyTools) if (desired.has(name) && !next.includes(name)) next.push(name);
		if (next.length !== current.length || next.some((name, index) => name !== current[index])) pi.setActiveTools(next);
	};

	const { env: initEnv, home: initHome } = service.getEnvironment();
	let factoryStoreError: string | undefined;
	let factoryStore: string;
	try {
		factoryStore = resolveFactoryStatePath(initEnv, initHome);
	} catch (error) {
		factoryStoreError = errorMessage(error);
		factoryStore = defaultFactoryStorePath(initEnv, initHome);
	}
	const assertFactoryStoreConfigured = () => {
		if (factoryStoreError) throw new Error(factoryStoreError);
	};
	const factory = factoryOperations(factoryStore, service);
	const metricsFactory = factoryOperations(factoryStore, {
		store: service.store,
		defaultCoordinationPath: () => service.defaultCoordinationPath(),
		prepareDefinition: (request, cwd) => service.prepareDefinition(request, cwd),
		validateFactoryNonReleaseEvidence: (taskId, expectedMeta) => service.validateFactoryNonReleaseEvidence(taskId, expectedMeta),
		validateFactoryPreReleaseAbortAndExit: (taskId, expectedMeta) => service.validateFactoryPreReleaseAbortAndExit(taskId, expectedMeta),
		status: (taskId, cwd) => service.readPassiveStatus(taskId, cwd),
		settlementObservations: (taskId, cwd) => service.settlementObservations(taskId, cwd),
		directionObservation: (request, cwd, dbPath, receiver) => service.directionObservation(request, cwd, dbPath, receiver),
		directionRouting: (request, cwd, dbPath, evidence, options) => service.directionRouting(request, cwd, dbPath, evidence, options),
		directionExhaustions: (ids, cwd, dbPath, definition, evidenceFor, hasSavedAnswer, options) => service.directionExhaustions(ids, cwd, dbPath, definition, evidenceFor, hasSavedAnswer, options),
	});
	const samePath = (a: string, b: string): boolean => {
		const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
		return canonical(a) === canonical(b);
	};
	/**
	 * Read-only bound-vs-current view of a factory-managed run, shared by status and report. Only a binding that the run's own evidence verifies
	 * (the service's shared release-evidence check: run-local manifest, sidecar and index agree, and the durable attempt and input records record
	 * the same bound version) is shown as the run's bound version, and only its verified state database is read, which may live under another root
	 * than this session's default store. A claim that is not verified, such as an indexed manifest naming another version, is labelled unverified
	 * and carries no policy, equality or retention claim; a default-looking path is not proof. It never infers current from bound.
	 */
	const managedBindingFor = (manifest: BootstrapManifest): ManagedBinding | undefined => {
		const claimed = manifest.factory_managed;
		if (!claimed) return undefined;
		const verified = service.verifiedFactoryBinding(manifest);
		if (!verified) {
			return {
				binding_verified: false,
				claimed_factory_id: claimed.factory_id,
				claimed_bound_version: claimed.bound_version,
				bound_retained: false,
				error: "The run's factory binding is unverified: its recorded version and state database are not confirmed by the run's own manifest, attempt and input evidence, so no version lookup was made and no policy, current-version or retention claim is shown",
			};
		}
		const unavailable = (error: string): ManagedBinding => ({ binding_verified: true, factory_id: verified.factory_id, bound_version: verified.bound_version, bound_retained: false, error, state_db_path: verified.state_db_path });
		try {
			const view = (samePath(verified.state_db_path, factoryStore) ? factory : factoryOperations(verified.state_db_path, service))({ action: "binding", factory_id: verified.factory_id, bound_version: verified.bound_version });
			return { ...view, binding_verified: true, state_db_path: verified.state_db_path };
		} catch (error) { return unavailable(errorMessage(error)); }
	};
	const proposalsForRun = (
		binding: ManagedBinding | undefined,
		runId: string,
	): { proposals?: ConstraintProposalView[]; error?: string } => {
		if (!binding || !binding.binding_verified) return {};
		try {
			const ops = samePath(binding.state_db_path, factoryStore) ? factory : factoryOperations(binding.state_db_path, service);
			return { proposals: ops({ action: "proposals", factory_id: binding.factory_id, run_id: runId }) };
		} catch (error) {
			return { error: errorMessage(error) };
		}
	};

	const factoryHasEligibleProposal = (inspection: Inspection, ops: Pick<typeof factory, "canProposeConstraint"> = factory): boolean => !inspection.deleted
		&& inspection.attempts.some(attempt => attempt.release_authorized && ops.canProposeConstraint(inspection.factory.factory_id, attempt.task_id));
	const observeFactory = (inspection: Inspection, ops: Pick<typeof factory, "canProposeConstraint"> = factory) => {
		if (factoryHasEligibleProposal(inspection, ops)) activate("factory_propose_constraint");
	};
	const statusToolsFor = (status: RunStatus): string[] => {
		const tools: string[] = [];
		const handoffs = status.agents.flatMap(agent => [agent.handoff, agent.handoff_out, ...Object.values(agent.handoffs_in ?? {}), ...Object.values(agent.handoffs_out ?? {})]);
		if (status.delivery_errors.length || handoffs.some(handoff => handoff && (handoff.state === "rejected" || handoff.problems.length || handoff.rejections.length || handoff.transport === "failed"))) tools.push("bootstrap_recover");
		const binding = service.verifiedFactoryBinding(status.manifest);
		if (binding && status.outcome.terminal) {
			const ops = samePath(binding.state_db_path, factoryStore) ? factory : factoryOperations(binding.state_db_path, service);
			if (ops.canProposeConstraint(binding.factory_id, status.manifest.task_id)) tools.push("factory_propose_constraint");
		}
		return tools;
	};
	const observeStatus = (status: RunStatus) => activate(...statusToolsFor(status));

	const formatProposalSummaryLine = (state: { proposals?: ConstraintProposalView[]; error?: string }): string => {
		if (state.error) return `\nConstraint proposals unavailable: ${state.error}`;
		const list = state.proposals;
		if (!list || list.length === 0) return "";
		const pending = list.filter(p => p.outcome === "pending").length;
		const confirmed = list.filter(p => p.outcome === "confirmed").length;
		const rejected = list.filter(p => p.outcome === "rejected").length;
		const duplicates = list.filter(p => p.outcome === "dropped_duplicate").length;
		const parts = [
			pending ? `${pending} pending` : undefined,
			confirmed ? `${confirmed} confirmed` : undefined,
			rejected ? `${rejected} rejected` : undefined,
			duplicates ? `${duplicates} duplicate` : undefined,
		].filter(Boolean);
		return `\nConstraint proposals: ${list.length} (${parts.join(", ") || "none"})`;
	};

	const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	const FACTORY_SUBCOMMANDS = [
		"list", "inspect", "queue", "metrics", "outcome", "receipt", "viewer", "publish", "update", "restore", "add", "remove", "resume", "takeover",
		"stop", "discard", "delete", "submit", "launch", "retry", "cancel", "settle", "clear", "recover-node", "redeliver",
		"requests", "respond", "wake", "proposals", "review-proposal", "retire-constraint", "resolve-conflict",
	] as const;
	const FACTORY_TARGET_SUBCOMMANDS = new Set<string>(FACTORY_SUBCOMMANDS.filter(action => action !== "list" && action !== "publish" && action !== "viewer"));
	const FACTORY_READONLY_TARGET_SUBCOMMANDS = new Set<string>(["inspect", "queue", "metrics", "receipt", "requests", "proposals"]);

	/**
	 * Resolve a user/tool-supplied factory token (UUID factory_id or exact case-sensitive factory name)
	 * once at the command/tool boundary. An existing factory_id always wins over a matching name.
	 */
	const resolveFactoryTarget = (rawToken: unknown): { factoryId: string; factoryName: string } => {
		const token = validateFactoryToken(rawToken, "factory_id");
		const identities = factory({ action: "identities" });
		const idMatch = identities.find(row => row.factory_id === token);
		if (idMatch) return { factoryId: idMatch.factory_id, factoryName: idMatch.name };
		const nameMatches = identities.filter(row => row.name === token);
		if (UUID_PATTERN.test(token) && nameMatches.length > 0) {
			throw new Error(
				`Ambiguous factory token "${token}": looks like a UUID, does not match any factory_id, and matches factory name on ${nameMatches.map(m => `${m.name} (${m.factory_id})`).join(", ")}; pass the factory_id UUID instead`,
			);
		}
		if (nameMatches.length > 1) {
			throw new Error(
				`Ambiguous factory name "${token}": matches multiple factories (${nameMatches.map(m => m.factory_id).join(", ")}); pass the exact factory_id UUID instead`,
			);
		}
		if (nameMatches.length === 1) {
			return { factoryId: nameMatches[0]!.factory_id, factoryName: nameMatches[0]!.name };
		}
		const available = identities.length > 0
			? `Available names: ${identities.map(row => row.name).join(", ")}`
			: "No factories are published";
		throw new Error(`Factory not found: ${token} (tried factory_id and exact name). ${available}`);
	};

	const formatConstraintReview = (opts: {
		action: "add" | "retire";
		factoryId?: string;
		factoryName?: string;
		proposalId?: string;
		text: string;
		constraintId?: string;
		provenance: { run_id?: string; attempt_id?: string; evidence_ref?: string; note?: string };
		conflictingIds: string[];
		activeConstraints: Array<{ id: string; text: string }>;
	}): string => {
		const conflictSet = new Set(opts.conflictingIds);
		const activeLines = opts.activeConstraints.length > 0
			? opts.activeConstraints.map(item => `  - ${item.id}${conflictSet.has(item.id) ? " [CONFLICT]" : " [active]"}: ${item.text}`).join("\n")
			: "  (none)";
		return [
			...(opts.factoryId ? [`Factory: ${opts.factoryName ?? opts.factoryId} (${opts.factoryId})`] : []),
			`Constraint proposal ${opts.proposalId} (action: ${opts.action}${opts.constraintId ? `, id: ${opts.constraintId}` : ""})`,
			`Proposed text: ${opts.text}`,
			...(opts.provenance.note ? [`Note / reason: ${opts.provenance.note}`] : []),
			`Provenance: run=${opts.provenance.run_id ?? "?"} attempt=${opts.provenance.attempt_id ?? "?"} evidence=${opts.provenance.evidence_ref ?? "?"}`,
			`Named conflicts: ${opts.conflictingIds.length ? opts.conflictingIds.join(", ") : "none"}`,
			`Active constraints (${opts.activeConstraints.length}):`,
			activeLines,
		].join("\n");
	};

	const inAgentSession = () => process.argv.slice(2).includes("--bootstrap-worker-config");

	let activeAuthority: ManagerAuthority | undefined;
	let activeBinding: SessionBinding | undefined;
	let activeProjectCwd: string | undefined;
	let activeUi: ExtensionContext["ui"] | undefined;
	const steeringCompletionWarnedKeys = new Set<string>();
	let steeringCompletionCache: {
		expiresAt: number;
		cwd: string;
		entries: ReturnType<BootstrapService["listSteerableRuns"]>;
		skipped: Array<{ task_id: string; reason: string }>;
		nodesByRun: Map<string, ReturnType<BootstrapService["listSteerableNodes"]>>;
		notesByRun: Map<string, ReturnType<BootstrapService["listSteeringNotes"]>>;
		personasByRun: Map<string, Map<string, string>>;
		failedReason?: string;
	} | undefined;
	let sessionShutDown = false;
	const daemonMode = process.env.PI_FACTORY_DAEMON === "1"
		&& !inAgentSession()
		&& (!process.env.PI_FACTORY_DAEMON_PID || process.env.PI_FACTORY_DAEMON_PID === String(process.pid));
	if (daemonMode && !process.env.PI_FACTORY_DAEMON_PID) {
		process.env.PI_FACTORY_DAEMON_PID = String(process.pid);
	}
	// The private manager of `pi-factory run` is a daemon-mode session that manages only the factory it is asked for.
	const runManagerMode = daemonMode && process.env[RUN_MANAGER_ENV] === "1";
	const managerLogTag = runManagerMode ? "factory-run" : "factory-daemon";
	let daemonServer: DaemonControlServerHandle | undefined;
	let daemonSessionCtx: ExtensionContext | undefined;
	let daemonWatchCtx: ExtensionContext | undefined;
	let daemonStartupPromise: Promise<void> | undefined;
	const daemonTakeoverFailures = new Map<string, DaemonTakeoverFailure>();
	const daemonUnkeyedTakeoverFailures: DaemonTakeoverFailure[] = [];
	const getDaemonTakeoverFailures = (): DaemonTakeoverFailure[] => [
		...daemonTakeoverFailures.values(),
		...daemonUnkeyedTakeoverFailures,
	];
	const recordDaemonTakeoverFailure = (failure: DaemonTakeoverFailure): void => {
		if (failure.factory_id) daemonTakeoverFailures.set(failure.factory_id, failure);
		else daemonUnkeyedTakeoverFailures.push(failure);
		const who = failure.factory_name && failure.factory_id
			? `${failure.factory_name} (${failure.factory_id})`
			: failure.factory_id
				? failure.factory_id
				: "daemon members";
		process.stderr.write(`[factory-daemon] [error] Refused takeover for ${who}: ${failure.reason}\n`);
	};
	const clearDaemonTakeoverFailure = (factoryId: string): void => {
		daemonTakeoverFailures.delete(factoryId);
	};

	const currentBinding = (ctx: { sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | undefined } }): SessionBinding => ({
		pi_session_id: ctx.sessionManager?.getSessionId?.(),
		pi_session_file: ctx.sessionManager?.getSessionFile?.(),
	});
	const sameBinding = (a: SessionBinding | undefined, b: SessionBinding): boolean =>
		(a?.pi_session_id ?? undefined) === (b.pi_session_id ?? undefined)
		&& (a?.pi_session_file ?? undefined) === (b.pi_session_file ?? undefined);
	const ensureAuthority = (ctx: { sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | undefined } }): ManagerAuthority => {
		if (sessionShutDown) throw new Error("Session has shut down; management authority is no longer active");
		const binding = currentBinding(ctx);
		if (!activeAuthority || !sameBinding(activeBinding, binding)) {
			revokeManagerAuthority(activeAuthority);
			activeAuthority = createManagerAuthority(binding);
			activeBinding = binding;
		}
		return activeAuthority;
	};
	const assertLiveAuthority = (
		ctx: { sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | undefined } },
		expectedAuthority: ManagerAuthority,
		expectedBinding: SessionBinding,
	): void => {
		if (sessionShutDown) {
			throw new Error("Session has shut down; management authority is no longer active");
		}
		if (activeAuthority !== expectedAuthority) {
			throw new Error("Managing session authority changed or was revoked while the command was suspended; explicitly resume management in the active session");
		}
		const liveBinding = currentBinding(ctx);
		if (!sameBinding(expectedBinding, liveBinding) || !sameBinding(activeBinding, liveBinding)) {
			throw new Error("Session binding changed while the command was suspended; aborted without writing");
		}
	};

	/**
	 * Publication ownership for /factory update and /factory restore. A factory that is managed when the command starts needs this session's live
	 * manager authority, captured with the session binding and re-checked after each suspension and inside the commit transaction; a human
	 * confirmation never grants it. An unmanaged target needs no authority (none is created), and if it becomes managed while the command is
	 * suspended the operation refuses because this command holds no authority for it.
	 */
	const capturePublicationOwnership = (
		ctx: { sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | undefined } },
		target: { management: string },
		factoryId: string,
	): { request: { authority?: ManagerAuthority; assertAuthority?: () => void }; assertLive: () => void } => {
		if (target.management !== "managed") {
			// Explicit publication needs no manager capability for an unmanaged target, but it still belongs to
			// the Pi session that initiated the editor/confirmation flow. Do not let a suspended command
			// publish after that session has switched or shut down.
			const capturedBinding = currentBinding(ctx);
			return { request: {}, assertLive: () => {
				if (sessionShutDown) throw new Error("Session has shut down; publication was aborted without writing");
				if (!sameBinding(capturedBinding, currentBinding(ctx))) {
					throw new Error("Session binding changed while publication was suspended; aborted without writing");
				}
			} };
		}
		const capturedBinding = currentBinding(ctx);
		const authority = ensureAuthority(ctx);
		factory({ action: "verify_manager", factory_id: factoryId, authority });
		const assertLive = () => assertLiveAuthority(ctx, authority, capturedBinding);
		return { request: { authority, assertAuthority: assertLive }, assertLive };
	};

	const ALLOWED_FACTORY_INSPECT_KEYS = new Set(["action", "factory_id", "reference", "input_id", "version", "open"]);
	pi.registerTool({
		name: "factory_inspect", label: "Factory Inspect", defaultActive: false,
		description: "Read published factories, retained definitions, queues or receipts. Strictly read-only: never resumes management, mutates queue state or launches runs.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("list"), Type.Literal("inspect"), Type.Literal("receipt"), Type.Literal("queue")]),
			factory_id: Type.Optional(Type.String({ minLength: 1, description: "Factory UUID or exact name; required except for list." })),
			reference: Type.Optional(Type.String({ minLength: 1, description: "Literal submission reference for receipt recovery; pass either reference or input_id." })),
			input_id: Type.Optional(Type.String({ minLength: 1, description: "Accepted input ID for receipt recovery; pass either reference or input_id." })),
			version: Type.Optional(Type.String({ pattern: "^v[1-9][0-9]*$", description: "inspect only: retained version instead of current; changes no bindings." })),
			open: Type.Optional(Type.Boolean({ description: "queue only: true shows unfinished inputs (queued, launching, running, settled with pending restart, or uncertain)." })),
		}, { additionalProperties: false }),
		async execute(_id, params) {
			try {
				assertFactoryStoreConfigured();
				if (!isRecord(params)) throw new Error("factory_inspect requires an object parameter");
				for (const key of Object.keys(params)) {
					if (!ALLOWED_FACTORY_INSPECT_KEYS.has(key)) throw new Error(`factory_inspect does not accept parameter "${key}"`);
				}
				if (params.action === "list") {
					if (params.factory_id !== undefined || params.reference !== undefined || params.input_id !== undefined || params.version !== undefined || params.open !== undefined) {
						throw new Error('factory_inspect action "list" does not accept factory_id, reference, input_id, version, or open');
					}
					const result = factory({ action: "list" });
					return response(JSON.stringify(result, null, 2), { result });
				}
				if (params.action === "inspect") {
					if (typeof params.factory_id !== "string" || !params.factory_id.trim()) {
						throw new Error('factory_inspect action "inspect" requires a non-empty factory_id');
					}
					if (params.reference !== undefined || params.input_id !== undefined || params.open !== undefined) {
						throw new Error('factory_inspect action "inspect" does not accept reference, input_id, or open');
					}
					if (params.version !== undefined && (typeof params.version !== "string" || !VERSION_PATTERN.test(params.version))) {
						throw new Error('factory_inspect "version" must be a version token like "v1"');
					}
					const { factoryId } = resolveFactoryTarget(params.factory_id);
					const result = factory({ action: "inspect", factory_id: factoryId, assessCheckout: true, ...(params.version !== undefined ? { version: params.version } : {}) });
					observeFactory(result);
					return response(JSON.stringify(result, null, 2), { result });
				}
				if (params.action === "queue") {
					if (typeof params.factory_id !== "string" || !params.factory_id.trim()) {
						throw new Error('factory_inspect action "queue" requires a non-empty factory_id');
					}
					if (params.reference !== undefined || params.input_id !== undefined || params.version !== undefined) {
						throw new Error('factory_inspect action "queue" does not accept reference, input_id, or version');
					}
					if (params.open !== undefined && typeof params.open !== "boolean") {
						throw new Error('factory_inspect "open" must be a boolean');
					}
					const { factoryId } = resolveFactoryTarget(params.factory_id);
					const inspection = factory({ action: "inspect", factory_id: factoryId });
					observeFactory(inspection);
					const result = buildQueueView(inspection, params.open === true);
					return response(JSON.stringify(result, null, 2), { result });
				}
				if (params.action === "receipt") {
					if (typeof params.factory_id !== "string" || !params.factory_id.trim()) {
						throw new Error('factory_inspect action "receipt" requires a non-empty factory_id');
					}
					if (params.version !== undefined || params.open !== undefined) throw new Error('factory_inspect action "receipt" does not accept version or open');
					const hasRef = params.reference !== undefined;
					const hasId = params.input_id !== undefined;
					if (hasRef === hasId) {
						throw new Error('factory_inspect action "receipt" requires exactly one of reference or input_id');
					}
					const { factoryId } = resolveFactoryTarget(params.factory_id);
					const result = hasRef
						? factory({ action: "receipt", factory_id: factoryId, reference: params.reference as string })
						: factory({ action: "receipt", factory_id: factoryId, input_id: params.input_id as string });
					if (!result.deleted && result.attempt && factory.canProposeConstraint(factoryId, result.attempt.task_id)) activate("factory_propose_constraint");
					return response(JSON.stringify(result, null, 2), { result });
				}
				throw new Error('factory_inspect action must be "list", "inspect", "receipt", or "queue"');
			} catch (error) { return response(errorMessage(error), {}, true); }
		},
	});

	const ALLOWED_FACTORY_PROPOSE_KEYS = new Set([
		"factory_id", "run_id", "attempt_id", "evidence_ref",
		"proposal_action", "target_constraint_id", "constraint_id",
		"text", "conflicting_ids", "reference",
	]);
	pi.registerTool({
		name: "factory_propose_constraint", label: "Factory Propose Constraint", defaultActive: false,
		description: "Queue a learned-constraint add/retire proposal after a finished factory run with a revision or human intervention. Requires recorded provenance; explicit human review alone may confirm or write .pi/constraints.json.",
		parameters: Type.Object({
			factory_id: Type.String({ minLength: 1, description: "Published factory ID" }),
			run_id: Type.String({ minLength: 1, description: "Finished factory run ID justifying this proposal" }),
			attempt_id: Type.String({ minLength: 1, description: "Specific attempt ID from that run as provenance" }),
			evidence_ref: Type.String({ minLength: 1, description: "Evidence reference tying the proposal to recorded run evidence" }),
			proposal_action: Type.Optional(Type.Union([Type.Literal("add"), Type.Literal("retire")], { description: "Proposal kind: add (default) or retire an existing constraint." })),
			target_constraint_id: Type.Optional(Type.String({ minLength: 1, description: "For retire proposals: existing active constraint ID to propose retiring." })),
			constraint_id: Type.Optional(Type.String({ minLength: 1, description: "For add proposals: optional constraint identifier hint." })),
			text: Type.Optional(Type.String({ minLength: 1, description: "For add proposals: single-sentence learned constraint text (bounded UTF-8, no control characters or prompt-structure headers)." })),
			conflicting_ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Active constraint IDs to highlight during review." })),
			reference: Type.Optional(Type.String({ minLength: 1, description: "Idempotency reference for proposal replay." })),
		}, { additionalProperties: false }),
		async execute(_id, params, _signal, _update, ctx) {
			try {
				if (inAgentSession()) {
					throw new Error("factory_propose_constraint cannot run from a Bootstrap worker session");
				}
				assertFactoryStoreConfigured();
				if (!isRecord(params)) throw new Error("factory_propose_constraint requires an object parameter");
				for (const key of Object.keys(params)) {
					if (!ALLOWED_FACTORY_PROPOSE_KEYS.has(key)) throw new Error(`factory_propose_constraint does not accept parameter "${key}"`);
				}
				const factoryId = validateFactoryToken(params.factory_id as string, "factory_id");
				const capturedBinding = currentBinding(ctx);
				const authority = ensureAuthority(ctx);
				const result = factory({
					action: "propose_constraint",
					factory_id: factoryId,
					authority,
					assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
					...(params.proposal_action !== undefined ? { proposal_action: params.proposal_action as "add" | "retire" } : {}),
					...(params.target_constraint_id !== undefined ? { target_constraint_id: params.target_constraint_id as string } : {}),
					...(params.constraint_id !== undefined ? { constraint_id: params.constraint_id as string } : {}),
					...(params.text !== undefined ? { text: params.text as string } : {}),
					run_id: params.run_id as string,
					attempt_id: params.attempt_id as string,
					evidence_ref: params.evidence_ref as string,
					...(params.conflicting_ids !== undefined ? { conflicting_ids: params.conflicting_ids as string[] } : {}),
					...(params.reference !== undefined ? { reference: params.reference as string } : {}),
				});
				return response(JSON.stringify(result, null, 2), result);
			} catch (error) { return response(errorMessage(error), {}, true); }
		},
	});

	const assertNotDeleted = (factoryId: string) => {
		assertFactoryStoreNotDeletedIgnoringHotJournal(factoryStore, factoryId);
	};

	const assertDaemonManagesFactory = (factoryId: string, factoryName: string, authority: ManagerAuthority, action: string) => {
		if (!daemonMode) return;
		try {
			factory({ action: "verify_manager", factory_id: factoryId, authority, subject: action });
		} catch (error) {
			const msg = errorMessage(error);
			if (/is unmanaged; explicitly resume management with \/factory resume /i.test(msg)) {
				throw new Error(
					`Factory "${factoryName}" (${factoryId}) is not managed by this daemon. Hand it to the daemon with \`pi-factory add ${factoryId}\` first, or run \`/factory ${action} ${factoryId}\` in an interactive Pi session.`,
				);
			}
			if (/management authority mismatch/i.test(msg)) {
				let conflict: ReturnType<typeof inspectAddManagerConflict> | undefined;
				try {
					conflict = inspectAddManagerConflict(factoryStore, factoryId, authority);
				} catch {
					throw error;
				}
				if (conflict?.kind === "live") {
					throw new Error(
						`Factory "${factoryName}" (${factoryId}) is managed by a live Pi session (PID ${conflict.pid}, incarnation ${conflict.incarnation_id}), not this daemon. Close or hand back that session and run \`pi-factory add ${factoryId}\`, or run \`/factory ${action} ${factoryId}\` in that session.`,
					);
				}
				if (conflict?.kind === "dead") {
					throw new Error(
						`Factory "${factoryName}" (${factoryId}) has a dead prior manager (PID ${conflict.pid}, incarnation ${conflict.incarnation_id}) and is not managed by this daemon. Run \`pi-factory add ${factoryId}\` to take it over into the daemon, or run \`/factory takeover ${factoryId}\` in an interactive Pi session.`,
					);
				}
				if (conflict?.kind === "unknown") {
					const prefix = `Cannot add factory "${factoryName}" (${factoryId}): `;
					const detail = conflict.message.startsWith(prefix) ? conflict.message.slice(prefix.length) : conflict.message;
					throw new Error(
						`Cannot ${action} factory "${factoryName}" (${factoryId}): ${detail}. Check whether prior manager PID ${conflict.pid} (incarnation ${conflict.incarnation_id}) is still running; if it exited, run \`pi-factory add ${factoryId}\` (or \`/factory takeover ${factoryId}\` in an interactive Pi session), otherwise run \`/factory ${action} ${factoryId}\` in that session.`,
					);
				}
				throw new Error(
					`${msg} (this daemon does not manage it). Close or hand back the managing Pi session and run \`pi-factory add ${factoryId}\`, or run \`/factory ${action} ${factoryId}\` in that session.`,
				);
			}
			throw error;
		}
	};

	/** Shared preamble of the manager commands that act on a factory's current run: usage, worker-session and UI guards, then binding and authority. */
	const beginManagerCommand = (ctx: any, rest: string[], opts: { usage: string; args: number | [number, number]; subject: string; needsUi: boolean; allowDeleted?: boolean }) => {
		const [min, max] = Array.isArray(opts.args) ? opts.args : [opts.args, opts.args];
		if (rest.length < min || rest.length > max) throw new Error(`Usage: ${opts.usage}`);
		if (inAgentSession()) throw new Error(`Factory ${opts.subject} cannot run from a Bootstrap worker session`);
		if (opts.needsUi && !ctx.hasUI) throw new Error(`Factory ${opts.subject} requires an interactive Pi session with a UI`);
		const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
		if (!opts.allowDeleted) assertNotDeleted(factoryId);
		return { factoryId, factoryName, capturedBinding: currentBinding(ctx), authority: ensureAuthority(ctx) };
	};

	/** Live presentation only. Inspection, receipts and run records remain the source of truth. */
	type FactoryWatch = {
		ctx: ExtensionContext;
		authority: ManagerAuthority;
		scheduler: ReturnType<typeof createFactoryQueueScheduler>;
		alerts: Set<string>;
		name?: string;
		checkoutPath?: string;
		retirementDiagnosticKey?: string;
		status?: string;
		error?: { message: string; phase: DaemonAdvanceErrorPhase; recordedAttempt: boolean };
		heldRun?: DaemonHeldRun;
	};
	let daemonRunLog: DaemonRunLogStore | undefined;
	const getDaemonRunLog = (): DaemonRunLogStore => {
		if (!daemonRunLog) {
			daemonRunLog = createDaemonRunLogStore(factoryStore, msg => {
				process.stderr.write(`[${managerLogTag}] [warning] ${msg}\n`);
			}, { persist: !runManagerMode });
		}
		return daemonRunLog;
	};
	const formatRetirementDiagnostics = (diagnostics: ReadonlyArray<{ task_id: string; reason: string }>) =>
		diagnostics.map(d => `${d.task_id}: ${d.reason}`).join("; ");
	const reportRetirementDiagnostics = (watch: FactoryWatch, factoryId: string, diagnostics: ReadonlyArray<{ task_id: string; reason: string }> | undefined) => {
		if (watchedFactories.get(factoryId) !== watch) return;
		if (!diagnostics?.length) {
			watch.retirementDiagnosticKey = undefined;
			return;
		}
		const message = formatRetirementDiagnostics(diagnostics);
		if (watch.retirementDiagnosticKey === message) return;
		watch.retirementDiagnosticKey = message;
		watch.ctx.ui.notify(`Factory ${factoryId}: checkout-hold / retirement diagnostics: ${message}.`, "warning");
	};
	const watchedFactories = new Map<string, FactoryWatch>();
	let alertTimer: ReturnType<typeof setInterval> | undefined;
	const statusKey = (factoryId: string) => `factory-${factoryId}`;
	const daemonBlockedPaths = (checkoutPath?: string): string[] => {
		const { env, home } = service.getEnvironment();
		const coordPath = service.defaultCoordinationPath();
		const base = [
			factoryStore,
			dirname(factoryStore),
			coordPath,
			dirname(coordPath),
			service.store.indexRoot,
			homedir(),
			tmpdir(),
			...(env.HOME ? [env.HOME] : []),
			...(home ? [home] : []),
		];
		return checkoutPath ? [...base, checkoutPath] : base;
	};
	const buildDaemonHeldRun = (view: Inspection): DaemonHeldRun | undefined =>
		classifyDaemonHeldRun(view, daemonBlockedPaths(view.definition?.project_cwd));
	const refreshWatchHeldRun = (factoryId: string, view: Inspection) => {
		const watch = watchedFactories.get(factoryId);
		if (!watch) return;
		watch.heldRun = buildDaemonHeldRun(view);
	};
	const unwatchFactory = (factoryId: string, watch = watchedFactories.get(factoryId)) => {
		if (!watch) return;
		watch.heldRun = undefined;
		watchedFactories.delete(factoryId);
		watch.ctx.ui.setStatus?.(statusKey(factoryId), undefined);
	};
	const showFactory = (watch: FactoryWatch, factoryId: string, view: Inspection) => {
		if (watchedFactories.get(factoryId) !== watch) return;
		if (view.deleted) {
			unwatchFactory(factoryId, watch);
			return;
		}
		watch.name = view.factory.name;
		if (view.definition?.project_cwd) watch.checkoutPath = view.definition.project_cwd;
		watch.heldRun = buildDaemonHeldRun(view);
		const head = view.head_status;
		const blocker = head.without_control_fence ?? head;
		const hold = view.capacity.blocking_hold;
		const active = view.attempts.find(item => !item.historical && item.attempt_id === hold?.attempt_id);
		const management = view.control_error ? "control uncertain" : view.stopped ? "stopped" : view.factory.management;
		const headState = head.eligible ? "ready" : head.without_control_fence && blocker.input_id && !blocker.eligible
			? `${head.blocking_kind}/${blocker.blocking_kind}` : head.blocking_kind;
		const alerts = new Set<string>();
		const attemptById = new Map(view.attempts.map(item => [item.attempt_id, item]));
		const queueByInputId = new Map(view.queue.map(entry => [entry.input_id, entry]));
		const runLog = daemonMode ? getDaemonRunLog() : undefined;
		if (runLog) {
			const { lines, alreadyLoggedEndedIds } = planDaemonRunLogLines(view, factoryId, active, runLog, queueByInputId);
			for (const attemptId of alreadyLoggedEndedIds) {
				runLog.recordEnded(factoryId, attemptId);
			}
			for (const planned of lines) {
				// Write before recording durably so a crash between the two repeats rather than loses the line.
				watch.ctx.ui.notify(planned.message, planned.level);
				if (planned.kind === "ended") {
					runLog.recordEnded(factoryId, planned.attemptId);
					if (planned.outcomeLabel === "needs you") {
						runLog.recordNeedsYou(factoryId, planned.attemptId);
					}
				} else {
					runLog.recordNeedsYou(factoryId, planned.attemptId);
				}
			}
		}
		for (const item of view.requests ?? []) {
			if (item.can_respond) alerts.add(`${item.exhaustion ? "Revision escalation" : `${item.node_id} is waiting for your direction`}: ${item.question} (answer with /factory respond ${factoryId} ${item.request_id})`);
			else if (item.can_redeliver) alerts.add(`Response recorded for ${item.request_id}, awaiting consumption. To resend only the wake-up: /factory wake ${factoryId} ${item.request_id}`);
			else if (item.reconciliation === "uncertain") alerts.add(`Direction request ${item.request_id} needs inspection: ${item.recovery_reason}`);
		}
		for (const item of view.attention ?? []) {
			if (item.kind === "constraint_proposal") {
				alerts.add(`${item.proposal_id ? `Constraint proposal ${item.proposal_id}` : "Constraint proposals"}: ${item.reason}`);
			} else if (item.kind === "pending_restart") {
				alerts.add(`Pending restart${item.task_id ? ` (from ${item.task_id})` : ""}: ${item.reason}`);
			} else if (item.kind === "restart_exhausted") {
				alerts.add(`Restart limit used up${item.task_id ? ` (${item.task_id})` : ""}: ${item.reason}`);
			} else if (item.kind === "restart_skipped") {
				const reason = item.reason.replace(/^Restart skipped:\s*/i, "");
				alerts.add(`Restart skipped${item.task_id ? ` (${item.task_id})` : ""}: ${reason}`);
			} else if (item.kind !== "intervention") {
				const attempt = item.attempt_id !== undefined ? attemptById.get(item.attempt_id) : undefined;
				const { isNeedsYou, suppress } = runLog
					? classifyRunAttentionForDaemon(item, attempt, view.uncertainty.length, factoryId, runLog)
					: { isNeedsYou: false, suppress: false };
				if (suppress) continue;
				const label = isNeedsYou
					? "Needs you"
					: item.kind === "failed_run"
						? "Failed run"
						: item.kind === "report_notice"
							? "Report notice"
							: "Uncertain evidence";
				alerts.add(`${label}${item.task_id ? ` ${item.task_id}` : ""}: ${item.reason}`);
			}
		}
		if (blocker.input_id && !blocker.eligible && (blocker.blocking_kind !== "factory_held" || view.attempts.some(item => item.retry_eligibility?.eligible))) {
			alerts.add(`FIFO head ${blocker.reference} (${blocker.input_id}, bound ${blocker.bound_version}) is blocked: ${blocker.reason}`);
		}
		for (const alert of alerts) {
			if (!watch.alerts.has(alert)) watch.ctx.ui.notify(`Factory ${factoryId}: ${alert}`, "warning");
		}
		watch.alerts = alerts;
		const activeRollbacks = active?.node_counts?.reduce((sum, item) => sum + item.rollbacks, 0);
		watch.status = [
			`${view.factory.name}: ${management} ${view.current_error ? "version uncertain" : view.factory.current_version}`,
			`queue ${view.capacity.queue_used}`,
			head.input_id ? `head ${head.reference}@${head.bound_version} ${headState}` : headState,
			active ? `run ${active.task_id}@${active.bound_version}` : undefined,
			activeRollbacks !== undefined && activeRollbacks > 0 ? `${activeRollbacks} rollback${activeRollbacks === 1 ? "" : "s"}` : undefined,
			alerts.size ? `${alerts.size} attention` : undefined,
		].filter(Boolean).join(" · ");
		if (!watch.error) watch.ctx.ui.setStatus?.(statusKey(factoryId), watch.status);
	};
	const pollFactories = () => {
		for (const [factoryId, watch] of watchedFactories) {
			try {
				if (readFactoryDeletion(factoryStore, factoryId)?.deletion) {
					unwatchFactory(factoryId, watch);
					continue;
				}
				factory({ action: "verify_manager", factory_id: factoryId, authority: watch.authority });
			} catch (error) {
				unwatchFactory(factoryId, watch);
				watch.ctx.ui.notify(`Factory ${factoryId}: management watch ended: ${errorMessage(error)}`, "warning");
				continue;
			}
			void watch.scheduler.advance().then(() => {
				if (watchedFactories.get(factoryId) !== watch || !watch.error) return;
				watch.error = undefined;
				watch.ctx.ui.setStatus?.(statusKey(factoryId), watch.status);
				try {
					refreshWatchHeldRun(factoryId, factory({ action: "inspect", factory_id: factoryId }));
				} catch { /* next poll pass will refresh held_run */ }
			}, () => { /* handled via scheduler onAdvanceError */ });
		}
	};
	const watchRequests = (ctx: ExtensionContext, factoryId: string, authority: ManagerAuthority) => {
		const effectiveCtx = daemonMode && daemonWatchCtx ? daemonWatchCtx : ctx;
		const existing = watchedFactories.get(factoryId);
		if (existing?.authority === authority) {
			// Preserve in-flight coalescing for the same authority, but never replace the daemon watcher's context.
			existing.ctx = effectiveCtx;
		} else {
			const binding = currentBinding(effectiveCtx);
			const assertAuthority = () => assertLiveAuthority(watch.ctx, authority, binding);
			const { env, home } = service.getEnvironment();
			const scheduler = createFactoryQueueScheduler({
				factory, factoryId, authority, assertAuthority,
				assertAuthorityAndTrust: projectCwd => {
					assertAuthority();
					assertProjectTrusted(watch.ctx, piAgentDir(env, home), projectCwd);
				},
				onInspection: view => showFactory(watch, factoryId, view),
				onRetirementDiagnostics: diagnostics => reportRetirementDiagnostics(watch, factoryId, diagnostics),
				onAdvanceError: (error, { phase, recordedAttempt }) => {
					if (watchedFactories.get(factoryId) !== watch) return;
					const message = errorMessage(error);
					if (watch.error?.message !== message) watch.ctx.ui.notify(`Factory ${factoryId}: automatic advance failed: ${message} (see /factory inspect ${factoryId})`, "error");
					watch.error = { message, phase, recordedAttempt };
					watch.ctx.ui.setStatus?.(statusKey(factoryId), `${watch.status ?? `Factory ${factoryId}`} · automatic advance failed`);
				},
				onLaunch: async launched => {
					if (watchedFactories.get(factoryId) !== watch) return;
					if (launched.restart) {
						const r = launched.restart;
						watch.ctx.ui.notify(`Factory ${factoryId} launched restart ${r.restart_seq}/${r.max_restarts} (${r.remaining_restarts} remaining) for FIFO input ${launched.input_id} as run ${launched.task_id} (bound ${launched.bound_version}; trigger: ${r.trigger}, from ${r.from_attempt_id}: ${r.reason}).`, "info");
					} else {
						watch.ctx.ui.notify(`Factory ${factoryId} launched FIFO input ${launched.input_id} as run ${launched.task_id} (bound ${launched.bound_version}).`, "info");
					}
					if (launched.retirement_diagnostics?.length) {
						reportRetirementDiagnostics(watch, factoryId, launched.retirement_diagnostics);
					}
					if (!daemonMode) {
						try { await graphs.attach(launched.task_id, watch.ctx, service.status(launched.task_id, watch.ctx.cwd), { pruneFinished: true }); } catch { /* launch was durably committed */ }
					}
				},
			});
			const watch: FactoryWatch = { ctx: effectiveCtx, authority, scheduler, alerts: new Set() };
			watchedFactories.set(factoryId, watch);
		}
		pollFactories();
		if (!alertTimer) { alertTimer = setInterval(pollFactories, 3000); alertTimer.unref?.(); }
	};
	const stopWatchingRequests = () => {
		if (alertTimer) clearInterval(alertTimer);
		alertTimer = undefined;
		for (const [factoryId, watch] of watchedFactories) watch.ctx.ui.setStatus?.(statusKey(factoryId), undefined);
		watchedFactories.clear();
	};

	const COMPLETION_CACHE_TTL_MS = 2000;
	let completionCache: { expiresAt: number; entries: Array<{ factory_id: string; name: string; current_version?: string; management?: string; deleted?: boolean }>; fallback?: boolean } | undefined;
	const discardInputCompletionCache = new Map<string, { expiresAt: number; entries: RemovableInputEntry[] }>();
	const invalidateCompletionCache = () => {
		completionCache = undefined;
		discardInputCompletionCache.clear();
	};

	type FactoryCommandOptions = { watchCtx?: ExtensionContext; controlRequest?: DaemonRequest };
	const controlText = (req: DaemonRequest, key: string): string | undefined => {
		const value = req.answers?.[key];
		if (value === undefined) return undefined;
		if (typeof value !== "string") throw new Error(`Control request ${key} must be text`);
		return value;
	};
	const requireControlText = (req: DaemonRequest, key: string): string => {
		const value = controlText(req, key);
		if (!value?.trim()) throw new Error(`Control request requires non-empty ${key} text`);
		return value;
	};
	const executeFactoryCommand = async (tokens: string[], ctx: ExtensionContext, options: FactoryCommandOptions = {}): Promise<unknown> => {
		assertFactoryStoreConfigured();
		const [action, ...rest] = tokens;
		if (!action || action === "list") {
			if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--all")) {
				throw new Error("Usage: /factory [list [--all]]");
			}
			const all = rest[0] === "--all";
			const result = factory(all ? { action: "list", all: true } : { action: "list" });
			ctx.ui.notify(JSON.stringify(result, null, 2), "info");
			return result;
		}
		if (action === "inspect") {
			if (rest.length < 1 || rest.length > 2 || (rest[1] !== undefined && !VERSION_PATTERN.test(rest[1]))) throw new Error("Usage: /factory inspect <factory> [version, for example v1]");
			const { factoryId } = resolveFactoryTarget(rest[0]);
			const result = factory({ action: "inspect", factory_id: factoryId, assessCheckout: true, ...(rest[1] !== undefined ? { version: rest[1] } : {}) });
			ctx.ui.notify(JSON.stringify(result, null, 2), "info");
			return result;
		}
		if (action === "apply") {
			const req = options.controlRequest;
			if (!daemonMode || !req) throw new Error("Use pi-factory apply <file> to apply a Factory file through the daemon");
			if (inAgentSession()) throw new Error("Factory publication cannot run from a Bootstrap worker session");
			const force = rest[1] === "--force";
			if (rest.length !== (force ? 2 : 1) || !isAbsolute(rest[0])) throw new Error("Apply requires one absolute Factory file path and optional --force");
			const file = readFactoryFile(rest[0]);
			const { env, home } = service.getEnvironment();
			const checkout = file.draft.project_cwd;
			let canonicalCheckout: string;
			try { canonicalCheckout = realpathSync(checkout); }
			catch (error) { throw new Error(`draft.project_cwd: ${errorMessage(error)}`); }
			assertProjectTrusted(ctx, piAgentDir(env, home), canonicalCheckout, "Factory apply");
			const capturedBinding = currentBinding(ctx);
			const authority = ensureAuthority(ctx);
			const result = applyFactory({ path: factoryStore, bootstrap: service }, {
				...file,
				force,
				enrollOnCreate: !runManagerMode,
				draft: { ...file.draft, project_cwd: canonicalCheckout },
				authority,
				assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
				assertConfirmed: facts => {
					const title = facts.currentVersion ? "Update factory from file?" : "Create factory from file?";
					const target = facts.factoryId ? `${facts.name} (${facts.factoryId})` : facts.name;
					const message = `Factory: ${target}\nCheckout: ${JSON.stringify(facts.checkout)}\nCurrent version: ${facts.currentVersion ?? "none"}\nNext version: ${facts.nextVersion}`
						+ (force && facts.currentVersion ? "\nWarning: --force will replace any manual tuning with the resolved file definition." : "");
					const digest = confirmationDigest({ title, message, kind: JSON.stringify(["apply", facts, force]) });
					if (req.confirmed !== true || req.confirmation_digest !== digest) {
						throw new ConfirmationRequiredError({ title, message, digest });
					}
				},
			});
			if (!runManagerMode && result.action === "create") watchRequests(options.watchCtx ?? ctx, result.factory.factory_id, authority);
			return result;
		}
		if (action === "add") {
			if (options.controlRequest && rest.length === 0) {
				if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
				const authority = ensureAuthority(ctx);
				const factories: FactoryChoiceItem[] = [];
				for (const item of factory({ action: "list" })) {
					if (item.deleted) continue;
					try {
						const view = factory({ action: "inspect", factory_id: item.factory_id });
						if (view.factory.management === "managed") {
							const conflict = inspectAddManagerConflict(factoryStore, item.factory_id, authority);
							if (!conflict || conflict.kind !== "dead") continue;
							factories.push({
								factory_id: item.factory_id,
								factory_name: view.factory.name,
								detail: `dead manager (PID ${conflict.pid})${view.capacity.queue_used > 0 ? `, ${view.capacity.queue_used} queued` : ""}`,
							});
						} else {
							factories.push({
								factory_id: item.factory_id,
								factory_name: view.factory.name,
								detail: `unmanaged${view.stopped ? ", stopped" : ""}${view.capacity.queue_used > 0 ? `, ${view.capacity.queue_used} queued` : ""}`,
							});
						}
					} catch { /* skip unreadable */ }
				}
				const payload: FactoryChoices = {
					factories,
					empty_message: "No unmanaged factories available to add to the daemon.",
				};
				return payload;
			}
			if (rest.length !== 1) throw new Error("Usage: /factory add <factory>");
			if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
			const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
			assertNotDeleted(factoryId);
			if (!daemonMode) throw new Error("Adding a factory to the daemon requires running inside the factory daemon; use `pi-factory add <factory>`");
			if (!ctx.hasUI) throw new Error("Factory add requires a UI or daemon control confirmation");
			const view = factory({ action: "inspect", factory_id: factoryId });
			const { env, home } = service.getEnvironment();
			assertProjectTrusted(ctx, piAgentDir(env, home), view.definition?.project_cwd, "Factory add");
			const capturedBinding = currentBinding(ctx);
			const authority = ensureAuthority(ctx);
			let confirmedDeadIncarnationId: string | undefined;
			let managerNote = "";
			if (view.factory.management === "managed") {
				const conflict = inspectAddManagerConflict(factoryStore, factoryId, authority);
				if (conflict) {
					if (conflict.kind !== "dead") throw new Error(conflict.message);
					confirmedDeadIncarnationId = conflict.incarnation_id;
					managerNote = `This replaces the dead previous manager (PID ${conflict.pid}, incarnation ${conflict.incarnation_id}) and reconciles any proven non-release attempts. `;
				}
			}
			const checkout = view.definition?.project_cwd ?? "unknown";
			const queuedCount = view.capacity.queue_used;
			const stopNote = view.stopped
				? "This factory is currently stopped and will remain stopped after being added."
				: queuedCount > 0
					? `The daemon will begin launching the ${queuedCount} queued input${queuedCount === 1 ? "" : "s"} automatically.`
					: "The factory is active; the daemon will launch queued inputs automatically when submitted.";
			const confirmed = await ctx.ui.confirm(
				"Add factory to daemon?",
				`Add ${factoryName} (${factoryId}) at ${view.factory.current_version} (checkout ${checkout}) to daemon management. ${managerNote}${stopNote}`,
			);
			if (!confirmed) return undefined;
			assertLiveAuthority(ctx, authority, capturedBinding);
			const added = factory({
				action: "add",
				factory_id: factoryId,
				authority,
				...(confirmedDeadIncarnationId ? { confirmed_manager_incarnation_id: confirmedDeadIncarnationId } : {}),
			});
			clearDaemonTakeoverFailure(factoryId);
			watchRequests(options.watchCtx ?? ctx, factoryId, authority);
			ctx.ui.notify(JSON.stringify(added, null, 2), "info");
			return added;
		}
		if (action === "remove") {
			if (options.controlRequest && rest.length === 0) {
				if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
				const authority = ensureAuthority(ctx);
				const factories: FactoryChoiceItem[] = [];
				for (const item of factory({ action: "list" })) {
					if (item.deleted) continue;
					try {
						assertDaemonManagesFactory(item.factory_id, item.name, authority, "remove");
						const view = factory({ action: "inspect", factory_id: item.factory_id });
						factories.push({
							factory_id: item.factory_id,
							factory_name: view.factory.name,
							detail: `${view.stopped ? "stopped" : "active"}${view.capacity.queue_used > 0 ? `, ${view.capacity.queue_used} queued` : ""}`,
						});
					} catch { /* not managed by this daemon */ }
				}
				const payload: FactoryChoices = {
					factories,
					empty_message: "No daemon-managed factories available to remove.",
				};
				return payload;
			}
			if (rest.length !== 1) throw new Error("Usage: /factory remove <factory>");
			if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
			const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
			assertNotDeleted(factoryId);
			if (!daemonMode) throw new Error("Removing a factory from daemon management requires running inside the factory daemon; use `pi-factory remove <factory>`");
			if (!ctx.hasUI) throw new Error("Factory remove requires a UI or daemon control confirmation");
			const capturedBinding = currentBinding(ctx);
			const authority = ensureAuthority(ctx);
			factory({ action: "verify_manager", factory_id: factoryId, authority });
			const view = factory({ action: "inspect", factory_id: factoryId });
			const checkout = view.definition?.project_cwd ?? "unknown";
			const queuedCount = view.capacity.queue_used;
			const hold = view.capacity.blocking_hold;
			const holdNote = hold
				? `Active capacity hold for ${hold.task_id} (input ${hold.input_id}, state ${hold.state}) will stay held so the next manager can settle it. `
				: "No active capacity hold. ";
			const stopNote = view.stopped
				? "This factory is currently stopped and will remain stopped. "
				: "";
			const confirmed = await ctx.ui.confirm(
				"Remove factory from daemon?",
				`Remove ${factoryName} (${factoryId}) at ${view.factory.current_version} (checkout ${checkout}) from daemon management. ${queuedCount} queued input${queuedCount === 1 ? "" : "s"} will be preserved. ${holdNote}${stopNote}Nothing is deleted. The daemon will stop scheduling this factory and will not take it back after a restart; a Pi session can run /factory resume ${factoryId} to manage it again.`,
			);
			if (!confirmed) return undefined;
			assertLiveAuthority(ctx, authority, capturedBinding);
			const removed = factory({
				action: "release",
				factory_id: factoryId,
				authority,
				remove_daemon_member: true,
			});
			clearDaemonTakeoverFailure(factoryId);
			unwatchFactory(factoryId);
			ctx.ui.notify(JSON.stringify(removed, null, 2), "info");
			return removed;
		}
		if (daemonMode && !runManagerMode && action === "submit_run") {
			const [target, reference] = rest;
			const req = options.controlRequest;
			if (!req || rest.length !== 2 || !reference?.trim()) throw new Error("A run needs a factory and reference over the daemon control socket");
			if (req.answers?.manager_pid !== process.pid) throw new Error("The selected Factory daemon changed before admission");
			const brief = requireControlText(req, "brief");
			const { factoryId } = resolveFactoryTarget(target);
			const binding = currentBinding(ctx);
			const authority = ensureAuthority(ctx);
			assertLiveAuthority(ctx, authority, binding);
			factory({ action: "verify_manager", factory_id: factoryId, authority });
			const view = factory({ action: "inspect", factory_id: factoryId });
			if (view.deleted || view.stopped) throw new Error(`Cannot run factory ${factoryId}: the factory is ${view.deleted ? "deleted" : "stopped"}.`);
			const { env, home } = service.getEnvironment();
			assertProjectTrusted(ctx, piAgentDir(env, home), view.definition?.project_cwd, "Factory run");
			return factory({ action: "submit", factory_id: factoryId, reference, brief, authority });
		}
		if (runManagerMode && action === "start_run") {
			const [target, reference] = rest;
			const req = options.controlRequest;
			if (!req) throw new Error("A run starts only over the private manager's control socket");
			const brief = requireControlText(req, "brief");
			const { factoryId } = resolveFactoryTarget(target);
			const authority = ensureAuthority(ctx);
			const takeover = req.answers?.takeover === true;
			const expected_version = req.answers?.expected_version === undefined ? undefined : requireControlText(req, "expected_version");
			const assertStillRunnable = () => {
				const view = factory({ action: "inspect", factory_id: factoryId });
				const conflict = inspectAddManagerConflict(factoryStore, factoryId, authority);
				assertRunnable(view, reference, conflict, takeover);
				return { view, conflict };
			};
			const { view, conflict } = assertStillRunnable();
			const { env, home } = service.getEnvironment();
			assertProjectTrusted(ctx, piAgentDir(env, home), view.definition?.project_cwd, "Factory run");
			// Both keep the stop fence, and both refuse if another process has claimed the factory meanwhile.
			if (conflict?.kind === "dead") factory({ action: "takeover", factory_id: factoryId, authority, confirmed_manager_incarnation_id: conflict.incarnation_id });
			else factory({ action: "resume", factory_id: factoryId, authority, keep_stop_fence: true });
			try {
				// The claim is exclusive, so what is still true here stays true until the input is accepted.
				assertStillRunnable();
				writeRunMarker(factoryStore, factoryId);
				const receipt = factory({ action: "submit", factory_id: factoryId, reference, brief, authority, expected_version });
				// Watch only once the input is accepted, so that a refused run launches nothing.
				watchRequests(options.watchCtx ?? ctx, factoryId, authority);
				return receipt;
			} catch (error) {
				factory({ action: "release", factory_id: factoryId, authority });
				removeRunMarker(factoryStore, factoryId);
				throw error;
			}
		}
		if ((daemonMode || runManagerMode) && action === "cancel_input") {
			const [target, inputId] = rest;
			if (!options.controlRequest || rest.length !== 2 || !inputId) throw new Error("Cancellation needs an input ID over the control socket");
			if (!runManagerMode && options.controlRequest.answers?.manager_pid !== process.pid) throw new Error("The selected Factory daemon changed before cancellation");
			const { factoryId } = resolveFactoryTarget(target);
			const binding = currentBinding(ctx);
			const authority = ensureAuthority(ctx);
			const assertAuthority = () => assertLiveAuthority(ctx, authority, binding);
			assertAuthority();
			factory({ action: "verify_manager", factory_id: factoryId, authority });
			const view = factory({ action: "inspect", factory_id: factoryId });
			const entry = listRemovableInputs(view).find(item => item.input_id === inputId);
			// The operator's Ctrl-C is the confirmation, of a cancellation and of a discard alike.
			const confirm = async () => true;
			if (entry?.kind === "running_input") {
				await factory({ action: "cancel_run", factory_id: factoryId, input_id: inputId, attempt_id: entry.attempt_id!, task_id: entry.task_id!, authority, assertAuthority, confirm });
				return { cancelled: "run" };
			}
			if (entry) {
				await factory({ action: "discard", factory_id: factoryId, input_id: inputId, authority, assertAuthority, confirm });
				return { cancelled: "input" };
			}
			if (view.queue.some(item => item.input_id === inputId && !isInputFinal(item))) throw new Error("its launch is still starting");
			return { cancelled: "nothing" };
		}
		if (runManagerMode && action === "finish_run") {
			const { factoryId } = resolveFactoryTarget(rest[0]);
			const authority = ensureAuthority(ctx);
			// A `run` that is leaving asks again while the passes below are in flight, and does not wait for them.
			const leaving = options.controlRequest?.answers?.leaving === true;
			const watch = watchedFactories.get(factoryId);
			if (!leaving) {
				try {
					if (watch && factory({ action: "inspect", factory_id: factoryId }).queue.every(isInputFinal)) {
						// Finish any pass in flight, then one more, so that what the ended run left is closed before handing back.
						for (let pass = 0; pass < 2; pass++) await watch.scheduler.advance().catch(() => { /* reported by the watcher */ });
						if (watchedFactories.get(factoryId) !== watch) return;
					}
				} catch (error) {
					ctx.ui.notify(`Factory ${factoryId}: closing passes skipped: ${errorMessage(error)}`, "warning");
				}
			}
			unwatchFactory(factoryId);
			// Let a launch or settlement in flight, which has its own timeouts, record its evidence under this authority.
			if (!leaving) await watch?.scheduler.idle();
			try {
				factory({ action: "release", factory_id: factoryId, authority });
			} catch (error) {
				// The request this one replaces may have released it just before.
				if (factory({ action: "inspect", factory_id: factoryId }).factory.management !== "unmanaged") throw error;
			}
			removeRunMarker(factoryStore, factoryId);
			return;
		}
		return executeLegacyFactoryCommand(tokens, ctx, options);
	};

	const createControlRequestContext = (
		req: DaemonRequest,
		baseCtx: ExtensionContext,
		messages: FactoryCommandMessage[],
	): ExtensionContext => {
		const ui: ExtensionContext["ui"] = {
			...baseCtx.ui,
			notify(message: string, level: "info" | "warning" | "error" = "info") {
				messages.push({ level, text: String(message) });
			},
			setStatus() { /* daemon control requests never mutate interactive status lines */ },
			async confirm(title: string, message: string): Promise<boolean> {
				const kind = req.action === "clear" || req.action === "respond"
					? JSON.stringify([req.action, req.args, req.answers]) : undefined;
				const digest = confirmationDigest({ title, message, kind });
				if (req.confirmed === true && req.confirmation_digest === digest) {
					return true;
				}
				throw new ConfirmationRequiredError({ title, message, digest });
			},
			async input(): Promise<string | undefined> {
				throw new Error("Interactive input is not supported in this daemon request");
			},
			async select(): Promise<string | undefined> {
				throw new Error("Interactive selection is not supported in this daemon request");
			},
			async editor(): Promise<string | undefined> {
				if (req.answers && Object.hasOwn(req.answers, "brief")) {
					if (typeof req.answers.brief !== "string") {
						throw new Error("Control request brief must be a string");
					}
					return req.answers.brief;
				}
				throw new Error("Interactive editor is not supported in this daemon request");
			},
		};
		return {
			...baseCtx,
			cwd: baseCtx.cwd,
			mode: "rpc",
			hasUI: true,
			isProjectTrusted: () => (typeof baseCtx.isProjectTrusted === "function" ? baseCtx.isProjectTrusted() : false),
			sessionManager: baseCtx.sessionManager,
			ui,
		};
	};

	const createDaemonWatchContext = (baseCtx: ExtensionContext): ExtensionContext => ({
		...baseCtx,
		cwd: baseCtx.cwd,
		hasUI: false,
		isProjectTrusted: () => (typeof baseCtx.isProjectTrusted === "function" ? baseCtx.isProjectTrusted() : false),
		sessionManager: baseCtx.sessionManager,
		ui: {
			...baseCtx.ui,
			notify(message: string, level: "info" | "warning" | "error" = "info") {
				process.stderr.write(`[${managerLogTag}] [${level}] ${message}\n`);
			},
			setStatus() { /* no interactive status bar in daemon mode */ },
			async confirm() { throw new Error("Daemon watcher cannot prompt for confirmation"); },
			async input() { throw new Error("Daemon watcher cannot prompt for input"); },
			async select() { throw new Error("Daemon watcher cannot prompt for selection"); },
			async editor() { throw new Error("Daemon watcher cannot open an editor"); },
		},
	});

	const resumeDaemonMembers = async (ctx: ExtensionContext): Promise<void> => {
		const { env, home } = service.getEnvironment();
		let listed: ReturnType<typeof listDaemonMembersForTakeover>;
		try {
			listed = listDaemonMembersForTakeover(factoryStore);
		} catch (error) {
			recordDaemonTakeoverFailure({ reason: `Cannot read daemon member list: ${errorMessage(error)}` });
			return;
		}
		for (const corrupt of listed.corrupt) {
			recordDaemonTakeoverFailure({
				...(corrupt.factory_id ? { factory_id: corrupt.factory_id } : {}),
				...(corrupt.factory_name ? { factory_name: corrupt.factory_name } : {}),
				reason: corrupt.error,
			});
		}
		for (let i = 0; i < listed.members.length; i++) {
			if (sessionShutDown) break;
			if (i > 0) {
				// Yield between factories so incoming ping probes do not stall behind synchronous SQLite work.
				await new Promise<void>(resolveYield => setImmediate(resolveYield));
				if (sessionShutDown) break;
			}
			const member = listed.members[i]!;
			const factoryId = member.factory_id;
			let factoryName = member.factory_name;
			try {
				const view = factory({ action: "inspect", factory_id: factoryId });
				factoryName = view.factory.name;
				if (view.deleted) continue;
				assertProjectTrusted(ctx, piAgentDir(env, home), view.definition?.project_cwd, "Factory daemon takeover");
				const authority = ensureAuthority(ctx);
				let confirmedDeadIncarnationId: string | undefined;
				if (view.factory.management === "managed") {
					const conflict = inspectAddManagerConflict(factoryStore, factoryId, authority);
					if (conflict) {
						if (conflict.kind !== "dead") throw new Error(conflict.message);
						confirmedDeadIncarnationId = conflict.incarnation_id;
					}
				}
				if (sessionShutDown) break;
				const added = factory({
					action: "add",
					factory_id: factoryId,
					authority,
					...(confirmedDeadIncarnationId ? { confirmed_manager_incarnation_id: confirmedDeadIncarnationId } : {}),
				});
				clearDaemonTakeoverFailure(factoryId);
				const notes: string[] = [];
				if (added.stopped) notes.push("stopped");
				if (added.replaced_manager_incarnation_id) notes.push(`replaced dead manager ${added.replaced_manager_incarnation_id}`);
				process.stderr.write(`[factory-daemon] [info] Took over factory ${factoryName} (${factoryId})${notes.length > 0 ? ` [${notes.join(", ")}]` : ""}\n`);
				if (added.retirement_diagnostics?.length) {
					for (const diag of added.retirement_diagnostics) {
						process.stderr.write(`[factory-daemon] [warning] Factory ${factoryId} retirement diagnostic (${diag.task_id}): ${diag.reason}\n`);
					}
				}
				if (added.restart_skipped?.length) {
					for (const skipped of added.restart_skipped) {
						process.stderr.write(`[factory-daemon] [warning] Factory ${factoryId} skipped restart (${skipped.attempt_id}): ${skipped.reason}\n`);
					}
				}
				if (added.constraint_sync_errors?.length) {
					for (const syncErr of added.constraint_sync_errors) {
						process.stderr.write(`[factory-daemon] [warning] Factory ${factoryId} constraint sync error: ${syncErr}\n`);
					}
				}
				if (!sessionShutDown) {
					watchRequests(daemonWatchCtx ?? ctx, factoryId, authority);
				}
			} catch (error) {
				recordDaemonTakeoverFailure({
					factory_id: factoryId,
					...(factoryName ? { factory_name: factoryName } : {}),
					reason: errorMessage(error),
				});
			}
		}
	};

	const getDaemonAdvanceErrors = (): DaemonAdvanceError[] => {
		const errors: DaemonAdvanceError[] = [];
		for (const [factory_id, watch] of watchedFactories) {
			if (!watch.error || watch.error.recordedAttempt) continue;
			const blockedPaths = daemonBlockedPaths(watch.checkoutPath);
			const reason = sanitizeOperatorText(watch.error.message, 512, blockedPaths) || "advance failed";
			const factory_name = watch.name ? sanitizeOperatorText(watch.name, 128, blockedPaths) : undefined;
			errors.push({
				factory_id,
				...(factory_name ? { factory_name } : {}),
				phase: watch.error.phase,
				reason,
			});
		}
		return errors;
	};

	const getDaemonHeldRuns = (): DaemonHeldRun[] => {
		const held: DaemonHeldRun[] = [];
		for (const watch of watchedFactories.values()) {
			if (watch.heldRun) held.push(watch.heldRun);
		}
		return held;
	};

	/** Let `run` observe passes of the watcher of its factory. */
	const getRunWatcherState = (factoryId?: string): WatcherState => {
		const watch = factoryId ? watchedFactories.get(factoryId) : watchedFactories.values().next().value;
		return watch ? { watching: true, ...watch.scheduler.progress() } : { watching: false, busy: false, passes: 0 };
	};

	const handleDaemonControlRequest = async (req: DaemonRequest): Promise<DaemonResponse> => {
		if (req.action === "ping") {
			// Never block ping on startup takeover; probeDaemon uses a 1.5s timeout.
			const takeoverFailures = getDaemonTakeoverFailures();
			const advanceErrors = getDaemonAdvanceErrors();
			const heldRuns = getDaemonHeldRuns();
			const rawSupervisorPid = Number(process.env.PI_FACTORY_DAEMON_SUPERVISOR_PID);
			const supervisorPid = Number.isInteger(rawSupervisorPid) && rawSupervisorPid > 0
				? rawSupervisorPid
				: undefined;
			return {
				id: req.id,
				ok: true,
				data: {
					pid: supervisorPid ?? process.pid,
					...(supervisorPid !== undefined ? { manager_pid: process.pid } : {}),
					cwd: activeProjectCwd ?? null,
					daemon: true,
					...(daemonStartupPromise ? { starting: true } : {}),
					...(takeoverFailures.length > 0 ? { takeover_failures: takeoverFailures } : {}),
					...(advanceErrors.length > 0 ? { advance_errors: advanceErrors } : {}),
					held_runs: heldRuns,
					...(runManagerMode || req.args?.[0] ? { watcher: getRunWatcherState(req.args?.[0]) } : {}),
				},
				messages: [],
			};
		}
		if (daemonStartupPromise) {
			await daemonStartupPromise;
		}
		if (sessionShutDown || !daemonSessionCtx) {
			return {
				id: req.id,
				ok: false,
				error: "Factory daemon session is not ready",
				messages: [],
			};
		}
		const messages: FactoryCommandMessage[] = [];
		const controlCtx = createControlRequestContext(req, daemonSessionCtx, messages);
		const args = req.args ?? [];
		invalidateCompletionCache();
		try {
			const data = await executeFactoryCommand([req.action, ...args], controlCtx, {
				watchCtx: daemonWatchCtx,
				controlRequest: req,
			});
			return {
				id: req.id,
				ok: true,
				...(data !== undefined ? { data } : {}),
				messages,
			};
		} catch (error) {
			if (error instanceof ConfirmationRequiredError) {
				return {
					id: req.id,
					ok: false,
					error: error.message,
					messages,
					confirmation_required: error.prompt,
				};
			}
			return {
				id: req.id,
				ok: false,
				error: errorMessage(error),
				messages,
			};
		} finally {
			invalidateCompletionCache();
			const target = args[0];
			if (target && req.action !== "metrics" && FACTORY_TARGET_SUBCOMMANDS.has(req.action)) {
				try {
					const { factoryId } = resolveFactoryTarget(target);
					const inspected = factory({ action: "inspect", factory_id: factoryId });
					observeFactory(inspected);
					refreshWatchHeldRun(factoryId, inspected);
				} catch { /* Activation must not replace the command's result or error. */ }
			}
		}
	};

	const getFactoryArgumentCompletions = (prefix: string) => {
		const spaceIdx = prefix.indexOf(" ");
		if (spaceIdx === -1) {
			const matches = FACTORY_SUBCOMMANDS.filter(action => action.startsWith(prefix));
			return matches.length > 0 ? matches.map(value => ({ value, label: value })) : null;
		}
		const sub = prefix.slice(0, spaceIdx);
		const argPrefix = prefix.slice(spaceIdx + 1);
		if (sub === "list") {
			if (argPrefix.startsWith("-") && !argPrefix.includes(" ") && "--all".startsWith(argPrefix)) {
				return [{ value: "list --all", label: "--all", description: "Include deleted factories" }];
			}
			return null;
		}
		if (sub === "viewer") {
			if (argPrefix.includes(" ")) return null;
			const viewerSubs = ["stop", "status"].filter(opt => opt.startsWith(argPrefix));
			return viewerSubs.length > 0 ? viewerSubs.map(opt => ({ value: `viewer ${opt}`, label: opt })) : null;
		}
		if (sub === "publish") {
			if (argPrefix.startsWith("--template ") || argPrefix.startsWith("--template=")) {
				const sep = argPrefix.startsWith("--template=") ? "=" : " ";
				const tplPrefix = argPrefix.slice(`--template${sep}`.length);
				if (tplPrefix.includes(" ")) return null;
				const { env: serviceEnv, home: serviceHome } = service.getEnvironment();
				const matches = listTemplates({ projectCwd: activeProjectCwd ?? process.cwd(), agentDir: piAgentDir(serviceEnv, serviceHome) }).filter(entry => entry.name.startsWith(tplPrefix));
				return matches.length > 0 ? matches.map(entry => ({ value: `publish --template${sep}${entry.name}`, label: entry.name, description: entry.source })) : null;
			}
			if ((argPrefix === "" || argPrefix.startsWith("-")) && !argPrefix.includes(" ") && "--template".startsWith(argPrefix)) {
				return [{ value: "publish --template", label: "--template", description: "Pre-fill from a project, global or bundled template" }];
			}
			return null;
		}
		if (!FACTORY_TARGET_SUBCOMMANDS.has(sub)) return null;
		const loadCompletionFactoryEntries = (now: number): { entries: Array<{ factory_id: string; name: string; current_version?: string; management?: string; deleted?: boolean }>; isFallback: boolean } | null => {
			if (completionCache && now < completionCache.expiresAt) {
				return { entries: completionCache.entries, isFallback: Boolean(completionCache.fallback) };
			}
			let entries: Array<{ factory_id: string; name: string; current_version?: string; management?: string; deleted?: boolean }>;
			let isFallback = false;
			try { entries = factory({ action: "list", all: true }); }
			catch {
				isFallback = true;
				try { entries = factory({ action: "identities" }); }
				catch { return null; }
			}
			completionCache = { expiresAt: now + COMPLETION_CACHE_TTL_MS, entries, fallback: isFallback };
			return { entries, isFallback };
		};
		if (argPrefix.includes(" ")) {
			if (sub !== "discard") return null;
			const argSpaceIdx = argPrefix.indexOf(" ");
			const factoryToken = argPrefix.slice(0, argSpaceIdx);
			const inputPrefix = argPrefix.slice(argSpaceIdx + 1);
			if (!factoryToken || inputPrefix.includes(" ")) return null;
			const now = Date.now();
			const loaded = loadCompletionFactoryEntries(now);
			if (!loaded || loaded.isFallback) return null;
			const activeEntries = loaded.entries.filter(entry => !entry.deleted);
			const idMatch = activeEntries.find(entry => entry.factory_id === factoryToken);
			const nameMatches = idMatch ? [idMatch] : activeEntries.filter(entry => entry.name === factoryToken);
			if (nameMatches.length !== 1) return null;
			const resolved = nameMatches[0]!;
			let cachedInputs = discardInputCompletionCache.get(resolved.factory_id);
			if (!cachedInputs || now >= cachedInputs.expiresAt) {
				try {
					const view = factory({ action: "inspect", factory_id: resolved.factory_id });
					cachedInputs = {
						expiresAt: now + COMPLETION_CACHE_TTL_MS,
						entries: listRemovableInputs(view).filter(item => item.discardable),
					};
					discardInputCompletionCache.set(resolved.factory_id, cachedInputs);
				} catch {
					return null;
				}
			}
			const matches = cachedInputs.entries
				.filter(item => item.input_id.startsWith(inputPrefix))
				.map(item => ({
					value: `discard ${factoryToken} ${item.input_id}`,
					label: item.input_id,
					description: formatRemovableInputChoice(item),
				}));
			return matches.length > 0 ? matches : null;
		}
		const loaded = loadCompletionFactoryEntries(Date.now());
		if (!loaded) return null;
		const { entries, isFallback } = loaded;
		if (isFallback && !FACTORY_READONLY_TARGET_SUBCOMMANDS.has(sub)) return null;
		const visibleEntries = FACTORY_READONLY_TARGET_SUBCOMMANDS.has(sub)
			? entries
			: entries.filter(entry => !entry.deleted);
		const suggestions: Array<{ value: string; label: string; description?: string }> = [];
		const seen = new Set<string>();
		const formatMeta = (entry: { current_version?: string; management?: string; deleted?: boolean }) => {
			const parts = [entry.current_version && entry.management ? `${entry.current_version}, ${entry.management}` : undefined, entry.deleted ? "deleted" : undefined].filter(Boolean);
			return parts.length > 0 ? parts.join(", ") : undefined;
		};
		for (const entry of visibleEntries) {
			const meta = formatMeta(entry);
			if (entry.name.startsWith(argPrefix) && !seen.has(entry.name)) {
				seen.add(entry.name);
				suggestions.push({ value: `${sub} ${entry.name}`, label: entry.name, description: `${entry.factory_id}${meta ? ` (${meta})` : ""}` });
			}
		}
		for (const entry of visibleEntries) {
			const meta = formatMeta(entry);
			if (entry.factory_id.startsWith(argPrefix) && !seen.has(entry.factory_id)) {
				seen.add(entry.factory_id);
				suggestions.push({ value: `${sub} ${entry.factory_id}`, label: entry.factory_id, description: `${entry.name}${meta ? ` (${meta})` : ""}` });
			}
		}
		return suggestions.length > 0 ? suggestions : null;
	};

	const executeLegacyFactoryCommand = async (tokens: string[], ctx: ExtensionContext, options: FactoryCommandOptions = {}): Promise<unknown> => {
		const [action, ...rest] = tokens;
				if (action === "queue") {
					if (rest.length < 1) throw new Error("Usage: /factory queue <factory> [--open | --all] [--json]");
					let filterFlag: "open" | "all" | undefined;
					let asJson = false;
					for (const flag of rest.slice(1)) {
						if (flag === "--open") {
							if (filterFlag === "all") throw new Error("Usage: /factory queue <factory> [--open | --all] [--json] (cannot combine --open and --all)");
							filterFlag = "open";
						} else if (flag === "--all") {
							if (filterFlag === "open") throw new Error("Usage: /factory queue <factory> [--open | --all] [--json] (cannot combine --open and --all)");
							filterFlag = "all";
						} else if (flag === "--json") {
							asJson = true;
						} else {
							throw new Error(`Usage: /factory queue <factory> [--open | --all] [--json] (unexpected argument ${JSON.stringify(flag)})`);
						}
					}
					const { factoryId } = resolveFactoryTarget(rest[0]);
					const inspection = factory({ action: "inspect", factory_id: factoryId });
					const queueView = buildQueueView(inspection, filterFlag === "open");
					ctx.ui.notify(asJson ? JSON.stringify(queueView, null, 2) : formatQueueTable(queueView), "info");
					return queueView;
				}
				if (action === "metrics") {
					if (rest.length < 1 || rest.length > 2 || (rest.length === 2 && rest[1] !== "--json")) {
						throw new Error("Usage: /factory metrics <factory> [--json]");
					}
					const asJson = rest[1] === "--json";
					const { factoryId } = resolveFactoryTarget(rest[0]);
					const inspection = metricsFactory({ action: "inspect", factory_id: factoryId });
					try { observeFactory(inspection, metricsFactory); } catch { /* Activation must not replace the command's result. */ }
					const metrics = projectFactoryMetrics(inspection);
					const metricsJson = formatFactoryMetricsJson(metrics);
					ctx.ui.notify(asJson ? JSON.stringify(metricsJson, null, 2) : formatFactoryMetricsReport(metrics), "info");
					return metricsJson;
				}
				if (action === "outcome") {
					if (inAgentSession()) {
						throw new Error("Factory outcome recording is human-only and cannot run from a Bootstrap worker session");
					}
					if (rest.length < 3) {
						throw new Error(`Usage: /factory outcome <factory> <input-id> <${INPUT_OUTCOME_KINDS.join("|")}> [note]`);
					}
					const { factoryId } = resolveFactoryTarget(rest[0]);
					const inputId = validateFactoryToken(rest[1], "input_id");
					const outcomeArg = rest[2];
					if (!isInputOutcomeKind(outcomeArg)) {
						throw new Error(`Invalid outcome "${outcomeArg}"; expected one of: ${INPUT_OUTCOME_KINDS.join(", ")}`);
					}
					const note = rest.length > 3 ? rest.slice(3).join(" ") : undefined;
					const sessionId = ctx.sessionManager?.getSessionId?.();
					const recordedBy = typeof sessionId === "string" && sessionId.trim() ? `human:${sessionId.trim()}` : "human";
					const result = factory({
						action: "record_outcome",
						factory_id: factoryId,
						input_id: inputId,
						outcome: outcomeArg,
						...(note !== undefined ? { note } : {}),
						caller: "human",
						recorded_by: recordedBy,
					});
					const superseded = result.supersedes_seq !== null ? ` (superseded seq ${result.supersedes_seq}; ${result.history_count} total in history)` : ` (seq ${result.outcome.seq})`;
					const noteLine = result.outcome.note ? `\nNote: ${result.outcome.note}` : "";
					ctx.ui.notify(
						`Outcome recorded for ${result.factory_name} (${result.factory_id}) input ${result.input_id}: ${result.outcome.outcome}${superseded}\nSettlement state (unchanged): ${result.disposition}${noteLine}`,
						"info",
					);
					return result;
				}
				if (action === "receipt") {
					if (rest.length !== 2) throw new Error("Usage: /factory receipt <factory> <reference>");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					const receipt = factory({ action: "receipt", factory_id: factoryId, reference: rest[1] });
					ctx.ui.notify(JSON.stringify(receipt, null, 2), "info");
					return receipt;
				}
				if (action === "viewer") {
					const { env, home } = service.getEnvironment();
					const extensionDir = dirname(fileURLToPath(import.meta.url));
					if (rest.length === 0) {
						const started = await startFactoryViewer({ extensionDir, env, home, storePath: factoryStore });
						const prefix = started.action === "reused"
							? "Factory Viewer already running"
							: started.staleReason
								? `Cleared stale viewer record (${started.staleReason}). Factory Viewer started`
								: "Factory Viewer started";
						ctx.ui.notify(`${prefix}: ${started.record.url} (pid ${started.record.pid}, store ${started.record.store_path})`, "info");
						return started;
					}
					if (rest.length === 1 && rest[0] === "stop") {
						const stopped = await stopFactoryViewer({ extensionDir, env, home });
						ctx.ui.notify(
							stopped.stopped
								? `Factory Viewer stopped (pid ${stopped.pid}${stopped.url ? `, ${stopped.url}` : ""}${stopped.killedWithSigkill ? ", SIGKILL" : ""})`
								: stopped.reason,
							"info",
						);
						return stopped;
					}
					if (rest.length === 1 && rest[0] === "status") {
						const status = await getFactoryViewerStatus({ extensionDir, env, home, storePath: factoryStore });
						if (!status.running) {
							ctx.ui.notify(`No Factory Viewer is running${status.staleReason ? ` (stale record: ${status.staleReason})` : ""}.`, "info");
							return status;
						}
						const mismatchNote = status.storeMatches
							? ""
							: `, differs from current store ${status.currentTarget.store_path}`;
						if (status.state === "starting") {
							ctx.ui.notify(`Factory Viewer starting: pid ${status.record.pid}, store ${status.record.store_path}${mismatchNote}`, "info");
							return status;
						}
						ctx.ui.notify(
							`Factory Viewer running: ${status.record.url} (pid ${status.record.pid}, store ${status.record.store_path}${mismatchNote}${status.healthy ? "" : `, unhealthy: ${status.healthError ?? "check failed"}`})`,
							"info",
						);
						return status;
					}
					throw new Error("Usage: /factory viewer [stop | status]");
				}
				if (action === "publish") {
					let templateName: string | undefined;
					if (rest.length === 1 && rest[0].startsWith("--template=")) {
						templateName = rest[0].slice("--template=".length);
						if (!templateName) throw new Error("Usage: /factory publish [--template <name>]");
					} else if (rest.length === 2 && rest[0] === "--template") {
						templateName = rest[1];
					} else if (rest.length > 0) {
						throw new Error("Usage: /factory publish [--template <name>]");
					}
					if (inAgentSession()) throw new Error("Factory publication cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory publication needs interactive confirmation; use /factory publish in Pi with a UI");
					const { env: serviceEnv, home: serviceHome } = service.getEnvironment();
					const template = templateName !== undefined
						? materializeTemplate(templateName, { projectCwd: ctx.cwd, agentDir: piAgentDir(serviceEnv, serviceHome) })
						: undefined;
					const prefill = template
						? JSON.stringify({ name: template.name, draft: template.draft }, null, 2)
						: undefined;
					const raw = prefill !== undefined
						? await ctx.ui.editor(`Publish factory definition from ${template!.source} template "${templateName}"${template!.path ? ` (${template!.path})` : ""} (JSON: {name, draft})`, prefill)
						: await ctx.ui.editor("Publish factory definition (JSON: {name, draft})");
					if (raw === undefined) return;
					const publication = JSON.parse(raw) as { name: string; draft: unknown };
					const confirmed = await ctx.ui.confirm("Publish software factory?", `Validate and durably publish ${publication.name}${template ? ` from the ${template.source} template "${template.name}"${template.path ? ` (${template.path})` : ""}` : ""}; create no run?`);
					if (!confirmed) return;
					const published = factory({ action: "publish", name: publication.name, draft: publication.draft, sessionModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, thinkingLevel: ctx.thinkingLevel } : undefined });
					ctx.ui.notify(JSON.stringify(published, null, 2), "info");
					return published;
				}
				if (action === "update") {
					if (rest.length !== 1) throw new Error("Usage: /factory update <factory>");
					if (inAgentSession()) throw new Error("Factory publication cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory update needs interactive confirmation; use /factory update <factory> in Pi with a UI");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const target = factory({ action: "publication_target", factory_id: factoryId });
					// An already-managed factory is published only by its live owning session; an unmanaged one by explicit human action without any authority.
					const ownership = capturePublicationOwnership(ctx, target, factoryId);
					const raw = await ctx.ui.editor(`Update factory ${target.name} (${factoryId}) from ${target.current_version} (JSON: {draft})`);
					if (raw === undefined) return;
					const parsed = JSON.parse(raw) as unknown;
					if (!isRecord(parsed) || Object.keys(parsed).some(key => key !== "draft") || parsed.draft === undefined) {
						throw new Error('Factory update input must be a JSON object with exactly one key, "draft"');
					}
					const nextVersion = `v${Number(target.current_version.slice(1)) + 1}`;
					ownership.assertLive();
					const confirmed = await ctx.ui.confirm(
						"Publish a new software factory version?",
						`Validate and durably publish ${nextVersion} of ${target.name} (${factoryId}), replacing current ${target.current_version}. Queued and running work keep the versions they are bound to; no run is created and management is unchanged. Older versions are retained.`,
					);
					if (!confirmed) return;
					ownership.assertLive();
					const updated = factory({
						action: "update", factory_id: factoryId, draft: parsed.draft, expected_current_version: target.current_version,
						sessionModel: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, thinkingLevel: ctx.thinkingLevel } : undefined,
						...ownership.request,
					});
					ctx.ui.notify(JSON.stringify(updated, null, 2), "info");
					return updated;
				}
				if (action === "restore") {
					if (rest.length !== 2) throw new Error("Usage: /factory restore <factory> <version, for example v1>");
					if (!VERSION_PATTERN.test(rest[1])) throw new Error(`Usage: /factory restore <factory> <version>; version token like "v1" required (got ${JSON.stringify(rest[1])})`);
					if (inAgentSession()) throw new Error("Factory publication cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory restore needs interactive confirmation; use /factory restore <factory> <version> in Pi with a UI");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const target = factory({ action: "publication_target", factory_id: factoryId });
					const ownership = capturePublicationOwnership(ctx, target, factoryId);
					const nextVersion = `v${Number(target.current_version.slice(1)) + 1}`;
					const confirmed = await ctx.ui.confirm(
						"Restore a preserved software factory version?",
						`Validate preserved ${rest[1]} of ${target.name} (${factoryId}) against live prerequisites and operator ceilings, then republish it unchanged as new ${nextVersion}, replacing current ${target.current_version}. ${rest[1]} and every other version stay as they are; queued and running work keep their bound versions; no run is created and management is unchanged.`,
					);
					if (!confirmed) return;
					ownership.assertLive();
					const restored = factory({ action: "restore", factory_id: factoryId, from_version: rest[1], expected_current_version: target.current_version, ...ownership.request });
					ctx.ui.notify(JSON.stringify(restored, null, 2), "info");
					return restored;
				}
				if (action === "resume") {
					if (options.controlRequest && rest.length === 0) {
						if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
						const authority = ensureAuthority(ctx);
						const factories: FactoryChoiceItem[] = [];
						for (const item of factory({ action: "list" })) {
							if (item.deleted) continue;
							try {
								assertDaemonManagesFactory(item.factory_id, item.name, authority, "resume");
								const view = factory({ action: "inspect", factory_id: item.factory_id });
								if (view.stopped !== true) continue;
								factories.push({
									factory_id: item.factory_id,
									factory_name: view.factory.name,
									detail: `stopped${view.capacity.queue_used > 0 ? `, ${view.capacity.queue_used} queued` : ""}`,
								});
							} catch { /* not managed by this daemon */ }
						}
						const payload: FactoryChoices = {
							factories,
							empty_message: "No stopped daemon-managed factories to resume.",
						};
						return payload;
					}
					if (rest.length !== 1) throw new Error("Usage: /factory resume <factory>");
					if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory resume requires an interactive Pi session with a UI; use /factory resume <factory> interactively");
					const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const authority = ensureAuthority(ctx);
					assertDaemonManagesFactory(factoryId, factoryName, authority, "resume");
					const resumed = factory({ action: "resume", factory_id: factoryId, authority });
					if (daemonMode) clearDaemonTakeoverFailure(factoryId);
					watchRequests(options.watchCtx ?? ctx, factoryId, authority);
					ctx.ui.notify(JSON.stringify(resumed, null, 2), "info");
					return resumed;
				}
				if (action === "takeover") {
					if (rest.length !== 1) throw new Error("Usage: /factory takeover <factory>");
					if (inAgentSession()) throw new Error("Factory takeover cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory takeover requires an interactive Pi session with a UI; use /factory takeover <factory> interactively");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const target = factory({ action: "publication_target", factory_id: factoryId }) as { name: string; manager_incarnation_id?: string };
					if (!target.manager_incarnation_id) throw new Error("Factory has no verified manager incarnation to take over");
					const capturedBinding = currentBinding(ctx);
					const authority = ensureAuthority(ctx);
					const confirmed = await ctx.ui.confirm("Take over factory management?", `Take over ${target.name} (${factoryId}) only if recorded manager incarnation ${target.manager_incarnation_id} is no longer alive. This does not cancel runs or release either hold; saved state must be reconciled before scheduling.`);
					if (!confirmed) return;
					assertLiveAuthority(ctx, authority, capturedBinding);
					const result = factory({ action: "takeover", factory_id: factoryId, authority, confirmed_manager_incarnation_id: target.manager_incarnation_id });
					if (daemonMode) clearDaemonTakeoverFailure(factoryId);
					watchRequests(options.watchCtx ?? ctx, factoryId, authority);
					ctx.ui.notify(JSON.stringify(result, null, 2), "info");
					return result;
				}
				if (action === "stop") {
					if (options.controlRequest && rest.length === 0) {
						if (inAgentSession()) throw new Error("Factory management cannot run from a Bootstrap worker session");
						const authority = ensureAuthority(ctx);
						const factories: FactoryChoiceItem[] = [];
						for (const item of factory({ action: "list" })) {
							if (item.deleted) continue;
							try {
								assertDaemonManagesFactory(item.factory_id, item.name, authority, "stop");
								const view = factory({ action: "inspect", factory_id: item.factory_id });
								if (view.stopped === true) continue;
								factories.push({
									factory_id: item.factory_id,
									factory_name: view.factory.name,
									detail: `active${view.capacity.queue_used > 0 ? `, ${view.capacity.queue_used} queued` : ""}`,
								});
							} catch { /* not managed by this daemon */ }
						}
						const payload: FactoryChoices = {
							factories,
							empty_message: "No running daemon-managed factories to stop.",
						};
						return payload;
					}
					const { factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory stop <factory>", args: 1, subject: "stop", needsUi: true });
					assertDaemonManagesFactory(factoryId, factoryName, authority, "stop");
					const view = factory({ action: "inspect", factory_id: factoryId });
					const confirmed = await ctx.ui.confirm("Stop factory admissions and launches?", `Stop ${view.factory.name} (${factoryId}). Queued inputs, running work, holds, run controls and direction requests are preserved. New submissions and launch starts are fenced; an attempt already across its start boundary is not undone.`);
					if (!confirmed) return;
					assertLiveAuthority(ctx, authority, capturedBinding);
					const stopped = factory({ action: "stop", factory_id: factoryId, authority });
					ctx.ui.notify(JSON.stringify(stopped, null, 2), "info");
					return stopped;
				}
				if (action === "discard") {
					const runDiscardInput = async (
						factoryId: string,
						factoryName: string,
						inputId: string,
						capturedBinding: SessionBinding,
						authority: ManagerAuthority,
						briefPreview?: string,
					) => {
						const briefSuffix = briefPreview !== undefined ? `, brief: ${briefPreview || "(empty brief)"}` : "";
						const result = await factory({ action: "discard", factory_id: factoryId, input_id: inputId, authority, assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding), confirm: async target => {
							assertLiveAuthority(ctx, authority, capturedBinding);
							if (target.discard_kind === "pending_restart" && target.pending_restart) {
								const r = target.pending_restart;
								return ctx.ui.confirm("Call off pending factory restart?", `Factory ${factoryName} (${target.factory_id}), input ${target.input_id}, reference ${target.reference}, queue number ${target.queue_number}${briefSuffix}, pending restart ${r.restart_seq}/${r.max_restarts} (${r.remaining_restarts} remaining, trigger: ${r.trigger}, reason: ${r.reason}), bound ${target.bound_version}. ${target.consequences}`);
							}
							if (target.discard_kind === "failed_launch" && target.failed_attempt) {
								const a = target.failed_attempt;
								return ctx.ui.confirm("Discard failed factory launch?", `Factory ${factoryName} (${target.factory_id}), input ${target.input_id}, reference ${target.reference}, queue number ${target.queue_number}${briefSuffix}, failed launch ${a.task_id} (attempt ${a.attempt_id}${a.cause ? `, cause: ${a.cause}` : ""}), bound ${target.bound_version}. ${target.consequences}`);
							}
							return ctx.ui.confirm("Discard unstarted factory input?", `Factory ${factoryName} (${target.factory_id}), input ${target.input_id}, reference ${target.reference}, queue number ${target.queue_number}${briefSuffix}, bound ${target.bound_version}. ${target.consequences}`);
						} });
						ctx.ui.notify(result ? JSON.stringify(result, null, 2) : "Discard cancelled; nothing changed", "info");
						return result ?? { discarded: false };
					};
					const runCancelFromDiscard = async (
						factoryId: string,
						factoryName: string,
						picked: RemovableInputEntry,
						capturedBinding: SessionBinding,
						authority: ManagerAuthority,
					) => {
						assertDaemonManagesFactory(factoryId, factoryName, authority, "cancel");
						if (!picked.attempt_id || !picked.task_id) {
							ctx.ui.notify(
								`Picked run for ${picked.reference} (${picked.input_id}) is missing attempt identity; nothing changed.`,
								"info",
							);
							return { cancelled: false };
						}
						const pickedAttemptId = picked.attempt_id;
						const pickedTaskId = picked.task_id;
						const pickedBrief = picked.brief_preview || "(empty brief)";
						const clearCommand = options.controlRequest ? `pi-factory clear ${factoryId}` : `/factory clear ${factoryId}`;
						const currentView = factory({ action: "inspect", factory_id: factoryId });
						const held = heldReleasedAttempt(currentView);
						if (
							!held
							|| held.input_id !== picked.input_id
							|| held.attempt_id !== pickedAttemptId
							|| held.task_id !== pickedTaskId
						) {
							ctx.ui.notify(
								`Picked run for ${picked.reference} (${pickedTaskId}) is no longer running; nothing changed.`,
								"info",
							);
							return { cancelled: false };
						}
						const settlementStatus = classifyHeldSettlement(held);
						const clearanceNote = settlementStatus.kind === "needs_clearance"
							? ` This run cannot settle and needs operator clearance (${clearCommand}); discard never clears a hold on its own.`
							: settlementStatus.kind === "uncertain_not_clearable"
								? ` This run's evidence is uncertain (${settlementStatus.reason}); operator clearance is not currently eligible, and discard never clears a hold on its own.`
								: ` If it cannot settle, it will need operator clearance (${clearCommand}); discard never clears a hold on its own.`;
						const invokeCancel = () => factory({
							action: "cancel_run",
							factory_id: factoryId,
							input_id: picked.input_id,
							attempt_id: pickedAttemptId,
							task_id: pickedTaskId,
							authority,
							assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
							confirm: target => {
								assertLiveAuthority(ctx, authority, capturedBinding);
								return ctx.ui.confirm(
									"Cancel running factory input?",
									`This is a cancellation, not a discard. Factory ${factoryName} (${factoryId}), input ${target.input_id} (ref ${picked.reference}: ${pickedBrief}), attempt ${target.attempt_id}, run ${target.task_id}, version ${target.bound_version}. Cancellation is not instant; capacity stays held until the run settles, and no restart will follow.${clearanceNote} ${target.consequences}`,
								);
							},
						});
						let result: Awaited<ReturnType<typeof invokeCancel>>;
						try {
							result = await invokeCancel();
						} catch (error) {
							// The daemon's confirmation round trip must reach the CLI unchanged.
							if (error instanceof ConfirmationRequiredError) throw error;
							if (settlementStatus.kind === "needs_clearance") {
								throw new Error(`${errorMessage(error)}. This run cannot settle and needs operator clearance (${clearCommand}); discard never clears a hold on its own.`);
							}
							if (settlementStatus.kind === "uncertain_not_clearable") {
								throw new Error(`${errorMessage(error)}. This run's evidence is uncertain (${settlementStatus.reason}); operator clearance is not currently eligible, and discard never clears a hold on its own.`);
							}
							throw error;
						}
						if (!result.cancelled) {
							ctx.ui.notify("Cancellation declined; nothing changed", "info");
							return result;
						}
						if (settlementStatus.kind === "needs_clearance") {
							ctx.ui.notify(
								`Cancellation requested for ${result.target.task_id} (input ${result.target.input_id}, ref ${picked.reference}); no restart will follow. This run cannot settle and needs operator clearance (${clearCommand}). Capacity stays held until settled or cleared; discard never clears a hold on its own.`,
								"warning",
							);
						} else if (settlementStatus.kind === "uncertain_not_clearable") {
							ctx.ui.notify(
								`Cancellation requested for ${result.target.task_id} (input ${result.target.input_id}, ref ${picked.reference}); no restart will follow. This run's evidence is uncertain (${settlementStatus.reason}); operator clearance is not currently eligible. Capacity stays held until settled; discard never clears a hold on its own.`,
								"warning",
							);
						} else {
							ctx.ui.notify(
								`Cancellation requested for ${result.target.task_id} (input ${result.target.input_id}, ref ${picked.reference}); no restart will follow. Cancellation is not instant; capacity stays held until the run settles. Use ${options.controlRequest ? "pi-factory status" : "/factory inspect"} ${factoryId} to watch settlement. If the run cannot settle, it needs operator clearance (${clearCommand}); discard never clears a hold on its own.`,
								"info",
							);
						}
						return result;
					};

					if (rest.length > 2) throw new Error("Usage: /factory discard [factory [input-id]]");
					const control = options.controlRequest;
					const collectRemovable = () => {
						const candidates: DiscardFactoryChoice[] = [];
						let skippedCount = 0;
						for (const item of factory({ action: "list" })) {
							try {
								const view = factory({ action: "inspect", factory_id: item.factory_id });
								const itemEntries = listRemovableInputs(view);
								if (itemEntries.length > 0) {
									candidates.push({ factory_id: item.factory_id, factory_name: view.factory.name, entries: itemEntries });
								}
							} catch {
								skippedCount++;
							}
						}
						return {
							candidates,
							skippedNote: skippedCount > 0 ? ` (${skippedCount} ${skippedCount === 1 ? "factory" : "factories"} could not be inspected)` : "",
						};
					};
					if (rest.length === 2) {
						const { factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory discard [factory [input-id]]", args: [1, 2], subject: "discard", needsUi: true });
						const rawInput = validateFactoryToken(rest[1], "input");
						if (control) assertDaemonManagesFactory(factoryId, factoryName, authority, "discard");
						const currentView = factory({ action: "inspect", factory_id: factoryId });
						const resolved = resolveInputTarget(currentView.queue, rawInput, {
							exact: control?.answers?.require_exact_input === true,
							verb: "discard",
						});
						if (!resolved.ok) throw new Error(resolved.error);
						const inputId = resolved.match.input_id;
						const briefPreview = sanitizeBriefPreview(resolved.match.brief);
						const entry = listRemovableInputs(currentView).find(item => item.input_id === inputId);
						const running = entry?.kind === "running_input" ? entry : undefined;
						if (control) {
							const pickedAttemptId = controlText(control, "picked_attempt_id");
							if (pickedAttemptId !== undefined && running?.attempt_id !== pickedAttemptId) {
								throw new Error(`The picked run for input ${inputId} is no longer running; nothing changed. Run pi-factory discard again.`);
							}
							if (running && control.answers?.picked_discard !== true) {
								return await runCancelFromDiscard(factoryId, factoryName, running, capturedBinding, authority);
							}
						} else if (running) {
							return await runCancelFromDiscard(factoryId, factoryName, running, capturedBinding, authority);
						}
						return await runDiscardInput(factoryId, factoryName, inputId, capturedBinding, authority, briefPreview);
					}
					if (inAgentSession()) throw new Error("Factory discard cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory discard requires an interactive Pi session with a UI");
					if (control) {
						// The CLI shows the list itself; only work this daemon manages can be acted on.
						let choices: DiscardChoices;
						if (rest.length === 1) {
							const { factoryId, factoryName, authority } = beginManagerCommand(ctx, rest, { usage: "/factory discard [factory [input-id]]", args: [1, 2], subject: "discard", needsUi: true });
							assertDaemonManagesFactory(factoryId, factoryName, authority, "discard");
							const entries = listRemovableInputs(factory({ action: "inspect", factory_id: factoryId }));
							choices = {
								factories: entries.length > 0 ? [{ factory_id: factoryId, factory_name: factoryName, entries }] : [],
								empty_message: `Nothing to discard or cancel in ${factoryName} (${factoryId}).`,
							};
						} else {
							const authority = ensureAuthority(ctx);
							const { candidates, skippedNote } = collectRemovable();
							const managed: DiscardFactoryChoice[] = [];
							const others: string[] = [];
							for (const candidate of candidates) {
								try {
									assertDaemonManagesFactory(candidate.factory_id, candidate.factory_name, authority, "discard");
									managed.push(candidate);
								} catch (error) {
									others.push(errorMessage(error));
								}
							}
							if (managed.length === 0 && others.length > 0) throw new Error(others.join("\n"));
							for (const other of others) ctx.ui.notify(other, "warning");
							if (skippedNote && managed.length > 0) ctx.ui.notify(`Factories missing from this list${skippedNote}.`, "warning");
							choices = { factories: managed, empty_message: `Nothing to discard or cancel in any factory.${skippedNote}` };
						}
						return choices;
					}
					if (typeof ctx.ui?.select !== "function") throw new Error("Interactive /factory discard requires Pi UI picker support");

					let factoryId: string;
					let factoryName: string;
					let entries: RemovableInputEntry[];
					let capturedBinding: SessionBinding;
					let authority: ManagerAuthority;
					if (rest.length === 1) {
						({ factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory discard [factory [input-id]]", args: [1, 2], subject: "discard", needsUi: true }));
						const view = factory({ action: "inspect", factory_id: factoryId });
						entries = listRemovableInputs(view);
						if (entries.length === 0) {
							ctx.ui.notify(`Nothing to discard or cancel in ${factoryName} (${factoryId}).`, "info");
							return { discarded: false };
						}
					} else {
						capturedBinding = currentBinding(ctx);
						authority = ensureAuthority(ctx);
						const { candidates, skippedNote } = collectRemovable();
						if (candidates.length === 0) {
							ctx.ui.notify(`Nothing to discard or cancel in any factory.${skippedNote}`, "info");
							return { discarded: false };
						}
						let chosen = candidates[0]!;
						if (candidates.length > 1) {
							const factoryChoices = candidates.map(formatDiscardFactoryChoice);
							const selectedFactory = await ctx.ui.select("Select a factory to discard or cancel work from", factoryChoices);
							if (typeof selectedFactory !== "string") {
								ctx.ui.notify("Discard cancelled; nothing changed", "info");
								return { discarded: false };
							}
							const factoryIdx = factoryChoices.indexOf(selectedFactory);
							if (factoryIdx < 0 || !candidates[factoryIdx]) {
								ctx.ui.notify("Discard cancelled; nothing changed", "info");
								return { discarded: false };
							}
							chosen = candidates[factoryIdx]!;
						}
						assertLiveAuthority(ctx, authority, capturedBinding);
						factoryId = chosen.factory_id;
						factoryName = chosen.factory_name;
						entries = chosen.entries;
					}

					factory({ action: "verify_manager", factory_id: factoryId, authority });
					const entryChoices = entries.map(formatRemovableInputChoice);
					const selectedEntry = await ctx.ui.select(
						`Select work to discard or cancel in ${factoryName} (${factoryId})`,
						entryChoices,
					);
					if (typeof selectedEntry !== "string") {
						ctx.ui.notify("Discard cancelled; nothing changed", "info");
						return { discarded: false };
					}
					const entryIdx = entryChoices.indexOf(selectedEntry);
					const entry = entryIdx >= 0 ? entries[entryIdx] : undefined;
					if (!entry) {
						ctx.ui.notify("Discard cancelled; nothing changed", "info");
						return { discarded: false };
					}
					assertLiveAuthority(ctx, authority, capturedBinding);
					if (entry.discardable) {
						return await runDiscardInput(factoryId, factoryName, entry.input_id, capturedBinding, authority, entry.brief_preview);
					}
					return await runCancelFromDiscard(factoryId, factoryName, entry, capturedBinding, authority);
				}
				if (action === "delete") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory delete <factory>", args: 1, subject: "deletion", needsUi: true, allowDeleted: true });
					let cancelReason: string | undefined;
					const result = await factory({
						action: "delete",
						factory_id: factoryId,
						authority,
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
						confirm: async target => {
							assertLiveAuthority(ctx, authority, capturedBinding);
							if (target.factory_id !== factoryId) {
								throw new Error(`Delete target mismatch: expected ${factoryId}, got ${target.factory_id}`);
							}
							const acknowledged = await ctx.ui.confirm(
								`Delete software factory "${target.name}"?`,
								`Factory ${target.name} (${target.factory_id}), current version ${target.current_version}. ${target.consequences}`,
							);
							if (!acknowledged) return false;
							assertLiveAuthority(ctx, authority, capturedBinding);
							const typed = await ctx.ui.input(
								`Type the factory name "${target.name}" to permanently delete ${target.name} (${target.factory_id})`,
								"",
							);
							if (typed === undefined) return false;
							if (typed !== target.name) {
								cancelReason = `Factory name did not match "${target.name}"; deletion cancelled and nothing changed.`;
								return false;
							}
							return true;
						},
					});
					if (result.deleted) {
						unwatchFactory(factoryId);
					}
					ctx.ui.notify(!result.deleted ? (cancelReason ?? result.message) : result.already_deleted ? result.message : JSON.stringify(result, null, 2), "info");
					return result;
				}
				if (action === "submit") {
					if (rest.length < 1 || rest.length > 2) throw new Error("Usage: /factory submit <factory> [reference]");
					if (inAgentSession()) throw new Error("Factory submission cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory submission requires an interactive Pi session with a UI; use /factory submit <factory> [reference] interactively");
					const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const reference = rest[1] !== undefined ? validateFactoryToken(rest[1], "reference") : `sub-${randomUUID()}`;
					const capturedBinding = currentBinding(ctx);
					const authority = ensureAuthority(ctx);
					factory({ action: "verify_manager", factory_id: factoryId, authority });
					ctx.ui.notify(
						`Submission reference: ${reference} (factory ${factoryName} (${factoryId}); max ${MAX_BRIEF_BYTES} UTF-8 bytes / 16 KiB, ${MAX_QUEUED_INPUTS} queued inputs)`,
						"info",
					);
					const raw = await openBriefEditor(
						ctx,
						`Submit plain-text brief for ${factoryName} (${factoryId}) [ref: ${reference}]`,
						`Literal plain text (${MAX_BRIEF_BYTES} UTF-8 bytes max, ${MAX_QUEUED_INPUTS} queued max). Enter submits, Shift/Alt+Enter newline, Esc cancels.`,
					);
					if (raw === undefined) {
						ctx.ui.notify(`Submission cancelled (reference ${reference} was not submitted)`, "info");
						return;
					}
					assertLiveAuthority(ctx, authority, capturedBinding);
					const receipt = factory({ action: "submit", factory_id: factoryId, reference, brief: raw, authority });
					ctx.ui.notify(JSON.stringify(receipt, null, 2), "info");
					return receipt;
				}
				if (action === "retry") {
					const control = options.controlRequest;
					if (control && rest.length <= 1) {
						if (inAgentSession()) throw new Error("Factory launch retry cannot run from a Bootstrap worker session");
						const authority = ensureAuthority(ctx);
						const collectRetryable = (onlyFactoryId?: string, onlyFactoryName?: string): RetryChoices => {
							const list = onlyFactoryId
								? [{ factory_id: onlyFactoryId, name: onlyFactoryName! }]
								: factory({ action: "list" }).filter(item => !item.deleted).map(item => ({ factory_id: item.factory_id, name: item.name }));
							const factories: RetryFactoryChoice[] = [];
							const others: string[] = [];
							for (const item of list) {
								try {
									assertDaemonManagesFactory(item.factory_id, item.name, authority, "retry");
								} catch (error) {
									if (onlyFactoryId) throw error;
									others.push(errorMessage(error));
									continue;
								}
								let view;
								try {
									view = factory({ action: "inspect", factory_id: item.factory_id });
								} catch {
									continue;
								}
								const queueById = new Map(view.queue.map(q => [q.input_id, q]));
								const eligible = view.attempts
									.filter(att => att.retry_eligibility?.eligible === true)
									.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
								const seenInputs = new Set<string>();
								const entries: RetryChoiceEntry[] = [];
								for (const att of eligible) {
									if (seenInputs.has(att.input_id)) continue;
									seenInputs.add(att.input_id);
									const qItem = queueById.get(att.input_id);
									entries.push({
										input_id: att.input_id,
										reference: qItem?.reference ?? att.input_id,
										queue_position: qItem?.queue_position ?? 0,
										brief_preview: qItem ? sanitizeBriefPreview(qItem.brief) : "",
										attempt_id: att.attempt_id,
										task_id: att.task_id,
										state_label: att.retry_eligibility?.replaces_pending_restart ? "replaces pending restart" : "failed launch, not released",
									});
								}
								if (entries.length > 0) {
									factories.push({ factory_id: item.factory_id, factory_name: view.factory.name, entries });
								}
							}
							if (factories.length === 0 && others.length > 0) throw new Error(others.join("\n"));
							for (const other of others) ctx.ui.notify(other, "warning");
							return {
								factories,
								empty_message: onlyFactoryId
									? `Nothing retryable in ${onlyFactoryName} (${onlyFactoryId}).`
									: "No retryable failed launches in any daemon-managed factory.",
							};
						};
						if (rest.length === 1) {
							const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
							assertNotDeleted(factoryId);
							return collectRetryable(factoryId, factoryName);
						}
						return collectRetryable();
					}
					if (rest.length < 2 || rest.length > 3) throw new Error("Usage: /factory retry <factory> <input> [previous-attempt-id]");
					if (inAgentSession()) throw new Error("Factory launch retry cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory launch retry requires an interactive Pi session with a UI");
					const { factoryId, factoryName } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const rawInput = validateFactoryToken(rest[1], "input");
					const explicitAttemptId = rest.length === 3 ? validateFactoryToken(rest[2], "attempt_id") : undefined;
					const exactMode = control?.answers?.require_exact_input === true;
					if (exactMode && explicitAttemptId === undefined) {
						throw new Error("With --yes, retry requires both the exact input and the previous attempt ID.");
					}
					const capturedBinding = currentBinding(ctx);
					const authority = ensureAuthority(ctx);
					assertDaemonManagesFactory(factoryId, factoryName, authority, "retry");
					const before = factory({ action: "inspect", factory_id: factoryId });
					const resolved = resolveInputTarget(before.queue, rawInput, { exact: exactMode, verb: "retry" });
					if (!resolved.ok) throw new Error(resolved.error);
					const matchedInput = resolved.match;
					const inputId = matchedInput.input_id;
					const inputAttempts = before.attempts.filter(item => item.input_id === inputId);
					let attempt: typeof before.attempts[number] | undefined;
					if (explicitAttemptId !== undefined) {
						attempt = inputAttempts.find(item => item.attempt_id === explicitAttemptId);
					} else {
						const retryable = inputAttempts
							.filter(item => item.retry_eligibility?.eligible === true)
							.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
						attempt = retryable[0];
						if (!attempt) {
							if (inputAttempts.length === 0) {
								throw new Error(`Nothing to retry for #${matchedInput.queue_position} ${matchedInput.reference} (${inputId}): this input has no launch attempts yet (disposition: ${matchedInput.disposition}).`);
							}
							const latest = [...inputAttempts].sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))[0]!;
							const reason = latest.retry_eligibility?.reason ?? `latest attempt ${latest.attempt_id} is ${latest.state}`;
							throw new Error(`Nothing to retry for #${matchedInput.queue_position} ${matchedInput.reference} (${inputId}): ${reason}`);
						}
					}
					if (!attempt?.retry_eligibility?.eligible) throw new Error(attempt?.retry_eligibility?.reason ?? "Exact attempt is not eligible for retry");
					const previousAttemptId = attempt.attempt_id;
					const target = factory({ action: "publication_target", factory_id: factoryId });
					const replaceNote = attempt.retry_eligibility.replaces_pending_restart
						? " This replaces the unreadable pending restart (marked discarded; it still counts toward max_restarts) and launches with an unavailable-report notice."
						: "";
					const briefPreview = sanitizeBriefPreview(matchedInput.brief);
					const confirmed = await ctx.ui.confirm("Retry proven unreleased launch?", `Factory ${target.name} (${factoryId}), queue number ${matchedInput.queue_position}, reference ${matchedInput.reference}, input ${inputId}, brief: ${briefPreview || "(empty brief)"}, prior attempt ${previousAttemptId}. This keeps the same accepted brief, bound version and FIFO position; it creates a new attempt and request. Both holds are transferred atomically. Only durable proof of non-release is retryable.${replaceNote}`);
					if (!confirmed) return;
					assertLiveAuthority(ctx, authority, capturedBinding);
					const after = factory({ action: "inspect", factory_id: factoryId });
					const revalidated = after.attempts.find(item => item.attempt_id === previousAttemptId && item.input_id === inputId);
					if (!revalidated?.retry_eligibility?.eligible) throw new Error(revalidated?.retry_eligibility?.reason ?? "Retry eligibility changed; inspect again");
					const { env: serviceEnv, home: serviceHome } = service.getEnvironment();
					const agentDir = piAgentDir(serviceEnv, serviceHome);
					const assertAuthorityAndTrust = (projectCwd?: string) => { assertLiveAuthority(ctx, authority, capturedBinding); assertProjectTrusted(ctx, agentDir, projectCwd); };
					assertAuthorityAndTrust();
					const launched = await factory({ action: "retry_launch", factory_id: factoryId, authority, input_id: inputId, previous_attempt_id: previousAttemptId, confirmed: true, assertAuthorityAndTrust });
					if (!daemonMode && !inAgentSession()) { try { await graphs.attach(launched.task_id, ctx, service.status(launched.task_id, ctx.cwd), { pruneFinished: true }); } catch { /* launch already committed */ } }
					if (launched.restart) {
						const r = launched.restart;
						ctx.ui.notify(`Launched restart ${r.restart_seq}/${r.max_restarts} (${r.remaining_restarts} remaining) for input ${launched.input_id} as run ${launched.task_id} (from ${r.from_attempt_id}: ${r.reason}).`, "info");
					}
					const { manifest, ...summaryResult } = launched;
					const retryPayload = { ...summaryResult, manifest: publicManifest(manifest) };
					ctx.ui.notify(JSON.stringify(retryPayload, null, 2), "info");
					return retryPayload;
				}
				if (action === "cancel") {
					if (options.controlRequest && rest.length === 0) {
						if (inAgentSession()) throw new Error("Factory cancellation cannot run from a Bootstrap worker session");
						const authority = ensureAuthority(ctx);
						const factories: FactoryChoiceItem[] = [];
						for (const item of factory({ action: "list" })) {
							if (item.deleted) continue;
							try {
								assertDaemonManagesFactory(item.factory_id, item.name, authority, "cancel");
								const view = factory({ action: "inspect", factory_id: item.factory_id });
								const held = heldReleasedAttempt(view);
								if (!held) continue;
								factories.push({
									factory_id: item.factory_id,
									factory_name: view.factory.name,
									detail: `running ${held.task_id.length > 9 ? `…${held.task_id.slice(-8)}` : held.task_id}`,
								});
							} catch { /* not managed by this daemon */ }
						}
						const payload: FactoryChoices = {
							factories,
							empty_message: "No daemon-managed factories have a running input to cancel.",
						};
						return payload;
					}
					const { factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory cancel <factory>", args: 1, subject: "cancellation", needsUi: true });
					assertDaemonManagesFactory(factoryId, factoryName, authority, "cancel");
					const view = factory({ action: "inspect", factory_id: factoryId });
					const held = heldReleasedAttempt(view);
					if (!held) throw new Error("No released run holds this factory's capacity");
					const result = await factory({
						action: "cancel_run", factory_id: factoryId, input_id: held.input_id, attempt_id: held.attempt_id, task_id: held.task_id, authority,
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
						confirm: target => ctx.ui.confirm("Cancel factory run?", `Factory ${factoryName} (${factoryId}), input ${target.input_id}, attempt ${target.attempt_id}, run ${target.task_id}, version ${target.bound_version}. ${target.consequences}`),
					});
					ctx.ui.notify(result.cancelled ? `Cancellation requested for ${result.target.task_id}. Use /factory inspect ${factoryId} to watch settlement; capacity stays held until the run settles. If the worker never acknowledges, the hold needs operator clearance.` : "Cancellation declined; nothing changed", "info");
					return result;
				}
				if (action === "clear") {
					const control = options.controlRequest;
					if (control && rest.length === 0) {
						if (inAgentSession()) throw new Error("Factory hold clearance cannot run from a Bootstrap worker session");
						const authority = ensureAuthority(ctx);
						const factories: FactoryChoiceItem[] = [];
						const ineligible: ClearIneligibleHold[] = [];
						for (const item of factory({ action: "list" })) {
							if (item.deleted) continue;
							let view;
							try {
								view = factory({ action: "inspect", factory_id: item.factory_id });
							} catch {
								continue;
							}
							const held = heldReleasedAttempt(view);
							if (!held) continue;
							try {
								assertDaemonManagesFactory(item.factory_id, item.name, authority, "clear");
							} catch (error) {
								ineligible.push({ factory_id: item.factory_id, factory_name: view.factory.name, reason: errorMessage(error) });
								continue;
							}
							if (held.clearance_eligibility?.eligible) {
								const shortRun = held.task_id.length > 9 ? `…${held.task_id.slice(-8)}` : held.task_id;
								factories.push({
									factory_id: item.factory_id,
									factory_name: view.factory.name,
									detail: `eligible hold on ${shortRun}`,
								});
							} else {
								ineligible.push({
									factory_id: item.factory_id,
									factory_name: view.factory.name,
									reason: held.clearance_eligibility?.reason ?? "Hold is not eligible for operator clearance",
								});
							}
						}
						const payload: ClearChoices = {
							factories,
							ineligible,
							empty_message: ineligible.length > 0
								? "No held factories are currently eligible for operator clearance."
								: "No released runs hold capacity in any factory.",
						};
						return payload;
					}
					const { factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory clear <factory>", args: 1, subject: "hold clearance", needsUi: true });
					const view = factory({ action: "inspect", factory_id: factoryId });
					const held = heldReleasedAttempt(view);
					if (!held) {
						const unreleased = view.attempts.find(item => !item.historical && !item.release_authorized);
						if (unreleased?.retry_eligibility?.eligible) {
							throw new Error(`No released run holds this factory's capacity; attempt ${unreleased.attempt_id} is proven not released and eligible for /factory retry ${factoryId} ${unreleased.input_id} ${unreleased.attempt_id}`);
						}
						if (unreleased?.state === "failed_before_release") {
							throw new Error(`No released run holds this factory's capacity; attempt ${unreleased.attempt_id} failed before release (${unreleased.retry_eligibility?.reason ?? "non-release not yet proven"}). Run /factory settle ${factoryId} once its nodes exit (or exit Pi and run /factory takeover ${factoryId} if the launch was interrupted), then /factory retry`);
						}
						if (unreleased?.state === "reserved") {
							throw new Error(`No released run holds this factory's capacity; attempt ${unreleased.attempt_id} is still reserved (the original launch may still release). Exit the original Pi session and run /factory takeover ${factoryId} if it died`);
						}
						throw new Error("No released run holds this factory's capacity");
					}
					if (!held.clearance_eligibility?.eligible) {
						throw new Error(`Clearance refused for ${factoryName} (${factoryId}): ${held.clearance_eligibility?.reason ?? "Hold is not eligible for operator clearance"}`);
					}
					if (control?.answers?.check_only === true) {
						return {
							eligible: true,
							factory_id: factoryId,
							factory_name: factoryName,
							input_id: held.input_id,
							attempt_id: held.attempt_id,
							task_id: held.task_id,
						};
					}
					const clearance = control ? {
						reason: requireControlText(control, "reason"),
						evidence: requireControlText(control, "evidence"),
						acknowledged_unknown_effects: true as const,
					} : undefined;
					if (control && control.answers?.acknowledged_unknown_effects !== true) {
						throw new Error("Clearance requires --acknowledge-unknown-effects: the original run may have changed the checkout in ways that are not recorded, and clearing does not resolve them.");
					}
					const result = await factory({
						action: "clear_hold", factory_id: factoryId, input_id: held.input_id, attempt_id: held.attempt_id, task_id: held.task_id, authority,
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
						confirm: async target => {
							const acknowledgement = clearance ? " The original run may have left unrecorded changes; this clearance does not resolve those effects." : "";
							const confirmed = await ctx.ui.confirm("Clear uncertain capacity hold?", `Factory ${factoryName} (${factoryId}), input ${target.input_id}, attempt ${target.attempt_id}, run ${target.task_id}, version ${target.bound_version}, checkout ${target.canonical_checkout}. Holds taken: factory ${target.holds.factory_held_at}, checkout ${target.holds.checkout_held_at}. Missing or contradictory: ${target.missing_or_contradictory.join("; ")}. ${target.missing_or_contradictory.some(item => /liveness cannot be determined/.test(item)) ? "WARNING: the worker's liveness could not be determined; verify its process is not running before confirming. " : ""}${target.action} ${target.consequences}${acknowledgement}`);
							if (!confirmed) return undefined;
							if (clearance) return clearance;
							const reason = await ctx.ui.input("Reason for clearing this hold", "why is clearing safe now");
							if (!reason?.trim()) return undefined;
							const evidence = await ctx.ui.input("Evidence that the original work cannot resume", "for example: process stopped, host rebooted and checkout verified");
							if (!evidence?.trim()) return undefined;
							const acknowledged = await ctx.ui.confirm("Acknowledge unknown past effects?", "The original run may have changed the checkout in ways that are not recorded, and clearing does not resolve them. Acknowledge to record the clearance.");
							return acknowledged ? { reason, evidence, acknowledged_unknown_effects: true } : undefined;
						},
					});
					const diagSuffix = result.retirement_diagnostics?.length
						? ` Diagnostics: ${result.retirement_diagnostics.map(d => d.reason).join("; ")}. Fix the underlying issue and re-run /factory settle ${factoryId} to retry checkout-hold retirement.`
						: "";
					ctx.ui.notify(
						result.cleared
							? `Hold cleared for ${result.target.task_id}: both holds released, the input is retired and nothing was launched. Its recorded outcome is unchanged; submit a new brief to repeat it.${diagSuffix}`
							: "Clearance declined; nothing changed",
						result.cleared && result.retirement_diagnostics?.length ? "warning" : "info",
					);
					return result;
				}
				if (action === "recover-node") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory recover-node <factory> <node-id>", args: [2, 2], subject: "node hold recovery", needsUi: false });
					const nodeId = rest[1]!;
					const view = factory({ action: "inspect", factory_id: factoryId });
					const held = heldReleasedAttempt(view);
					if (!held) throw new Error("No released run holds this factory's capacity");
					const result = await factory({
						action: "recover_node_hold",
						factory_id: factoryId,
						input_id: held.input_id,
						attempt_id: held.attempt_id,
						task_id: held.task_id,
						node_id: nodeId,
						authority,
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
					});
					ctx.ui.notify(
						result.recovered
							? `Recovered stopped node ${result.node_id} (${result.instance_id}): ${result.reason}. Settled ${result.settled_successions} uncertain succession(s); independent siblings may proceed and the run can settle as failed/blocked without automatic Restart.`
							: `Node hold recovery refused for ${result.node_id}: ${result.reason}`,
						result.recovered ? "info" : "warning",
					);
					return result;
				}
				if (action === "redeliver") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory redeliver <factory> <successor-node> [source-node]", args: [2, 3], subject: "redelivery", needsUi: false });
					const report = await factory({
						action: "redeliver_handoff", factory_id: factoryId, authority, agent: rest[1], ...(rest[2] ? { source: rest[2] } : {}),
						wake: commandWakeViaComs(ctx),
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
					});
					ctx.ui.notify(JSON.stringify(report, null, 2), "info");
					return report;
				}
				if (action === "requests") {
					if (rest.length !== 1) throw new Error("Usage: /factory requests <factory>");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					const requests = factory({ action: "requests", factory_id: factoryId });
					const deletionState = readFactoryDeletion(factoryStore, factoryId);
					if (deletionState?.deletion) {
						ctx.ui.notify(
							formatDeletedFactoryError(
								deletionState,
								deletionState.deletion.deleted_at,
								deletionState.actor_label ?? deletionState.deletion.deleted_by.incarnation_id,
								true,
							).message,
							"info",
						);
					}
					try {
						const pendingProposals = factory({ action: "proposals", factory_id: factoryId }).filter(p => p.outcome === "pending");
						if (pendingProposals.length > 0) {
							ctx.ui.notify(
								`${pendingProposals.length} pending constraint proposal(s): ${pendingProposals.map(p => `${p.proposal_id} (/factory review-proposal ${factoryId} ${p.proposal_id})`).join(", ")}`,
								"warning",
							);
						}
					} catch {
						// Requests inspection remains independent when proposal evidence is unavailable (for example pre-v12).
					}
					ctx.ui.notify(JSON.stringify(requests, null, 2), "info");
					return requests;
				}
				if (action === "proposals") {
					if (rest.length !== 1) throw new Error("Usage: /factory proposals <factory>");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					const proposals = factory({ action: "proposals", factory_id: factoryId });
					ctx.ui.notify(JSON.stringify(proposals, null, 2), "info");
					return proposals;
				}
				if (action === "review-proposal") {
					const { factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory review-proposal <factory> <proposal-id>", args: 2, subject: "constraint proposal review", needsUi: true });
					const proposalId = validateFactoryToken(rest[1], "proposal_id");
					const proposal = factory({ action: "proposals", factory_id: factoryId }).find(item => item.proposal_id === proposalId);
					if (!proposal) throw new Error(`Constraint proposal not found: ${proposalId}`);
					if (proposal.outcome !== "pending") {
						throw new Error(`Proposal ${proposalId} is already ${proposal.outcome}; only pending proposals can be reviewed`);
					}
					const checkout = proposal.canonical_checkout;
					if (!checkout) throw new Error("Canonical checkout path is unavailable for reviewing this constraint proposal");
					const confirmChoice = "Confirm and write to .pi/constraints.json";
					const rejectChoice = "Reject proposal";
					const runCheckChoice = "Run check";
					const leaveChoice = "Leave pending";
					// Only the project's declared allow-list can name a command; the proposal is never consulted.
					let checks: HeldOutCheck[] = [];
					try { checks = readHeldOutChecks(checkout); }
					catch (error) { ctx.ui.notify(`Held-out checks unavailable: ${errorMessage(error)}`, "warning"); }
					let checkEvidence: string | undefined;
					let expectedBinding: ConstraintConfirmationBinding;
					let picked: string | undefined;
					for (;;) {
						const beforeSnap = constraintsFileSnapshotState(checkout);
						const activeDoc = readProjectConstraints(checkout);
						const activeConstraints = (activeDoc?.entries ?? []).filter(entry => entry.status === "active").map(entry => ({ id: entry.id, text: entry.text }));
						const summary = formatConstraintReview({
							action: proposal.proposal_action,
							factoryId,
							factoryName,
							proposalId: proposal.proposal_id,
							text: proposal.text,
							constraintId: proposal.target_constraint_id ?? proposal.assigned_constraint_id,
							provenance: proposal.provenance,
							conflictingIds: proposal.conflicting_ids,
							activeConstraints,
						});
						expectedBinding = {
							proposal_id: proposal.proposal_id,
							normalized_text_digest: proposal.normalized_text_digest,
							factory_id: factoryId,
							canonical_checkout: checkout,
							action: proposal.proposal_action,
							constraints_file_digest: beforeSnap.digest,
						};
						picked = await ctx.ui.select(checkEvidence ? `${summary}\n\n${checkEvidence}` : summary, [confirmChoice, rejectChoice, ...(checks.length ? [runCheckChoice] : []), leaveChoice]);
						if (picked !== runCheckChoice || !checks.length) break;
						const labels = checks.map(formatHeldOutCheckLabel);
						const label = await ctx.ui.select(`Run which held-out check in ${checkout}?`, [...labels, "Back"]);
						const check = label === undefined ? undefined : checks[labels.indexOf(label)];
						if (!check) continue;
						assertLiveAuthority(ctx, authority, capturedBinding);
						try {
							const { env: serviceEnv, home: serviceHome } = service.getEnvironment();
							assertProjectTrusted(ctx, piAgentDir(serviceEnv, serviceHome), checkout, "Held-out check");
							const confirmed = await ctx.ui.confirm(
								`Run held-out check "${check.name}"?`,
								formatHeldOutCheckConfirmDetail(check, checkout),
							);
							if (!confirmed) continue;
							assertLiveAuthority(ctx, authority, capturedBinding);
							ctx.ui.notify(`Running held-out check "${check.name}" (timeout ${check.timeoutMs}ms)…`, "info");
							checkEvidence = formatHeldOutCheckResult(await runHeldOutCheck({ checkout, check, proposalId }));
						} catch (error) {
							checkEvidence = errorMessage(error);
							ctx.ui.notify(checkEvidence, "warning");
						}
					}
					if (picked === undefined || picked === leaveChoice) {
						ctx.ui.notify(`Proposal ${proposalId} left pending`, "info");
						return;
					}
					assertLiveAuthority(ctx, authority, capturedBinding);
					if (picked === confirmChoice) {
						const res = await factory({
							action: "confirm_constraint",
							factory_id: factoryId,
							proposal_id: proposalId,
							authority,
							expected_binding: expectedBinding,
							assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
							confirm: async (target: Readonly<ConstraintConfirmationTarget>) => {
								assertLiveAuthority(ctx, authority, capturedBinding);
								const detail = formatConstraintReview({
									action: target.action,
									factoryId: target.factory_id,
									factoryName: target.factory_name,
									proposalId: target.proposal_id,
									text: target.text,
									constraintId: target.constraint_id ?? target.assigned_constraint_id,
									provenance: target.provenance,
									conflictingIds: target.conflicting_ids,
									activeConstraints: target.active_constraints,
								});
								return await ctx.ui.confirm(`Confirm constraint ${target.action} (${target.proposal_id})?`, checkEvidence ? `${detail}\n\n${checkEvidence}` : detail);
							},
						});
						ctx.ui.notify(
							res.confirmed
								? `Proposal ${proposalId} confirmed${res.replayed ? " (already recorded)" : ""} and synced to .pi/constraints.json.`
								: `Proposal ${proposalId} confirmation cancelled; it stays pending.`,
							"info",
						);
						return res;
					}
					if (picked === rejectChoice) {
						const reason = await ctx.ui.input("Rejection reason (optional; Esc leaves proposal pending)", "");
						if (reason === undefined) {
							ctx.ui.notify(`Proposal ${proposalId} left pending`, "info");
							return;
						}
						assertLiveAuthority(ctx, authority, capturedBinding);
						const { constraints_file_digest: _ignored, ...rejectBinding } = expectedBinding;
						const res = await factory({
							action: "reject_constraint",
							factory_id: factoryId,
							proposal_id: proposalId,
							authority,
							expected_binding: rejectBinding,
							assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
							confirm: async () => ({ confirmed: true, ...(reason.trim() ? { reason: reason.trim() } : {}) }),
						});
						ctx.ui.notify(
							res.rejected
								? `Proposal ${proposalId} rejected${res.replayed ? " (already recorded)" : ""}.`
								: `Proposal ${proposalId} rejection cancelled.`,
							"info",
						);
						return res;
					}
					throw new Error("Choose Confirm, Reject, or Leave pending");
				}
				if (action === "retire-constraint") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory retire-constraint <factory> <constraint-id>", args: 2, subject: "constraint retirement", needsUi: true });
					const constraintId = validateFactoryToken(rest[1], "constraint_id");
					const res = await factory({
						action: "retire_constraint",
						factory_id: factoryId,
						constraint_id: constraintId,
						authority,
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
						confirm: async (target: Readonly<ConstraintConfirmationTarget>) => {
							assertLiveAuthority(ctx, authority, capturedBinding);
							const detail = formatConstraintReview({
								action: "retire",
								factoryId: target.factory_id,
								factoryName: target.factory_name,
								proposalId: target.proposal_id,
								text: target.text,
								constraintId: target.constraint_id,
								provenance: target.provenance,
								conflictingIds: target.conflicting_ids,
								activeConstraints: target.active_constraints,
							});
							if (!await ctx.ui.confirm(`Retire learned constraint ${constraintId}?`, detail)) return false;
							const reason = await ctx.ui.input("Reason for retiring constraint (required; Esc cancels)", "");
							if (reason === undefined || !reason.trim()) return false;
							return { reason: reason.trim() };
						},
					});
					ctx.ui.notify(
						res.retired
							? `Constraint ${constraintId} retired in .pi/constraints.json.`
							: `Retirement of ${constraintId} cancelled.`,
						"info",
					);
					return res;
				}
				if (action === "resolve-conflict") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory resolve-conflict <factory> <proposal-id>", args: 2, subject: "constraint conflict resolution", needsUi: true });
					const proposalId = validateFactoryToken(rest[1], "proposal_id");
					const res = await factory({
						action: "resolve_constraint_conflict",
						factory_id: factoryId,
						proposal_id: proposalId,
						authority,
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
						confirm: async (target: Readonly<ConstraintConflictTarget>): Promise<ConstraintConflictDecision> => {
							assertLiveAuthority(ctx, authority, capturedBinding);
							const currentLines = target.current_constraints.length > 0
								? target.current_constraints.map(c => `  - ${c.id} [${c.status}]: ${c.text}`).join("\n")
								: "  (empty)";
							const intendedLine = target.intended_entry
								? `  + ${target.intended_entry.id} [${target.intended_entry.status}]: ${target.intended_entry.text}`
								: `  ! Cannot re-apply automatically: ${target.reapply_error ?? "invalid against current file"}`;
							const diffText = [
								`Factory: ${target.factory_name} (${target.factory_id})`,
								`Constraint conflict for ${target.proposal_id} (${target.action})`,
								`Conflict: ${target.conflict_reason}`,
								`Current .pi/constraints.json (${target.current_constraints_digest}):`,
								currentLines,
								"Intended change:",
								intendedLine,
							].join("\n");
							const reconfirmChoice = "Re-confirm against current .pi/constraints.json";
							const abandonChoice = "Abandon confirmation (leave .pi/constraints.json untouched)";
							const cancelChoice = "Cancel (keep conflict)";
							const options = target.reapply_error ? [abandonChoice, cancelChoice] : [reconfirmChoice, abandonChoice, cancelChoice];
							const picked = await ctx.ui.select(diffText, options);
							if (picked === undefined || picked === cancelChoice) return "cancel";
							assertLiveAuthority(ctx, authority, capturedBinding);
							if (picked === reconfirmChoice) {
								const ok = await ctx.ui.confirm(`Re-confirm ${target.proposal_id} onto current .pi/constraints.json?`, diffText);
								return ok ? { resolution: "reconfirm" } : "cancel";
							}
							if (picked === abandonChoice) {
								const reason = await ctx.ui.input("Abandonment reason (optional; Esc cancels)", "");
								if (reason === undefined) return "cancel";
								return { resolution: "abandon", ...(reason.trim() ? { reason: reason.trim() } : {}) };
							}
							return "cancel";
						},
					});
					ctx.ui.notify(
						res.resolved
							? (res.auto_resolved
								? `Proposal ${proposalId} conflict auto-resolved (${res.constraints_digest}); .pi/constraints.json already matched.`
								: res.resolution === "abandon"
								? `Proposal ${proposalId} conflict abandoned${res.replayed ? " (already abandoned)" : ""}; .pi/constraints.json left untouched and factory unblocked.`
								: `Proposal ${proposalId} conflict re-confirmed${res.replayed ? " (already synced)" : ""} and synced to .pi/constraints.json.`)
							: `Conflict resolution for ${proposalId} cancelled.`,
						"info",
					);
					return res;
				}
				if (action === "wake") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory wake <factory> <request-id>", args: 2, subject: "direction wake-up", needsUi: false });
					const item = factory({ action: "redeliver_response", factory_id: factoryId, request_id: rest[1], authority, assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding) });
					ctx.ui.notify(`Wake-up published for the saved response to ${item.request_id}; this does not prove consumption. Check /factory requests ${factoryId}.`, "info");
					return item;
				}
				if (action === "respond") {
					const control = options.controlRequest;
					if (control && control.answers?.list_choices === true) {
						if (inAgentSession()) throw new Error("Factory response cannot run from a Bootstrap worker session");
						const authority = ensureAuthority(ctx);
						const targetFilter = rest[0] !== undefined ? resolveFactoryTarget(rest[0]) : undefined;
						if (targetFilter) assertNotDeleted(targetFilter.factoryId);
						const reqFilter = rest[1] !== undefined ? validateFactoryToken(rest[1], "request_id") : undefined;
						const list = targetFilter
							? [{ factory_id: targetFilter.factoryId, name: targetFilter.factoryName }]
							: factory({ action: "list" }).filter(item => !item.deleted).map(item => ({ factory_id: item.factory_id, name: item.name }));
						const requests: RespondRequestChoice[] = [];
						for (const fac of list) {
							try {
								assertDaemonManagesFactory(fac.factory_id, fac.name, authority, "respond");
							} catch (error) {
								if (targetFilter) throw error;
								continue;
							}
							let facRequests;
							try {
								facRequests = factory({ action: "requests", factory_id: fac.factory_id });
							} catch {
								continue;
							}
							for (const item of facRequests) {
								if (reqFilter && item.request_id !== reqFilter) continue;
								if (item.state !== "pending" || !item.can_respond) continue;
								requests.push({
									factory_id: fac.factory_id,
									factory_name: fac.name,
									request_id: item.request_id,
									node_id: item.node_id,
									question: item.question,
									reason: item.reason,
									choices: item.choices.map(c => ({ choice_id: c.choice_id, label: c.label, ...(c.route ? { route: c.route } : {}) })),
									...(item.recommendation ? { recommendation: { choice_id: item.recommendation.choice_id, ...(item.recommendation.rationale ? { rationale: item.recommendation.rationale } : {}) } } : {}),
									exhaustion: Boolean(item.exhaustion),
									can_decline: !item.exhaustion,
								});
							}
						}
						if (reqFilter && requests.length === 0) {
							throw new Error(`No actionable pending request matched "${reqFilter}"${targetFilter ? ` in ${targetFilter.factoryName} (${targetFilter.factoryId})` : ""}.`);
						}
						const payload: RespondChoices = {
							requests,
							empty_message: targetFilter
								? `No actionable pending Direction requests in ${targetFilter.factoryName} (${targetFilter.factoryId}).`
								: "No actionable pending Direction requests in any daemon-managed factory.",
						};
						return payload;
					}
					const { factoryId, factoryName, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory respond <factory> <request-id>", args: 2, subject: "response", needsUi: true });
					const requestId = validateFactoryToken(rest[1], "request_id");
					const item = factory({ action: "requests", factory_id: factoryId }).find(candidate => candidate.request_id === requestId);
					if (!item) throw new Error(`Request not found: ${requestId}`);
					if (item.state !== "pending") throw new Error(`Request ${requestId} is ${item.state}${item.response_recorded ? " with a recorded response" : ""}; only a pending request can be answered`);
					if (!item.can_respond) throw new Error(`Request ${requestId} is not actionable: ${item.recovery_reason}`);
					const choiceLabel = (choice: (typeof item.choices)[number]) => `${choice.choice_id}: ${choice.label}${choice.route === "approve" ? " (binds this attempt to approval; requires a valid result)" : choice.route === "reject" ? " (binds this attempt to rejection; requires a valid result)" : ""}${item.recommendation?.choice_id === choice.choice_id ? " (recommended)" : ""}`;
					const decline = "Decline (explicit; not approval)";
					const leave = "Leave unanswered (stays pending)";
					const context = [`Factory: ${factoryName} (${factoryId})`, `${item.node_id} asks: ${item.question}`, `Reason: ${item.reason}`, ...(item.risk_lane ? [`Risk lane: ${formatRiskLaneSummary(item.risk_lane)}`] : []), ...(item.evidence.length ? [`Evidence: ${item.evidence.join("; ")}`] : []), ...(item.recommendation ? [`Recommendation: ${item.recommendation.choice_id}${item.recommendation.rationale ? ` (${item.recommendation.rationale})` : ""}`] : [])].join("\n");
					const cap = item.revision;
					const revisionWarning = cap ? `\nRevision capacity: ${cap.remaining_iterations} whole iteration(s); ${cap.loop_revisions_remaining} loop revision(s) and ${cap.run_attempts_remaining} run attempt(s) left, ${cap.attempts_per_iteration} needed per iteration. ${cap.blocked_by ? `Blocked by ${cap.blocked_by === "loop_limit" ? "the loop revision limit" : "the run attempt budget"}; rejection will not revise. ` : "Capacity is rechecked at routing. "}Plan on_exhausted: ${cap.on_exhausted}.` : "";
					let picked: string | undefined;
					if (control) {
						const choiceId = controlText(control, "choice_id");
						const declining = control.answers?.decline === true;
						const offered = item.choices.find(candidate => candidate.choice_id === choiceId);
						if (declining ? choiceId !== undefined || Boolean(item.exhaustion) : !offered) {
							throw new Error(`Choose an offered choice${item.exhaustion ? " (exhaustion requests cannot be declined)" : " or explicitly decline"}.\n${context}${revisionWarning}\n${item.choices.map(choiceLabel).join("\n")}`);
						}
						picked = offered ? choiceLabel(offered) : decline;
						const needsBrief = Boolean(item.exhaustion && choiceId === "retry");
						if (needsBrief) requireControlText(control, "brief");
						else if (control.answers?.brief !== undefined) throw new Error("This choice does not accept a new brief");
						if (controlText(control, "guidance") !== undefined && item.exhaustion) throw new Error("Exhaustion decisions do not accept guidance; use a new brief for retry");
					} else {
						picked = await ctx.ui.select(context + revisionWarning, [...item.choices.map(choiceLabel), ...(item.exhaustion ? [] : [decline]), leave]);
					}
					if (picked === undefined || picked === leave) { ctx.ui.notify(`Request ${requestId} left unanswered; it stays pending`, "info"); return; }
					const choice = item.choices.find(candidate => choiceLabel(candidate) === picked);
					if (item.exhaustion) {
						if (!choice) throw new Error("Choose one of the presented exhaustion actions");
						const { factory_id, input_id, task_id, request_id, node_attempt_id, exhaustion } = item;
						const target = { factory_id, input_id, task_id, request_id, node_attempt_id, exhaustion, choice: choice.choice_id };
						let newBrief: string | undefined;
						if (control) {
							newBrief = controlText(control, "brief");
							const consequence = newBrief !== undefined
								? "Queues a separate FIFO input using the current published definition; the original run is not restarted."
								: "Records the decision only; it does not cancel, undo effects, free a hold, or grant authority to work on an occupied checkout.";
							if (!await ctx.ui.confirm(`${choice.label}?`, `${context}${revisionWarning}\nInput ${input_id}, run ${task_id}, review ${node_attempt_id}, request ${request_id}. ${consequence}`)) return;
						} else if (choice.choice_id === "retry") {
							newBrief = await openBriefEditor(ctx, "New brief for a separate FIFO submission", "Uses the current published definition. Esc leaves the request unanswered.");
							if (newBrief === undefined) return;
						} else if (!await ctx.ui.confirm(`${choice.label}?`, `Factory ${factoryName} (${factory_id}), input ${input_id}, run ${task_id}, review ${node_attempt_id}, request ${request_id}. This records your decision only; it does not cancel, undo effects, free a hold, or grant authority to work on an occupied checkout.`)) return;
						assertLiveAuthority(ctx, authority, capturedBinding);
						const saved = factory({ action: "respond_request", factory_id: factoryId, request_id: requestId, authority,
							response: { kind: "choice", choice_id: choice.choice_id }, newBrief,
							confirmExhaustion: observed => JSON.stringify(observed) === JSON.stringify(target),
							assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
						});
						ctx.ui.notify(saved.retry_receipt ? `Decision recorded. New input ${saved.retry_receipt.input_id} queued at position ${saved.retry_receipt.queue_position}; the original run was not restarted.` : "Exhaustion decision recorded. No original work was restarted or discarded.", "info");
						return saved;
					}
					const guidanceInput = control ? controlText(control, "guidance") ?? "" : await ctx.ui.input("Optional guidance within the assignment and route (empty for none; Esc leaves the request unanswered)", "");
					if (guidanceInput === undefined) { ctx.ui.notify(`Request ${requestId} left unanswered; it stays pending`, "info"); return; }
					const guidance = guidanceInput.trim();
					if (control) {
						if (!await ctx.ui.confirm("Record direction response?", `${context}${revisionWarning}\nRun ${item.task_id}, request ${requestId}.\nAnswer: ${picked}`)) return;
					}
					assertLiveAuthority(ctx, authority, capturedBinding);
					const result = factory({
						action: "respond_request", factory_id: factoryId, request_id: requestId, authority,
						response: { kind: choice ? "choice" : "decline", ...(choice ? { choice_id: choice.choice_id } : {}), ...(guidance ? { guidance } : {}) },
						assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding),
					});
					ctx.ui.notify(`${result.replayed ? "Response was already recorded" : "Response recorded"}; the waiting attempt continues only when it consumes it (consumption: ${result.request.consumption}). Check /factory requests ${factoryId}.`, "info");
					return result;
				}
				if (action === "settle") {
					const { factoryId, capturedBinding, authority } = beginManagerCommand(ctx, rest, { usage: "/factory settle <factory>", args: 1, subject: "settlement", needsUi: false });
					const result = await factory({ action: "settle_run", factory_id: factoryId, authority, assertAuthority: () => assertLiveAuthority(ctx, authority, capturedBinding) });
					if (result.retirement_diagnostics?.length) {
						ctx.ui.notify(`Checkout-hold / retirement diagnostics: ${result.retirement_diagnostics.map(d => `${d.task_id}: ${d.reason}`).join("; ")}. Fix the underlying issue and re-run /factory settle ${factoryId} to retry.`, "warning");
					}
					if (result.restart_exhausted) {
						const ex = result.restart_exhausted;
						const triggerPhrase = ex.trigger === "launch_not_released" ? "launch not released" : `${ex.trigger === "run_blocked" ? "blocked" : "failed"} run`;
						const outcomePhrase = result.proven_not_released ? "input waits for operator" : "input settled without restarting";
						ctx.ui.notify(`Restart limit used up (${ex.used_restarts}/${ex.max_restarts}) after ${triggerPhrase} (${ex.reason}); ${outcomePhrase}.`, "warning");
					} else if (result.restart_unavailable_reason) {
						ctx.ui.notify(`Restart skipped: ${result.restart_unavailable_reason}`, "warning");
					} else if (result.restart_pending) {
						const r = result.restart_pending;
						ctx.ui.notify(`Restart ${r.restart_seq}/${r.max_restarts} pending (${Math.max(0, r.max_restarts - r.restart_seq + 1)} remaining, trigger: ${r.trigger}).`, "info");
					}
					ctx.ui.notify(result.proven_not_released ? `Non-release proven: ${result.reason}` : JSON.stringify(result, null, 2), "info");
					return result;
				}
				if (action === "launch") {
					if (rest.length !== 1) throw new Error("Usage: /factory launch <factory>");
					if (inAgentSession()) throw new Error("Factory launch cannot run from a Bootstrap worker session");
					if (!ctx.hasUI) throw new Error("Factory launch requires an interactive Pi session with a UI; use /factory launch <factory> interactively");
					const { factoryId } = resolveFactoryTarget(rest[0]);
					assertNotDeleted(factoryId);
					const capturedBinding = currentBinding(ctx);
					const authority = ensureAuthority(ctx);
					const { env: serviceEnv, home: serviceHome } = service.getEnvironment();
					const agentDir = piAgentDir(serviceEnv, serviceHome);
					const assertAuthorityAndTrust = (projectCwd?: string) => {
						assertLiveAuthority(ctx, authority, capturedBinding);
						assertProjectTrusted(ctx, agentDir, projectCwd);
					};
					assertAuthorityAndTrust();
					const launched = await factory({
						action: "launch",
						factory_id: factoryId,
						authority,
						assertAuthorityAndTrust,
					});
					if (!inAgentSession()) {
						try { await graphs.attach(launched.task_id, ctx, service.status(launched.task_id, ctx.cwd), { pruneFinished: true }); } catch { /* launch already committed */ }
					}
					if (launched.restart) {
						const r = launched.restart;
						ctx.ui.notify(`Launched restart ${r.restart_seq}/${r.max_restarts} (${r.remaining_restarts} remaining) for input ${launched.input_id} as run ${launched.task_id} (from ${r.from_attempt_id}: ${r.reason}).`, "info");
					}
					const { manifest, ...summaryResult } = launched;
					const launchPayload = { ...summaryResult, manifest: publicManifest(manifest) };
					ctx.ui.notify(JSON.stringify(launchPayload, null, 2), "info");
					return launchPayload;
				}
				throw new Error("Usage: /factory [list | inspect <factory> [version] | queue <factory> [--open | --all] [--json] | metrics <factory> [--json] | outcome <factory> <input-id> <merged|reverted|abandoned|escaped-defect> [note] | receipt <factory> <reference> | viewer [stop | status] | publish | update <factory> | restore <factory> <version> | add <factory> | resume <factory> | takeover <factory> | stop <factory> | discard [factory [input-id]] | delete <factory> | submit <factory> [reference] | launch <factory> | retry <factory> <input-id> <previous-attempt-id> | cancel <factory> | settle <factory> | clear <factory> | redeliver <factory> <successor-node> [source-node] | requests <factory> | respond <factory> <request-id> | wake <factory> <request-id> | proposals <factory> | review-proposal <factory> <proposal-id> | retire-constraint <factory> <constraint-id> | resolve-conflict <factory> <proposal-id>]");
	};

	pi.registerCommand("factory", {
		description: "Discover, inspect, publish, update or restore versions, explicitly resume management, submit plain-text briefs, launch the FIFO head, retry an unreleased launch, discard an unstarted input, failed launch, or pending restart (or cancel the running input from a list), cancel a run, settle a finished one or clear an uncertain hold, record post-settlement outcomes, view metrics, or recover receipts for a software factory",
		getArgumentCompletions: getFactoryArgumentCompletions,
		async handler(args, ctx) {
			activate("factory_inspect");
			invalidateCompletionCache();
			try {
				const tokens = typeof args === "string" ? args.trim().split(/\s+/).filter(Boolean) : [];
				await executeFactoryCommand(tokens, ctx, daemonWatchCtx ? { watchCtx: daemonWatchCtx } : {});
			} catch (error) { ctx.ui.notify(errorMessage(error), "error"); } finally {
				invalidateCompletionCache();
				// Observe durable evidence only; never resume management to enable a tool.
				const [action, target] = typeof args === "string" ? args.trim().split(/\s+/) : [];
				if (target && action !== "metrics" && FACTORY_TARGET_SUBCOMMANDS.has(action)) {
					try {
						const { factoryId } = resolveFactoryTarget(target);
						observeFactory(factory({ action: "inspect", factory_id: factoryId }));
					} catch { /* Activation must not replace the command's result or error. */ }
				}
			}
		},
	});

	const observedTerminalRuns = new Set<string>();
	const inFlightWaitCounts = new Map<string, number>();
	const beginInFlightObservation = (taskId: string) => {
		inFlightWaitCounts.set(taskId, (inFlightWaitCounts.get(taskId) ?? 0) + 1);
	};
	const endInFlightObservation = (taskId: string) => {
		const next = (inFlightWaitCounts.get(taskId) ?? 0) - 1;
		if (next <= 0) inFlightWaitCounts.delete(taskId);
		else inFlightWaitCounts.set(taskId, next);
	};
	const graphs = createGraphWidgets((taskId, cwd, onCleaned) => service.statusWithCleanup(taskId, cwd, onCleaned, undefined, true), (taskId, message) => {
		const suppressTurn = observedTerminalRuns.has(taskId) || (inFlightWaitCounts.get(taskId) ?? 0) > 0;
		pi.sendMessage({ customType: "bootstrap-cleanup", content: `Run ${taskId}. ${message}`, display: true },
			{ deliverAs: "followUp", triggerTurn: !suppressTurn });
	}, (taskId, cwd) => service.status(taskId, cwd));
	// The worker extension owns this flag in Pi. The launcher argument is visible to both extensions.

	const waitAndFormatStatus = async ({
		taskId,
		waitMs,
		autoReport: autoReportOpt,
		signal,
		cwd,
	}: {
		taskId: string;
		waitMs: number | undefined;
		autoReport: boolean | undefined;
		signal: AbortSignal | undefined;
		cwd: string;
	}) => {
		if (autoReportOpt === true && service.isFactoryManagedRun(taskId, cwd)) {
			throw new Error(`auto_report is forbidden for factory-managed run "${taskId}"`);
		}
		const blocking = (waitMs ?? 0) > 0;
		if (blocking) beginInFlightObservation(taskId);
		let status: RunStatus & { timed_out: boolean };
		try {
			status = waitMs ? await service.waitForStatus(taskId, waitMs, cwd, signal, true, { assessCheckout: true }) : { ...await service.statusWithCleanup(taskId, cwd, undefined, signal, true, { assessCheckout: true }), timed_out: false };
			observeStatus(status);
			if (status.outcome.terminal) observedTerminalRuns.add(status.manifest.task_id);
		} finally {
			if (blocking) endInFlightObservation(taskId);
		}
		const total = status.manifest.pane_manifest.length;
		const isManaged = service.isFactoryManagedRun(taskId, cwd, status.manifest);
		if (autoReportOpt === true && isManaged) {
			throw new Error(`auto_report is forbidden for factory-managed run "${taskId}"`);
		}
		const wantAutoReport = !isManaged && (autoReportOpt ?? ((waitMs ?? 0) > 0));
		const canAutoReport = wantAutoReport
			&& status.outcome.terminal
			&& status.outcome.state !== "needs_attention"
			&& !status.pending.length
			&& !status.worker_errors.length
			&& !status.delivery_errors.length
			&& status.manifest.status !== "error"
			&& !status.manifest.cleanup_errors?.length
			&& !status.manifest.session_dir_removed;
		const autoReport = canAutoReport
			? await service.autoReport(taskId, cwd, signal)
			: undefined;
		const errors = [...status.worker_errors.map(error => `agent: ${error}`), ...status.delivery_errors.map(error => `delivery: ${error}`)];
		const next = formatAutomaticCleanup(status.manifest, autoReport) ?? (status.manifest.status === "cleaned" ? "Run is cleaned up."
			: isManaged && status.manifest.status === "error"
			? (status.manifest.phase === "uncertain"
				? "Release state is uncertain; inspect via /factory inspect (direct bootstrap_cleanup is forbidden)."
				: status.manifest.phase === "held"
				? "Run did not release; capacity holds remain active. Inspect via /factory inspect (direct bootstrap_cleanup is forbidden)."
				: "Factory-managed run is in error; inspect via /factory inspect (direct bootstrap_cleanup is forbidden).")
			: isManaged && errors.length
			? "Needs attention: inspect the agent output or /factory inspect (direct bootstrap_cleanup and bootstrap_recover retry_delivery are forbidden for factory-managed runs)."
			: errors.length ? "Needs attention: for a handoff that was not delivered or accepted, run bootstrap_recover (action inspect) first; it re-sends only a handoff that was demonstrably never claimed (pass source as well as agent for a join node). Otherwise inspect the agent terminal, or bootstrap_cleanup the affected nodes (agents parameter, by node ID). Do not re-run a task whose effects are uncertain without checking what it already did."
			: status.pending.length ? `${status.cleanup_wait_reason ? `${status.cleanup_wait_reason} ` : ""}${status.timed_out ? `Still running; call bootstrap_status with task_id "${status.manifest.task_id}" and wait_ms.` : "Still running."}`
			: autoReport?.report_error ? `${status.cleanup_wait_reason ? `${status.cleanup_wait_reason} ` : ""}All agents finished; automatic report failed (${autoReport.report_error}). Call bootstrap_report explicitly.`
			: autoReport ? `${status.cleanup_wait_reason ? `${status.cleanup_wait_reason} ` : ""}${autoReport.already_existed
				? (autoReport.existing_report_fresh === true
					? "All agents finished; existing report preserved. No bootstrap_report call needed."
					: `All agents finished; existing report preserved, but freshness could not be confirmed or it differs from current results. ${autoReport.existing_report_md === true ? "Call bootstrap_report without results and with write_markdown: true to refresh it." : "Call bootstrap_report without results to refresh it."}`)
				: "All agents finished; report saved automatically. No bootstrap_report call needed."}`
			: `${status.cleanup_wait_reason ? `${status.cleanup_wait_reason} ` : ""}All agents finished (every node reached a final state): call bootstrap_report without results.`);
		// Read-only: the binding view never resumes management, repairs evidence or substitutes the current version for the bound one.
		const factory_binding = isManaged ? managedBindingFor(status.manifest) : undefined;
		const learnedLine = status.manifest.learned_constraints ? `\nLearned constraints: ${formatLearnedConstraintsSummary(status.manifest.learned_constraints)}` : "";
		const knowledgeLine = status.manifest.factory_knowledge ? `\nFactory knowledge: ${formatFactoryKnowledgeSummary(status.manifest.factory_knowledge)}` : "";
		const proposalState = proposalsForRun(factory_binding, status.manifest.task_id);
		const autoReportSection = autoReport
			? (autoReport.report_error
				? `\nAuto-report error (${autoReport.report_json}): ${autoReport.report_error}`
				: `\n${autoReport.already_existed ? "Report already exists" : "Report saved"}: ${autoReport.report_json}\n${formatReportDigest(autoReport.results, {
					nodeCounts: autoReport.node_counts,
					nodeCountsError: autoReport.node_counts_error,
					learnedConstraints: status.manifest.learned_constraints ? undefined : autoReport.learned_constraints,
					factoryKnowledge: status.manifest.factory_knowledge ? undefined : autoReport.factory_knowledge,
					steering: status.steering ? undefined : autoReport.steering,
					omitResults: !autoReport.already_existed || (autoReport.existing_report_fresh === true && reportResultsMatchAgents(autoReport.results, status.agents)),
				})}`)
			: "";
		const text = `Run ${status.manifest.task_id} [${status.manifest.status}/${status.manifest.phase}]: ${status.results.length}/${total} result(s); pending: ${status.pending.join(", ") || "none"}.` +
			(status.manifest.status === "error" && status.manifest.error ? `\nRun error: ${status.manifest.error}` : "") +
			(factory_binding ? `\n${formatFactoryBinding(factory_binding)}` : "") +
			learnedLine +
			knowledgeLine +
			formatProposalSummaryLine(proposalState) +
			`\n${formatAgentStates(status.agents, status.manifest.topology)}${errors.length ? `\nErrors:\n${errors.map(error => `- ${error}`).join("\n")}` : ""}` +
			`\n${formatSteeringProjection(status.steering)}\n${formatRunOutcome(status.outcome, status.agents, status.escalation)}\n${next}${autoReportSection}`;
		return response(text, {
			...publicManifest(status.manifest), results: status.results, pending: status.pending, delivery_errors: status.delivery_errors, worker_errors: status.worker_errors,
			agents: status.agents, outcome: status.outcome, timed_out: status.timed_out,
			...(status.escalation ? { escalation: status.escalation } : {}),
			...(status.steering ? { steering: status.steering } : {}),
			...(factory_binding ? { factory_binding } : {}),
			...(proposalState.proposals?.length ? { constraint_proposals: proposalState.proposals } : {}),
			...(proposalState.error ? { proposal_evidence_error: proposalState.error } : {}),
			...(status.cleanup_wait_reason ? { cleanup_wait_reason: status.cleanup_wait_reason } : {}),
			...(autoReport
				? (autoReport.report_error
					? { auto_report: false, report_json: autoReport.report_json, report_error: autoReport.report_error }
					: { auto_report: true, report_json: autoReport.report_json, ...(autoReport.already_existed ? { report_already_existed: true } : {}), report: { status: autoReport.already_existed ? "existing" : "saved", ...autoReport } })
				: {}),
		});
	};

	const ALLOWED_PLAN_ID_KEYS = new Set(["plan_id", "request_id", "dry_run", "wait_ms", "auto_report"]);

	pi.registerTool({
		name: "bootstrap_generate", label: "Bootstrap Generate",
		description: "Launch chain/team/graph nodes in Host terminals using existing project_cwd; never creates worktrees. Give each node a unique node_id. Use kind: \"command\" with command, optional args/working_directory, and no persona; agent nodes use a persona, and several assignments can use the same persona. Legacy name + sub_task still works in chain/team only. collaboration_mode defaults to independent for node-form plans; collaborative opts into peer tasks. failure_policy defaults to independent; fail_fast cancels unfinished nodes. Stores immutable briefs and validates output_contract, artifact hashes and verification before admission. read_paths/write_paths are an advisory scheduling contract, not a filesystem sandbox; overlapping writers serialize (loop bodies hold ownership until finalization). Dependencies default to require_success; legacy name form keeps allow_partial. Failed predecessors always block; blocked is not failed execution. required_checks are also what its dependent needs: missing, failed, unverified and stale evidence each block it. A handoff queued/delivered is not accepted until the successor claims the saved input; inspect bootstrap_status and use bootstrap_recover for interrupted delivery, never replay uncertain work. decision routes via output_contract (defaults field=verdict, approve=approve, reject=changes_requested, auto-merged unless conflicting) and strict-ancestor on_reject; command nodes map exit 0 to approve and expected non-zero exits (or reject_exit_codes) to reject. Deadlines are separate: task_timeout_ms from admission, dependency_wait_timeout_ms without useful upstream progress, liveness_timeout_ms diagnostic only. Waits for every node's readiness before release. Returns task_id and pane_manifest (or status if wait_ms > 0); failed launches retain partial resources for bootstrap_cleanup. cleanup defaults to on_success for graph, manual for chain/team; retains files. Reuse request_id only for an equivalent plan (returns the original, even interrupted/failed, never launches twice); use a new key for deliberate fresh work; cancellation stops the wait on another launcher. Prefer dry_run before launch (returns a 1h staged plan_id for lean relaunch); /bootgraph shows the live graph. See bootstrap/README.md for reference.",
		parameters: Type.Object({
			plan_id: Type.Optional(Type.String({ minLength: 1, description: "Staged plan ID from dry_run (1h TTL). Omit inline plan fields when launching by plan_id." })),
			topology: Type.Optional(Type.Union([Type.Literal("chain"), Type.Literal("team"), Type.Literal("graph")], { description: "Run topology: chain, team, or graph (DAG with fan-out, joins, and optional decision nodes)." })),
			task: Type.Optional(Type.String({ minLength: 1, description: "High-level task for the run" })),
			goal: Type.Optional(Type.String({ minLength: 1, description: "Shared run goal in every agent's brief" })),
			acceptance_criteria: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Run-wide acceptance criteria in agent briefs" })),
			constraints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Run-wide constraints in agent briefs" })),
			use_learned_constraints: Type.Optional(Type.Boolean({ description: "Standalone opt-in to active <project_cwd>/.pi/constraints.json at launch; default false." })),
			collaboration_mode: Type.Optional(Type.Union([Type.Literal("independent"), Type.Literal("collaborative")], { description: "independent (node-form default) rejects unsolicited peer tasks; collaborative opts in. Legacy name form keeps legacy messaging." })),
			failure_policy: Type.Optional(Type.Union([Type.Literal("independent"), Type.Literal("fail_fast")], { description: "independent (default) lets healthy nodes finish; fail_fast cancels unfinished nodes including parked loop bodies." })),
			agents: Type.Optional(Type.Array(Type.Object({
				kind: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("command"), Type.Literal("delegate")], { description: "Defaults to agent." })),
				delegate: Type.Optional(Type.Object({
					harness: Type.Union(Object.keys(DELEGATE_CAPABILITIES).map(harness => Type.Literal(harness))),
					model: Type.Optional(Type.String({ minLength: 1 })),
					effort: Type.Optional(Type.String({ minLength: 1 })),
					permission_posture: Type.Optional(Type.Union([Type.Literal("scoped"), Type.Literal("bypass")])),
					auth: Type.Optional(Type.Union([Type.Literal("subscription"), Type.Literal("api_key")])),
					revision: Type.Optional(Type.Union([Type.Literal("fresh"), Type.Literal("resume")])),
					inactivity_s: Type.Optional(Type.Integer({ minimum: 1 })),
				}, { additionalProperties: false })),
				node_id: Type.Optional(Type.String({ minLength: 1, description: "Case-insensitive node ID [A-Za-z0-9_.-]; required except for agents (defaults to persona)." })),
				persona: Type.Optional(Type.String({ minLength: 1, description: "Agent persona; case-insensitive and reusable across node IDs." })),
				name: Type.Optional(Type.String({ minLength: 1, description: "Legacy chain/team agent persona and node ID; unique, no persona/node_id." })),
				command: Type.Optional(Type.String({ minLength: 1, description: "Required on command nodes: executable path or name (no shell)." })),
				args: Type.Optional(Type.Array(Type.String(), { description: "Command-only argv." })),
				working_directory: Type.Optional(Type.String({ minLength: 1, description: "Command cwd inside project_cwd (the default)." })),
				sub_task: Type.Optional(Type.String({ minLength: 1, description: "Assignment task; optional only for commands." })),
				role: Type.Optional(Type.String({ minLength: 1, description: "Declared role for this assignment in the brief and bounded roster" })),
				ownership: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Files, directories, or responsibilities owned by this assignment" })),
				read_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Relative (or project-scoped) paths/globs this assignment reads. Readers do not conflict with each other or block writers." })),
				write_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Project paths/globs to write (. / * / ** = whole project). Overlaps serialize in plan order; loop bodies hold until finalization. Advisory, not a sandbox." })),
				acceptance_criteria: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Node-specific acceptance criteria" })),
				constraints: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Node-specific constraints" })),
				output_contract: Type.Optional(outputContractSchema),
				decision: Type.Optional(Type.Object({
					field: Type.Optional(Type.String({ minLength: 1, description: "Output field in result.outputs (default verdict)" })),
					approve: Type.Optional(Type.String({ minLength: 1, description: "Approve verdict value (default approve)" })),
					reject: Type.Optional(Type.String({ minLength: 1, description: "Reject verdict value (default changes_requested)" })),
					on_reject: Type.String({ minLength: 1, description: "Strict-ancestor node ID to revise on rejection" }),
					max_revisions: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Max revisions (1–10; default bootstrap.json or 3)" })),
					on_exhausted: Type.Optional(Type.Union([Type.Literal("needs_attention"), Type.Literal("failed")], { description: "Outcome on budget exhaustion: needs_attention (default) or failed" })),
					reject_exit_codes: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 255 }), { minItems: 1, description: "Command nodes: exit codes 1–255 mapping to reject (default any 1–255)" })),
					structured_review: Type.Optional(Type.Boolean({ description: "Agent decisions: require structured outputs.findings" })),
					fallback: Type.Optional(Type.Object({
						persona: Type.String({ minLength: 1, description: "Fallback builder persona" }),
					}, { description: "One-pass fallback on structured-review loop_limit rejection" })),
				}, { description: "Chain/graph review loop: approve forwards; reject revises loop body." })),
				required_checks: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Verification check IDs that must have passing, current evidence before completion/dependent admission" })),
				step: Type.Optional(Type.Integer({ minimum: 1, description: "Chain order: unique contiguous 1..N for all nodes; forbidden in teams/graphs." })),
				predecessor: Type.Optional(Type.String({ description: "Chain check naming previous node ID; edges follow chain order." })),
				successor: Type.Optional(Type.String({ description: "Chain check naming next node ID; edges follow chain order." })),
				depends_on: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Graph nodes: node IDs this node depends on. Omit or empty for a root node that starts at release." })),
				join_policy: Type.Optional(Type.Union([Type.Literal("all_success"), Type.Literal("allow_partial")], { description: "Joins only: all_success (default) requires all inbound successes; allow_partial admits partials. dependency_policy still applies." })),
				dependency_policy: Type.Optional(Type.Union([Type.Literal("require_success"), Type.Literal("allow_partial")], { description: "Dependent nodes only: require_success (node-form/all_success default), or allow_partial (legacy/allow_partial join default). Failed/blocked/skipped/cancelled sources never admit." })),
				task_timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 86400000, description: "Running-task deadline in ms per attempt once admitted (overrides run-level)." })),
				dependency_wait_timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 86400000, description: "Dependent nodes: max ms wait without upstream progress (overrides run-level; default 300000ms)." })),
			}), { minItems: 1, maxItems: 32 })),
			project_cwd: Type.Optional(Type.String({ minLength: 1, description: "Absolute project directory" })),
			request_id: Type.Optional(Type.String({ minLength: 1, description: "Equivalent plan returns original run, even failed/interrupted; changed plan refuses. Key order/persona case/explicit defaults are canonicalized. New key = fresh launch." })),
			coms_extension: Type.Optional(Type.String({ description: "Path to coms.ts when it is not installed under project/extensions or alongside bootstrap.ts" })),
			ready_timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 300000, description: "Readiness deadline after all launchers have been submitted; default 60000ms" })),
			task_timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 86400000, description: "Optional run-wide running-task duration deadline in ms per attempt measured from node admission (not launch/wait time); unset by default." })),
			dependency_wait_timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 86400000, description: "Optional max wait in ms for useful upstream progress on dependent nodes (heartbeats alone do not count); default 300000ms." })),
			liveness_timeout_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 86400000, description: "Optional diagnostic stall threshold in ms (live heartbeat without model/tool activity; never auto-kills; excludes parked agents); default 600000ms." })),
			cancel_grace_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000, description: "Optional grace period in ms after cancellation before force_close is allowed; default 5000ms." })),
			cleanup: Type.Optional(Type.Union([Type.Literal("on_success"), Type.Literal("manual")], {
				description: "on_success closes terminals after all succeed and delivery settles, retaining files. Default graph: on_success; chain/team: manual.",
			})),
			cleanup_settle_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_CLEANUP_SETTLE_MS, description: "Minimum time since the last result of a still-live agent before automatic cleanup (default 3000ms)." })),
			max_total_attempts: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "Decision-run budget; default initial attempts + loop revisions. bootstrap.json ceilings apply; launch must cover every node." })),
			dry_run: Type.Optional(Type.Boolean({ description: "Validate, return resolved plan, and save a 1h plan_id without creating a run or Host terminals; recommended before first launch." })),
			wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_MS, description: `Block after launch (max ${MAX_WAIT_MS}ms) until settled; not with dry_run.` })),
			auto_report: Type.Optional(Type.Boolean({ description: "Save report.json on clean waited completion (default true); not with dry_run." })),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			try {
				if (params.dry_run && params.wait_ms !== undefined) {
					throw new Error("Cannot combine dry_run: true with wait_ms");
				}
				if (params.dry_run && params.auto_report !== undefined) {
					throw new Error("Cannot combine dry_run: true with auto_report");
				}
				if (Object.hasOwn(params as Record<string, unknown>, "personas") && (params as Record<string, unknown>).personas !== undefined) {
					throw new Error('Inline "personas" are only supported on Factory drafts; direct runs and dry-run staging must use Persona files in .pi/agents/ or ~/.pi/agent/agents/.');
				}
				if (params.plan_id !== undefined) {
					if (params.dry_run) throw new Error("Cannot combine plan_id with dry_run: true");
					const disallowed = Object.keys(params as Record<string, unknown>)
						.filter(key => !ALLOWED_PLAN_ID_KEYS.has(key) && (params as Record<string, unknown>)[key] !== undefined);
					if (disallowed.length > 0) {
						throw new Error(`Cannot combine plan_id with inline plan field(s): ${disallowed.join(", ")}`);
					}
				} else {
					const missingRequired = (["topology", "task", "agents", "project_cwd"] as const)
						.filter(field => (params as Record<string, unknown>)[field] === undefined);
					if (missingRequired.length > 0) {
						throw new Error(`Missing required parameter(s): ${missingRequired.join(", ")} (or provide plan_id)`);
					}
					if (params.dry_run) {
						const { dry_run: _dryRun, plan_id: _planId, ...request } = params;
						const staged = service.stagePlan(request as GenerateRequest, ctx.model);
						activate(...runTools);
						const next = `Launch with { plan_id: "${staged.plan_id}" } (expires in 1h).`;
						return response(`Dry run OK — no run or Host terminals created; staged plan saved as ${staged.plan_id}.\nplan_id: "${staged.plan_id}"\n${formatPlan(staged.plan)}\n${next}`, { status: "planned", plan_id: staged.plan_id, expires_at: staged.expires_at, plan: staged.plan });
					}
				}
				activate(...runTools);
				const onManifestUpdate = (manifest: BootstrapManifest) => {
					onUpdate?.(response(`Bootstrap ${manifest.task_id}: ${manifest.phase}`, publicManifest(manifest)));
				};
				const { wait_ms: waitMs, auto_report: autoReportOpt, ...launchParams } = params;
				const requestId = params.request_id ?? (params.plan_id !== undefined ? `staged:${params.plan_id}` : toolCallId);
				const manifest = params.plan_id !== undefined
					? await service.generateFromPlanId(params.plan_id, requestId, ctx.model, signal, onManifestUpdate)
					: await service.generate({ ...launchParams, request_id: requestId } as GenerateRequest, ctx.model, signal, onManifestUpdate);
				const failed = manifest.status === "error";
				if (manifest.status === "applied" && (ctx.hasUI || manifest.cleanup_policy?.mode === "on_success") && !inAgentSession()) {
					try { await graphs.attach(manifest.task_id, ctx, service.status(manifest.task_id, ctx.cwd), { pruneFinished: true }); } catch { /* The launch already succeeded. */ }
				}
				if (manifest.status === "applied" && (waitMs ?? 0) > 0) {
					try {
						return await waitAndFormatStatus({
							taskId: manifest.task_id,
							waitMs,
							autoReport: autoReportOpt ?? true,
							signal,
							cwd: ctx.cwd,
						});
					} catch (waitError) {
						const message = errorMessage(waitError);
						return response(
							`Bootstrap ${manifest.status}. task_id: "${manifest.task_id}". Launch succeeded, but post-launch status/report failed: ${message}\n` +
							`The run is still recorded; do NOT call bootstrap_generate again. Check progress with bootstrap_status using task_id "${manifest.task_id}".`,
							{ ...publicManifest(manifest), wait_error: message },
							true,
						);
					}
				}
				const agents = formatLaunch(manifest);
				const learnedLine = manifest.learned_constraints ? `\nLearned constraints: ${formatLearnedConstraintsSummary(manifest.learned_constraints)}` : "";
				const legacyNote = manifest.collaboration_mode === "legacy" ? "\nNote: legacy request form retains existing peer messaging; migrate to persona/node_id for independent mode or set collaboration_mode explicitly." : "";
				return response(
					failed ? `Bootstrap failed: ${manifest.error}. task_id: "${manifest.task_id}". Partial resources are recorded; use bootstrap_cleanup to close them.\n${agents}` :
						`Bootstrap ${manifest.status}. task_id: "${manifest.task_id}". ${manifest.pane_manifest.length} agent(s); workspace ${manifest.workspace_id} (${manifest.workspace_strategy ?? "shared_cwd"}; mode ${manifest.collaboration_mode ?? "legacy"}; failure_policy ${manifest.failure_policy ?? "independent"}).${manifest.error ? ` Warning: ${manifest.error}.` : ""}${learnedLine}${legacyNote}\n${agents}\n` +
						`Next: bootstrap_status with wait_ms to block until agents finish or need attention (auto-saves report.json on clean completion).`,
					publicManifest(manifest), failed,
				);
			} catch (error) { return response(errorMessage(error), { status: "error", phase: "preflight", error: errorMessage(error) }, true); }
		},
	});

	pi.registerTool({
		name: "bootstrap_status", label: "Bootstrap Status", defaultActive: false,
		description: "Read durable progress, ownership waits, liveness diagnosis, verification, attempts/verdicts, edges/joins, errors and run outcome by node ID. Execution states: pending, waiting, running, succeeded, partial, failed, blocked, skipped, cancelled or needs_attention. Handoff states queued, accepted, rejected are independent of execution and resource closure. An accepted handoff with no result is needs_attention, not replayed automatically: inspect effects before new work. Use bootstrap_recover to inspect unclaimed interrupted handoffs. Host idle never proves completion; liveness diagnosis never kills parked or stalled agents. Evaluates on_success automatic cleanup. Prefer wait_ms over repeated polling; returns on completion, error, task deadline or wait expiry (waiting out on_success settle window when bounded by wait_ms).",
		parameters: Type.Object({
			task_id: Type.String({ minLength: 1 }),
			wait_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_WAIT_MS, description: `Block up to this long (max ${MAX_WAIT_MS}ms) until the run settles or needs attention. Default 0 (return immediately).` })),
			auto_report: Type.Optional(Type.Boolean({ description: "Write report.json (preserving any existing report) and append digest on clean terminal standalone status. Default true when wait_ms > 0, false otherwise; forbidden on factory runs." })),
		}),
		async execute(_id, params, signal, _update, ctx) {
			try {
				return await waitAndFormatStatus({
					taskId: params.task_id,
					waitMs: params.wait_ms,
					autoReport: params.auto_report,
					signal,
					cwd: ctx.cwd,
				});
			} catch (error) { return response(errorMessage(error), { status: "error", error: errorMessage(error) }, true); }
		},
	});

	pi.registerTool({
		name: "bootstrap_recover", label: "Bootstrap Recover", defaultActive: false,
		description: "inspect reconciles saved handoff/result/claim and live destination evidence read-only. retry_delivery re-sends the same handoff only when demonstrably unclaimed, even after the source exits; requires successor agent and source for joins. Never replaces the saved result or resets a claim; does not re-run any task. Uncertain evidence is needs_attention: send nothing, inspect effects, then make an explicit decision before cleanup and a new run. Coms acknowledgement or Host wake-up is delivery, not acceptance; check bootstrap_status. Requires Coms loaded for dispatcher authorization; uses verified Host fallback on unreachable/unknown delivery. Serialized with launch/cleanup. 30s cooldown before another resend after Coms ack, Host wake-up, or pending resend; failed/skipped resends retry immediately. Max 5 attempts within the destination's dependency deadline. Cleaned, cancelled, changed or uncertain runs cannot be replayed.",
		parameters: Type.Object({
			task_id: Type.String({ minLength: 1, description: "The run ID" }),
			action: Type.Union([Type.Literal("inspect"), Type.Literal("retry_delivery")], { description: "inspect: read-only reconciliation of every inbound edge handoff (or one). retry_delivery: re-send the same unclaimed handoff to one successor." }),
			agent: Type.Optional(Type.String({ minLength: 1, description: "Destination node/instance ID; required for retry_delivery. Omit to inspect all edges." })),
			source: Type.Optional(Type.String({ minLength: 1, description: "For join nodes with multiple inbound edges: the source node ID (or instance ID) whose inbound handoff to repair." })),
		}),
		async execute(_id, params, signal, _update, ctx) {
			try {
				const report = await service.recover(params.task_id, { action: params.action, agent: params.agent, ...(params.source !== undefined ? { source: params.source } : {}) }, { cwd: ctx.cwd, signal, wake: commandWakeViaComs(ctx) });
				const failed = report.refused !== undefined || report.assessments.some(item => item.verdict === "needs_attention") || report.delivery?.transport === "failed" || report.delivery?.transport === "skipped";
				const recoverStatus = report.delivery?.transport === "acknowledged" ? "re-sent"
					: report.delivery?.transport === "pane_fallback" ? "pane_fallback"
					: report.delivery?.transport === "failed" || report.delivery?.transport === "skipped" ? "delivery_failed"
					: report.refused ? "not_retried"
					: "inspected";
				return response(formatRecovery(report), { status: recoverStatus, ...report }, failed && params.action === "retry_delivery" && report.delivery?.transport !== "acknowledged" && report.delivery?.transport !== "pane_fallback");
			} catch (error) { return response(errorMessage(error), { status: "error", error: errorMessage(error) }, true); }
		},
	});

	pi.registerTool({
		name: "bootstrap_report", label: "Bootstrap Report", defaultActive: false,
		description: "Collect finished node results (omit results) and persist report.json, optionally report.md. needs_attention refuses automatic collection. Explicit results: exactly one per executed node, identified by node_id (agent_name only for a unique persona). Nodes that did not execute (blocked/skipped/cancelled) cannot be given a result; causes come from durable records. Includes outcome, attempt/verdict history and verification. Works after cleanup unless session files were deleted. Factory-managed runs return a read-only report: results and write_markdown are refused; shows bound/current versions, policies and evidence gaps without writing or reconciliation. task_id is the run ID, not workspace ID.",
		parameters: Type.Object({
			task_id: Type.String({ minLength: 1 }),
			results: Type.Optional(Type.Array(resultSchema)),
			write_markdown: Type.Optional(Type.Boolean()),
		}),
		async execute(_id, params, signal, _update, ctx) {
			try {
				if (service.isFactoryManagedRun(params.task_id, ctx.cwd)) {
					if (params.results !== undefined || params.write_markdown !== undefined) {
						throw new Error(`Factory-managed run "${params.task_id}" supports only a read-only report: omit results and write_markdown (nothing is written, replaced or reconciled for it)`);
					}
					const report = service.readOnlyReport(params.task_id, ctx.cwd);
					if (report.outcome.terminal) observedTerminalRuns.add(report.manifest.task_id);
					const factory_binding = managedBindingFor(report.manifest);
					const proposalState = proposalsForRun(factory_binding, report.manifest.task_id);
					const proposalLine = formatProposalSummaryLine(proposalState).trimStart();
					const text = [
						report.complete ? "Read-only report; nothing was written or changed." : "Read-only report, INCOMPLETE or uncertain; nothing was written or changed. Do not treat it as a success report.",
						`Run ${report.manifest.task_id} [${report.run_status}/${report.phase}]`,
						...(factory_binding ? [formatFactoryBinding(factory_binding)] : []),
						...(proposalLine ? [proposalLine] : []),
						...(report.issues.length ? [`Evidence gaps:\n${report.issues.map(issue => `- ${issue}`).join("\n")}`] : []),
						formatReportDigest(report.results, { runOutcome: formatRunOutcome(report.outcome, report.agents, report.escalation), escalation: report.escalation, nodeCounts: report.node_counts, learnedConstraints: report.learned_constraints, factoryKnowledge: report.factory_knowledge, steering: report.steering }),
					].join("\n");
					return response(text, {
						...publicManifest(report.manifest),
						status: report.complete ? "read_only" : "read_only_incomplete", run_status: report.run_status, read_only: true, complete: report.complete, issues: report.issues,
						outcome: report.outcome, results: report.results, unreported: report.unreported,
						...(report.steering ? { steering: report.steering } : {}),
						...(report.node_counts ? { node_counts: report.node_counts } : {}),
						...(factory_binding ? { factory_binding } : {}),
						...(proposalState.proposals?.length ? { constraint_proposals: proposalState.proposals } : {}),
						...(proposalState.error ? { proposal_evidence_error: proposalState.error } : {}),
					}, report.run_status === "error");
				}
				const observed = service.statusForVisibility(params.task_id, ctx.cwd);
				if (observed.manifest.session_dir_removed) {
					const issues = ["Session files were removed; recorded results cannot be collected", "Steering notes are unavailable because session files were removed"];
					const steering = observed.steering ?? { available: false as const, unavailable_reason: "session_dir_removed" as const };
					return response(`Report unavailable for run ${params.task_id}: ${issues.join("; ")}.`, {
						...publicManifest(observed.manifest), status: "unavailable", read_only: true, complete: false, issues, steering,
					}, true);
				}
				beginInFlightObservation(params.task_id);
				let paths;
				try {
					paths = await service.report(params.task_id, params.results as BootstrapResult[] | undefined, params.write_markdown ?? false, buildMarkdownReport, ctx.cwd, signal);
				} finally {
					endInFlightObservation(params.task_id);
				}
				if (params.results === undefined) {
					observedTerminalRuns.add(params.task_id);
				} else {
					try {
						if (service.status(params.task_id, ctx.cwd).outcome.terminal) {
							observedTerminalRuns.add(params.task_id);
						}
					} catch { /* Report was already saved; status check must not fail the response. */ }
				}
				return response(`Report saved: ${paths.report_json}${paths.report_md ? ` (+ ${paths.report_md})` : ""}\n${formatReportDigest(paths.results, { nodeCounts: paths.node_counts, nodeCountsError: paths.node_counts_error, learnedConstraints: paths.learned_constraints, factoryKnowledge: paths.factory_knowledge, steering: paths.steering })}`, { status: "saved", ...paths });
			} catch (error) { return response(errorMessage(error), { status: "error", error: errorMessage(error) }, true); }
		},
	});

	pi.registerTool({
		name: "bootstrap_cancel", label: "Bootstrap Cancel", defaultActive: false,
		description: "Stop a run or selected nodes, separate from closing Host terminals and deleting files. Persists cancellation intent before signalling; blocks new admission/completions, preserves committed results, cancels loop bodies and blocks downstream nodes. Cannot undo an in-flight tool side effect: work stays cancelling until settled. After the grace period, force_close=true closes verified owned terminals; files/reports stay retained.",
		parameters: Type.Object({
			task_id: Type.String({ minLength: 1 }),
			agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Optional subset by node ID, instance ID, or unique persona name. Omit to cancel the whole run." })),
			reason: Type.Optional(Type.String({ description: "Human-readable reason recorded on the cancellation and disposition records." })),
			grace_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000, description: "Grace period in ms before force_close=true is permitted (defaults to manifest cancel_grace_ms or 5000ms)." })),
			force_close: Type.Optional(Type.Boolean({ description: "Close already-cancelled nodes' verified terminals after grace; retains files/reports. Default false." })),
		}),
		async execute(_id, params, signal, _update, ctx) {
			try {
				const result = await service.cancel(params.task_id, {
					agents: params.agents,
					reason: params.reason,
					grace_ms: params.grace_ms,
					force_close: params.force_close,
					cwd: ctx.cwd,
					signal,
				});
				const failed = result.cleanup_errors.length > 0;
				return response(formatCancelResult(result), { ...result, manifest: publicManifest(result.manifest) }, failed);
			} catch (error) { return response(errorMessage(error), { status: "error", error: errorMessage(error) }, true); }
		},
	});

	pi.registerTool({
		name: "bootstrap_cleanup", label: "Bootstrap Cleanup", defaultActive: false,
		description: "Close verified owned Host terminals; resource closure is separate from bootstrap_cancel and does not erase results. Full cleanup finalizes parked loop nodes at the last reviewed attempt (unfinalized rejection becomes failed). Select node/instance IDs or a unique persona; an ambiguous selector is rejected without closing anything. Re-resolves live IDs; failures retain recovery state and are safe to retry. Keeps session files/reports unless delete_session_files=true and every owned terminal is closed.",
		parameters: Type.Object({
			task_id: Type.String({ minLength: 1 }),
			agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Subset by node/instance ID or unique persona (both Hosts); preferred over unstable Herdr tab_ids." })),
			tab_ids: Type.Optional(Type.Array(Type.String(), { description: "Herdr-only recorded tab IDs, refused on hc (use agents); unrelated IDs refused. Omit both selectors for all owned terminals including partial launches." })),
			delete_session_files: Type.Optional(Type.Boolean({ description: "Explicitly delete session files and reports after all owned Host terminals are closed. Default false." })),
		}),
		async execute(_id, params, signal, _update, ctx) {
			try {
				const manifest = await service.cleanup(params.task_id, params.tab_ids, params.delete_session_files ?? false, ctx.cwd, signal, params.agents);
				const closed = manifest.pane_manifest.filter(entry => entry.status === "closed").length;
				const open = manifest.pane_manifest.filter(entry => entry.status !== "closed" && entry.status !== "planned").length;
				// Closing a requested subset successfully is not a failure, even though other tabs stay open.
				const subset = params.tab_ids !== undefined || params.agents !== undefined;
				const failed = (manifest.cleanup_errors?.length ?? 0) > 0 || (!subset && manifest.status !== "cleaned");
				const files = manifest.session_files_deleted ? "deleted" : manifest.session_dir_removed ? "unavailable (project session directory is missing)" : "retained (including reports)";
				const notes = manifest.cleanup_notes?.length ? ` Notes: ${manifest.cleanup_notes.join("; ")}.` : "";
				const text = failed ? `Cleanup incomplete: ${manifest.cleanup_errors?.join("; ") || "some owned tabs remain"}. Session files retained for retry.`
					: manifest.status === "cleaned" ? `Cleanup complete. Session files ${files}.`
					: `Closed the selected tab(s); ${open} owned tab(s) remain open.${params.delete_session_files ? " Session files were kept because the run still has open tabs." : ""}`;
				return response(text + notes,
					{ ...publicManifest(manifest), tabs_closed: closed, tabs_total: manifest.pane_manifest.length, session_dir_removed: manifest.session_dir_removed ?? false, session_files_deleted: manifest.session_files_deleted ?? false }, failed,
				);
			} catch (error) { return response(errorMessage(error), { status: "error", error: errorMessage(error) }, true); }
		},
	});

	pi.registerCommand("boot", {
		description: "Bootstrap help and recent runs; /boot <task_id> shows one run's status",
		handler: async (args, ctx) => {
			activate(...runTools);
			const taskId = typeof args === "string" ? args.trim() : "";
			try {
				if (taskId) {
					const status = await service.statusWithCleanup(taskId, ctx.cwd, undefined, undefined, true, { assessCheckout: true });
					const cleanup = formatAutomaticCleanup(status.manifest) ?? status.cleanup_wait_reason;
					const learnedLine = status.manifest.learned_constraints ? `\nLearned constraints: ${formatLearnedConstraintsSummary(status.manifest.learned_constraints)}` : "";
					ctx.ui.notify(`Run ${taskId} [${status.manifest.status}/${status.manifest.phase}]${learnedLine}\n${formatAgentStates(status.agents, status.manifest.topology)}\n${formatRunOutcome(status.outcome, status.agents, status.escalation)}${cleanup ? `\n${cleanup}` : ""}`, status.worker_errors.length || status.delivery_errors.length || status.manifest.cleanup_errors?.length ? "warning" : "info");
					return;
				}
				const runs = service.list(8);
				ctx.ui.notify("Bootstrap a chain, team, or graph. Give each node a node_id; use kind: \"command\" with command, optional args/working_directory, and no persona, or give an agent node a persona. Tools: bootstrap_generate (dry_run first; dependencies require a successful predecessor unless dependency_policy or join_policy says allow_partial; use decision for bounded review loops) → bootstrap_status (wait_ms; execution states, edges, joins, loop attempts, liveness, deadlines and run outcome; bootstrap_recover for an interrupted handoff) → bootstrap_cancel (stop work gracefully without deleting files; optional force_close after grace) → bootstrap_report → bootstrap_cleanup (by node ID; on_success is automatic for graphs). /bootgraph <task_id> shows the live graph widget. Cleanup keeps reports unless delete_session_files=true." +
					(runs.length ? `\nRecent runs (/boot <task_id> for details):\n${formatRunList(runs)}` : "\nNo recorded runs."), "info");
			} catch (error) { ctx.ui.notify(errorMessage(error), "error"); }
		},
	});
	pi.registerCommand("bootgraph", {
		description: "Show a bootstrap run's live graph with /bootgraph <task_id>, or remove all graphs with /bootgraph clear",
		handler: async (args, ctx) => {
			if (inAgentSession()) return;
			activate(...runTools);
			const taskId = args.trim();
			if (taskId === "clear") graphs.clear();
			else if (!taskId && ctx.hasUI) ctx.ui.notify("Usage: /bootgraph <task_id> or /bootgraph clear", "info");
			else if (taskId) {
				try { await graphs.attach(taskId, ctx); }
				catch (error) { if (ctx.hasUI) ctx.ui.notify(errorMessage(error), "error"); }
			}
		},
	});
	const splitFirstToken = (raw: string): { token: string; rest: string } | undefined => {
		const trimmedStart = raw.trimStart();
		if (!trimmedStart) return undefined;
		const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmedStart);
		if (!match) return undefined;
		return { token: match[1]!, rest: match[2] ?? "" };
	};
	const isActiveSteeringRun = (taskId: string, ctx: ExtensionCommandContext): boolean => {
		const attached = graphs.attachedTaskIds();
		if (attached.includes(taskId) && service.isSteerableRun(taskId)) return true;
		return service.isSteerableRun(taskId, ctx.cwd);
	};
	const isMissingSessionSteeringRun = (taskId: string, ctx: ExtensionCommandContext): boolean => {
		if (!service.hasRun(taskId, ctx.cwd)) return false;
		try {
			const manifest = service.store.load(taskId, ctx.cwd, true);
			if (!samePath(manifest.project_cwd, ctx.cwd)) return false;
			return Boolean(manifest.session_dir_removed);
		} catch {
			return false;
		}
	};
	const formatSteerableRunChoice = (run: ReturnType<BootstrapService["listSteerableRuns"]>[number]): string =>
		`${run.task_id} — ${run.topology} — ${run.factory_managed ? "factory" : "direct"} — ${run.steerable_nodes} active nodes`;
	const formatSteerableNodeChoice = (node: ReturnType<BootstrapService["listSteerableNodes"]>[number]): string => {
		const state = node.state === "waiting_for_human" ? "human-wait" : node.state;
		return `${node.node_id} — ${node.persona_name} — ${state} — pending: ${node.pending_steering}, consumed: ${node.consumed_steering}`;
	};
	const pickActiveSteeringRun = async (ctx: ExtensionCommandContext, runs: ReturnType<BootstrapService["listSteerableRuns"]>): Promise<string | undefined> => {
		if (!ctx.hasUI || !ctx.ui?.select) {
			throw new Error(`Multiple active runs exist (${runs.map(run => run.task_id).join(", ")}); specify <task_id> in a non-interactive session`);
		}
		const choices = runs.map(formatSteerableRunChoice);
		const selected = await ctx.ui.select("Select an active Run to steer", choices);
		return typeof selected === "string" ? runs[choices.indexOf(selected)]?.task_id : undefined;
	};
	const attachedSteeringRuns = (ctx: ExtensionCommandContext, taskIds: string[]): ReturnType<BootstrapService["listSteerableRuns"]> => {
		const out: ReturnType<BootstrapService["listSteerableRuns"]> = [];
		for (const taskId of taskIds) {
			try {
				const manifest = service.store.load(taskId, ctx.cwd, true);
				out.push({
					task_id: manifest.task_id,
					topology: manifest.topology,
					status: manifest.status,
					phase: manifest.phase,
					project_cwd: manifest.project_cwd,
					steerable_nodes: service.listSteerableNodes(taskId).length,
					factory_managed: Boolean(manifest.factory_managed),
				});
			} catch { /* broken attached runs are reported via skipped warning */ }
		}
		return out;
	};
	const warnSkippedSteeringRuns = (
		ui: { notify?: (message: string, level?: "info" | "warning" | "error") => void } | undefined,
		skipped: ReadonlyArray<{ task_id: string; reason: string }>,
	): void => {
		if (skipped.length === 0) return;
		const details = skipped.map(item => `${item.task_id} (${item.reason})`).join("; ");
		ui?.notify?.(
			`Skipped ${skipped.length} unreadable run(s) during steering discovery: ${details}. Implicit run selection may not match a skipped run if one of them was your intended target; pass an explicit <task_id> to target a specific run.`,
			"warning",
		);
	};
	const resolveDefaultSteeringRun = async (
		ctx: ExtensionCommandContext,
		allowFinishedAttached = false,
		interactive = false,
	): Promise<string | undefined> => {
		const attached = graphs.attachedTaskIds();
		const activeAttached: string[] = [];
		const skippedAttached: Array<{ task_id: string; reason: string }> = [];
		for (const id of attached) {
			try {
				if (service.isSteerableRun(id)) activeAttached.push(id);
			} catch (err) {
				skippedAttached.push({ task_id: id, reason: errorMessage(err) });
			}
		}
		if (activeAttached.length === 1) {
			warnSkippedSteeringRuns(ctx.ui, skippedAttached);
			return activeAttached[0]!;
		}
		if (activeAttached.length > 1) {
			warnSkippedSteeringRuns(ctx.ui, skippedAttached);
			if (interactive) return pickActiveSteeringRun(ctx, attachedSteeringRuns(ctx, activeAttached));
			throw new Error(`Multiple active runs are attached in /bootgraph (${activeAttached.join(", ")}); specify <task_id>`);
		}
		const { runs: activeRuns, skipped: discoveredSkipped } = service.discoverSteerableRuns(ctx.cwd, { failOnUnreadableLocalEvidence: true });
		const seenSkipped = new Set(skippedAttached.map(item => item.task_id));
		const skipped = [...skippedAttached];
		for (const item of discoveredSkipped) {
			if (!seenSkipped.has(item.task_id)) {
				seenSkipped.add(item.task_id);
				skipped.push(item);
			}
		}
		warnSkippedSteeringRuns(ctx.ui, skipped);
		if (activeRuns.length === 1) return activeRuns[0]!.task_id;
		if (activeRuns.length > 1) {
			if (interactive) return pickActiveSteeringRun(ctx, activeRuns);
			throw new Error(`Multiple active runs exist (${activeRuns.map(run => run.task_id).join(", ")}); specify <task_id>`);
		}
		if (allowFinishedAttached && attached.length === 1) return attached[0]!;
		const skippedSuffix = skipped.length > 0
			? ` (${skipped.length} run(s) skipped due to errors: ${skipped.map(item => item.task_id).join(", ")})`
			: "";
		throw new Error(`No active steerable runs found${skippedSuffix}. Launch a run or pass an explicit <task_id>`);
	};
	const pickSteerableNode = async (ctx: ExtensionCommandContext, taskId: string) => {
		const nodes = service.listSteerableNodes(taskId, ctx.cwd);
		if (nodes.length === 0) {
			ctx.ui?.notify?.(`Run ${taskId} has no eligible Agent Nodes for steering.`, "info");
			return undefined;
		}
		if (!ctx.hasUI || !ctx.ui?.select) throw new Error("Interactive /bootsteer requires Pi UI picker support");
		const choices = nodes.map(formatSteerableNodeChoice);
		const selected = await ctx.ui.select("Select an eligible Agent Node", choices);
		return typeof selected === "string" ? nodes[choices.indexOf(selected)] : undefined;
	};
	const pickPendingSteeringCancelTarget = async (
		ctx: ExtensionCommandContext,
		taskId: string,
	): Promise<{ kind: "note_id"; noteId: string } | { kind: "note_ids"; noteIds: string[] } | undefined> => {
		const pending = service.listSteeringNotes(taskId, { cwd: ctx.cwd }).filter(note => note.state === "pending");
		if (pending.length === 0) {
			ctx.ui?.notify?.(`No pending steering notes for run ${taskId}.`, "info");
			return undefined;
		}
		if (!ctx.hasUI || !ctx.ui?.select) throw new Error("Interactive note cancellation requires Pi UI picker support");
		const manifest = service.store.load(taskId, ctx.cwd, true);
		const { home } = service.getEnvironment();
		const blockedPaths = [manifest.session_dir, manifest.project_cwd, home];
		const choices: string[] = [];
		const actions: Array<{ kind: "note_id"; noteId: string } | { kind: "note_ids"; noteIds: string[] }> = [];
		const byText = new Map<string, typeof pending>();
		for (const note of pending) {
			const group = byText.get(note.text) ?? [];
			group.push(note);
			byText.set(note.text, group);
		}
		for (const [text, group] of byText) {
			if (group.length < 2) continue;
			const scrubbed = scrubSteeringNoteText(text, { maxChars: STEERING_DISPLAY_MAX_CHARS, blockedPaths });
			const firstId = group[0]!.note_id;
			const lastId = group[group.length - 1]!.note_id;
			choices.push(`All ${group.length} pending notes with this text (${firstId}..${lastId}) — ${scrubbed}`);
			actions.push({ kind: "note_ids", noteIds: group.map(item => item.note_id) });
		}
		for (const note of pending) {
			const scrubbed = scrubSteeringNoteText(note.text, { maxChars: STEERING_DISPLAY_MAX_CHARS, blockedPaths });
			choices.push(`${note.note_id} — ${note.node_id} — ${scrubbed}`);
			actions.push({ kind: "note_id", noteId: note.note_id });
		}
		const selected = await ctx.ui.select(`Select a pending Steering note to cancel in run ${taskId}`, choices);
		return typeof selected === "string" ? actions[choices.indexOf(selected)] : undefined;
	};
	const addAndNotifySteeringNote = (ctx: ExtensionCommandContext, taskId: string, nodeId: string, instruction: string): void => {
		steeringCompletionCache = undefined;
		let created: ReturnType<BootstrapService["addSteeringNote"]>;
		try {
			created = service.addSteeringNote(taskId, nodeId, instruction, ctx.cwd);
		} catch (error) {
			const echoed = scrubSteeringNoteText(instruction, {
				maxChars: Math.max(2500, Array.from(instruction).length),
				singleLine: false,
			});
			throw new Error(`${errorMessage(error)}${echoed ? `\nEntered text:\n${echoed}` : ""}`);
		}
		if (created.concurrently_finished) {
			ctx.ui.notify(
				`Added steering note ${created.note_id} for ${created.node_id} in run ${created.task_id}, but the node finished concurrently (${created.post_state_label ?? "settled"}); the note was not queued for a next attempt and remains recorded as unconsumed.`,
				"warning",
			);
			return;
		}
		const deliveryHint = created.state === "consumed"
			? "claimed on the active attempt"
			: created.target_mode === "running"
				? "will be delivered mid-flight on the active attempt"
				: created.target_mode === "waiting_for_human"
					? "queued during human wait; delivered once the open direction request is answered and consumed"
					: created.target_mode === "parked"
						? "queued for parked node; delivered only if a revision happens"
						: "queued for next attempt";
		ctx.ui.notify(`Added steering note ${created.note_id} for ${created.node_id} in run ${created.task_id} (${deliveryHint}).`, "info");
	};
	const broadcastAndNotifySteeringNote = (
		ctx: ExtensionCommandContext,
		taskId: string,
		target: BroadcastSteeringTarget,
		instruction: string,
	): void => {
		steeringCompletionCache = undefined;
		let result: ReturnType<BootstrapService["broadcastSteeringNote"]>;
		try {
			result = service.broadcastSteeringNote(taskId, target, instruction, ctx.cwd);
		} catch (error) {
			const echoed = scrubSteeringNoteText(instruction, {
				maxChars: Math.max(2500, Array.from(instruction).length),
				singleLine: false,
			});
			throw new Error(`${errorMessage(error)}${echoed ? `\nEntered text:\n${echoed}` : ""}`);
		}
		const targetLabel = result.target.kind === "persona"
			? `persona ${result.target.persona_name}`
			: "all nodes";
		const delivered = result.created.filter(item => !item.concurrently_finished);
		const finished = result.created.filter(item => item.concurrently_finished);
		if (delivered.length > 0) {
			const summary = delivered.map(item => `${item.node_id} (${item.note_id})`).join(", ");
			ctx.ui.notify(
				`Broadcast ${delivered.length} steering note(s) in run ${result.task_id} (${targetLabel}): ${summary}.`,
				"info",
			);
			const parked = delivered.filter(item => item.target_mode === "parked");
			if (parked.length > 0) {
				const parkedSummary = parked.map(item => `${item.node_id} (${item.note_id})`).join(", ");
				ctx.ui.notify(
					`Parked recipient(s) ${parkedSummary}: queued for parked node; delivered only if a revision happens.`,
					"info",
				);
			}
		}
		if (finished.length > 0) {
			const detail = finished.map(item => `${item.node_id} (${item.note_id}: ${item.post_state_label ?? "settled"})`).join(", ");
			ctx.ui.notify(
				`Added ${finished.length} steering note(s) in run ${result.task_id}, but ${detail} finished concurrently; not queued for a next attempt and recorded as unconsumed.`,
				"warning",
			);
		}
		if (result.skipped.length > 0) {
			const detail = result.skipped.map(item => `${item.node_id} (${item.reason})`).join("; ");
			ctx.ui.notify(
				`Skipped ${result.skipped.length} ineligible node(s) in run ${result.task_id}: ${detail}.`,
				"warning",
			);
		}
	};
	const cancelBulkAndNotifySteeringNotes = (
		ctx: ExtensionCommandContext,
		taskId: string,
		target: BulkCancelSteeringTarget,
		targetLabel?: string,
	): void => {
		const result = service.cancelSteeringNotesBulk(taskId, target, ctx.cwd);
		steeringCompletionCache = undefined;
		if (result.cancelled.length === 0 && result.not_cancelled.length === 0) {
			ctx.ui.notify(`No pending steering notes for run ${taskId}${targetLabel ? ` (${targetLabel})` : ""}.`, "info");
			return;
		}
		if (result.cancelled.length > 0) {
			const summary = result.cancelled
				.map(item => `${item.note_id} (${item.node_id})${item.durability_unconfirmed ? " [durability unconfirmed]" : ""}`)
				.join(", ");
			ctx.ui.notify(
				`Cancelled ${result.cancelled.length} pending steering note(s) in run ${result.task_id}${targetLabel ? ` (${targetLabel})` : ""}: ${summary}.`,
				"info",
			);
		}
		if (result.not_cancelled.length > 0) {
			const detail = result.not_cancelled
				.map(item => `${item.note_id}${item.node_id ? ` (${item.node_id})` : ""}: ${item.reason}`)
				.join("; ");
			ctx.ui.notify(
				`Could not cancel ${result.not_cancelled.length} steering note(s) in run ${result.task_id}: ${detail}.`,
				"warning",
			);
		}
	};
	const bootsteerCompletions = (prefix: string) => {
		if (inAgentSession() || !activeProjectCwd) return null;
		const parts = prefix.trim().split(/\s+/).filter(Boolean);
		const trailingSpace = /\s$/.test(prefix);
		const isSubcommand = parts[0] === "list" || parts[0] === "cancel";
		if (!isSubcommand && (parts.length > 2 || (parts.length === 2 && trailingSpace))) return null;
		if (isSubcommand && (parts.length > 3 || (parts.length === 3 && trailingSpace))) return null;
		const warnOnce = (key: string, message: string) => {
			if (!steeringCompletionWarnedKeys.has(key)) {
				steeringCompletionWarnedKeys.add(key);
				activeUi?.notify?.(message, "warning");
			}
		};
		try {
			const now = Date.now();
			if (!steeringCompletionCache || steeringCompletionCache.cwd !== activeProjectCwd || now >= steeringCompletionCache.expiresAt) {
				try {
					const { runs, skipped } = service.discoverSteerableRuns(activeProjectCwd);
					steeringCompletionCache = {
						cwd: activeProjectCwd,
						expiresAt: now + COMPLETION_CACHE_TTL_MS,
						entries: runs,
						skipped,
						nodesByRun: new Map(),
						notesByRun: new Map(),
						personasByRun: new Map(),
					};
					const unwarnedSkipped = skipped.filter(item => {
						const key = `skipped:${item.task_id}:${item.reason}`;
						if (steeringCompletionWarnedKeys.has(key)) return false;
						steeringCompletionWarnedKeys.add(key);
						return true;
					});
					if (unwarnedSkipped.length > 0) {
						warnSkippedSteeringRuns(activeUi, unwarnedSkipped);
					}
				} catch (error) {
					const msg = errorMessage(error);
					steeringCompletionCache = {
						cwd: activeProjectCwd,
						expiresAt: now + COMPLETION_CACHE_TTL_MS,
						entries: [],
						skipped: [],
						nodesByRun: new Map(),
						notesByRun: new Map(),
						personasByRun: new Map(),
						failedReason: msg,
					};
					warnOnce(`discover:${msg}`, `Steering completion discovery warning: ${msg}`);
					return null;
				}
			}
			const cache = steeringCompletionCache;
			if (cache.failedReason !== undefined) return null;
			const runs = cache.entries;
			const runById = new Map(runs.map(run => [run.task_id, run]));
			const attachedActive = graphs.attachedTaskIds().filter(id => runById.has(id));
			const defaultRun = attachedActive.length === 1
				? attachedActive[0]
				: runs.length === 1 ? runs[0]!.task_id : undefined;
			const getCachedNodes = (taskId: string) => {
				if (cache.nodesByRun.has(taskId)) return cache.nodesByRun.get(taskId)!;
				try {
					const nodes = service.listSteerableNodes(taskId, activeProjectCwd);
					cache.nodesByRun.set(taskId, nodes);
					return nodes;
				} catch (error) {
					const msg = errorMessage(error);
					cache.nodesByRun.set(taskId, []);
					warnOnce(`nodes:${taskId}:${msg}`, `Steering completion warning for run ${taskId}: ${msg}`);
					return [];
				}
			};
			const getCachedNotes = (taskId: string) => {
				if (cache.notesByRun.has(taskId)) return cache.notesByRun.get(taskId)!;
				try {
					const notes = service.listSteeringNotes(taskId, { cwd: activeProjectCwd });
					cache.notesByRun.set(taskId, notes);
					return notes;
				} catch (error) {
					const msg = errorMessage(error);
					cache.notesByRun.set(taskId, []);
					warnOnce(`notes:${taskId}:${msg}`, `Steering completion warning for run ${taskId}: ${msg}`);
					return [];
				}
			};
			const getCachedPersonaByInstance = (taskId: string): Map<string, string> => {
				if (cache.personasByRun.has(taskId)) return cache.personasByRun.get(taskId)!;
				try {
					const manifest = service.store.load(taskId, activeProjectCwd, true);
					const map = new Map<string, string>();
					for (const entry of manifest.pane_manifest) {
						if (entry.kind !== "command" && entry.persona_name) {
							map.set(entry.instance_id, entry.persona_name);
						}
					}
					cache.personasByRun.set(taskId, map);
					return map;
				} catch (error) {
					const msg = errorMessage(error);
					cache.personasByRun.set(taskId, new Map());
					warnOnce(`manifest:${taskId}:${msg}`, `Steering completion warning for run ${taskId}: ${msg}`);
					return new Map();
				}
			};
			const items = new Map<string, { value: string; label: string; description?: string }>();
			const add = (value: string, label: string, description?: string) => {
				if (value.startsWith(prefix)) items.set(value, { value, label, ...(description ? { description } : {}) });
			};
			const runItem = (run: typeof runs[number], commandPrefix = "") =>
				add(`${commandPrefix}${run.task_id}`, run.task_id, `${run.topology} ${run.factory_managed ? "factory" : "direct"}; ${run.steerable_nodes} eligible Agent Nodes`);
			const nodeItems = (taskId: string, commandPrefix = "") => {
				for (const node of getCachedNodes(taskId)) {
					add(`${commandPrefix}${node.node_id}`, node.node_id, `${node.persona_name}; ${node.state === "waiting_for_human" ? "human-wait" : node.state}; pending ${node.pending_steering}, consumed ${node.consumed_steering}`);
				}
			};
			const broadcastTargetItems = (taskId: string, commandPrefix = "") => {
				const nodes = getCachedNodes(taskId);
				if (nodes.length > 0) {
					add(`${commandPrefix}@all`, "@all", `all ${nodes.length} eligible Agent Nodes`);
				}
				const personaCounts = new Map<string, number>();
				for (const node of nodes) {
					personaCounts.set(node.persona_name, (personaCounts.get(node.persona_name) ?? 0) + 1);
				}
				for (const [personaName, count] of personaCounts) {
					add(`${commandPrefix}@persona:${personaName}`, `@persona:${personaName}`, `${count} eligible ${count === 1 ? "node" : "nodes"}`);
				}
			};
			const cancelBroadcastTargetItems = (taskId: string, commandPrefix = "") => {
				const pendingNotes = getCachedNotes(taskId).filter(item => item.state === "pending");
				if (pendingNotes.length === 0) return;
				add(`${commandPrefix}@all`, "@all", `${pendingNotes.length} pending ${pendingNotes.length === 1 ? "note" : "notes"}`);
				const personaByInstance = getCachedPersonaByInstance(taskId);
				const pendingByPersona = new Map<string, number>();
				for (const note of pendingNotes) {
					const persona = personaByInstance.get(note.instance_id);
					if (!persona) continue;
					pendingByPersona.set(persona, (pendingByPersona.get(persona) ?? 0) + 1);
				}
				for (const [personaName, count] of pendingByPersona) {
					add(`${commandPrefix}@persona:${personaName}`, `@persona:${personaName}`, `${count} pending ${count === 1 ? "note" : "notes"}`);
				}
			};
			const noteItems = (taskId: string, commandPrefix = "", partial = "") => {
				for (const note of getCachedNotes(taskId).filter(item => item.state === "pending" && item.note_id.startsWith(partial))) {
					add(`${commandPrefix}${note.note_id}`, note.note_id, `pending note for node ${note.node_id}`);
				}
			};
			if (parts.length === 0 || (parts.length === 1 && !trailingSpace)) {
				for (const subcommand of ["list", "cancel"]) add(subcommand, subcommand, "");
				for (const run of runs) runItem(run);
				if (defaultRun) {
					broadcastTargetItems(defaultRun);
					nodeItems(defaultRun);
				}
			} else if (parts[0] === "cancel") {
				const rest = parts.slice(1);
				if (rest.length === 0 || (rest.length === 1 && runById.has(rest[0]!))) {
					if (rest.length === 1) {
						cancelBroadcastTargetItems(rest[0]!, `cancel ${rest[0]} `);
						noteItems(rest[0]!, `cancel ${rest[0]} `);
					} else {
						for (const run of runs) runItem(run, "cancel ");
						if (defaultRun) {
							cancelBroadcastTargetItems(defaultRun, "cancel ");
							noteItems(defaultRun, "cancel ");
						}
					}
				} else if (rest.length === 1) {
					for (const run of runs) runItem(run, "cancel ");
					if (defaultRun) {
						cancelBroadcastTargetItems(defaultRun, "cancel ");
						noteItems(defaultRun, "cancel ", rest[0]!);
					}
				} else {
					const run = runById.get(rest[0]!);
					if (run && (rest.length === 2 || trailingSpace)) {
						cancelBroadcastTargetItems(run.task_id, `cancel ${run.task_id} `);
						noteItems(run.task_id, `cancel ${run.task_id} `, trailingSpace ? "" : rest[1]!);
					}
				}
			} else if (parts[0] === "list") {
				if (parts.length === 1 || (parts.length === 2 && !trailingSpace)) {
					for (const run of runs) runItem(run, "list ");
					if (defaultRun) nodeItems(defaultRun, "list ");
				} else if (parts.length === 2 && runById.has(parts[1]!)) {
					nodeItems(parts[1]!, `list ${parts[1]} `);
				}
			} else if (parts.length === 1) {
				const run = runById.get(parts[0]!);
				if (run && trailingSpace) {
					broadcastTargetItems(run.task_id, `${run.task_id} `);
					nodeItems(run.task_id, `${run.task_id} `);
				}
			} else if (parts.length === 2) {
				const run = runById.get(parts[0]!);
				if (run) {
					broadcastTargetItems(run.task_id, `${run.task_id} `);
					nodeItems(run.task_id, `${run.task_id} `);
				}
			}
			return items.size ? [...items.values()] : null;
		} catch (error) {
			const msg = errorMessage(error);
			warnOnce(`outer:${msg}`, `Steering completion discovery warning: ${msg}`);
			return null;
		}
	};
	pi.registerCommand("bootsteer", {
		description: "Guide, attach, list, or cancel human-authored runtime steering notes: /bootsteer, /bootsteer [task_id] <node_id> <instruction>, /bootsteer [task_id] @all <instruction>, /bootsteer [task_id] @persona:<name> <instruction>, /bootsteer list [task_id] [node_id], /bootsteer cancel [task_id] [note_id] (@all | @persona:<name>)",
		getArgumentCompletions: bootsteerCompletions,
		handler: async (args, ctx) => {
			if (inAgentSession()) {
				ctx.ui?.notify?.("/bootsteer cannot run from a Bootstrap worker session", "error");
				return;
			}
			try {
				const rawArgs = typeof args === "string" ? args : "";
				const first = splitFirstToken(rawArgs);
				if (!first) {
					if (!ctx.hasUI || !ctx.ui?.select || !ctx.ui?.editor) {
						throw new Error("Interactive /bootsteer requires Pi UI picker and editor support");
					}
					const taskId = await resolveDefaultSteeringRun(ctx, false, true);
					if (!taskId) return; // Esc from the Run picker.
					const nodes = service.listSteerableNodes(taskId, ctx.cwd);
					if (nodes.length === 0) {
						ctx.ui.notify(`Run ${taskId} has no eligible Agent Nodes for steering.`, "info");
						return;
					}
					const personaGroups = new Map<string, typeof nodes>();
					for (const node of nodes) {
						const group = personaGroups.get(node.persona_name) ?? [];
						group.push(node);
						personaGroups.set(node.persona_name, group);
					}
					const personaCounts = [...personaGroups.values()].map(group => group.length);
					const minPersona = Math.min(...personaCounts);
					const maxPersona = Math.max(...personaCounts);
					const personaReach = minPersona === maxPersona
						? `${minPersona} ${minPersona === 1 ? "node" : "nodes"}`
						: `${minPersona}-${maxPersona} nodes`;
					const targetChoices = [
						`A node — 1 node (${nodes.length} eligible)`,
						`A persona — ${personaReach} (${personaGroups.size} ${personaGroups.size === 1 ? "persona" : "personas"})`,
						`All nodes — ${nodes.length} ${nodes.length === 1 ? "node" : "nodes"}`,
					];
					const targetChoice = await ctx.ui.select(`Select steering target type in run ${taskId}`, targetChoices);
					if (typeof targetChoice !== "string") return; // Esc from target-type picker.
					const targetIdx = targetChoices.indexOf(targetChoice);
					if (targetIdx === 0) {
						const node = await pickSteerableNode(ctx, taskId);
						if (!node) return; // Esc from the Agent Node picker, or no eligible nodes.
						const instruction = await ctx.ui.editor(`Steering note for ${node.node_id} (${node.persona_name}; ${node.state === "waiting_for_human" ? "human-wait" : node.state}). Enter a multi-line instruction.`);
						if (typeof instruction !== "string" || !instruction.trim()) return; // Esc or an empty editor submission.
						addAndNotifySteeringNote(ctx, taskId, node.node_id, instruction);
						return;
					}
					if (targetIdx === 1) {
						const personaEntries = [...personaGroups.entries()];
						const personaChoices = personaEntries.map(
							([name, group]) => `${name} — ${group.length} ${group.length === 1 ? "node" : "nodes"} (${group.map(n => n.node_id).join(", ")})`,
						);
						const selectedPersona = await ctx.ui.select(`Select a Persona to steer in run ${taskId}`, personaChoices);
						if (typeof selectedPersona !== "string") return; // Esc from persona picker.
						const chosen = personaEntries[personaChoices.indexOf(selectedPersona)];
						if (!chosen) return;
						const [personaName, group] = chosen;
						const instruction = await ctx.ui.editor(
							`Steering note for persona ${personaName} (${group.length}): ${group.map(n => n.node_id).join(", ")}. Enter a multi-line instruction.`,
						);
						if (typeof instruction !== "string" || !instruction.trim()) return;
						broadcastAndNotifySteeringNote(ctx, taskId, { kind: "persona", personaName }, instruction);
						return;
					}
					if (targetIdx === 2) {
						const instruction = await ctx.ui.editor(
							`Steering note for all nodes (${nodes.length}): ${nodes.map(n => n.node_id).join(", ")}. Enter a multi-line instruction.`,
						);
						if (typeof instruction !== "string" || !instruction.trim()) return;
						broadcastAndNotifySteeringNote(ctx, taskId, { kind: "all" }, instruction);
						return;
					}
					return;
				}
				if (first.token === "list") {
					const tokens = first.rest.trim() ? first.rest.trim().split(/\s+/) : [];
					if (tokens.length > 2) throw new Error("Usage: /bootsteer list [task_id] [node_id]");
					let taskId: string;
					let nodeId: string | undefined;
					if (tokens.length === 0) {
						const selected = await resolveDefaultSteeringRun(ctx, true, true);
						if (!selected) return;
						taskId = selected;
					} else if (tokens.length === 1) {
						if (service.hasRun(tokens[0]!, ctx.cwd)) {
							taskId = tokens[0]!;
						} else if (isActiveSteeringRun(tokens[0]!, ctx)) {
							taskId = tokens[0]!;
						} else {
							let defaultRun: string | undefined;
							let noActiveRunError: unknown;
							try { defaultRun = await resolveDefaultSteeringRun(ctx, true, true); }
							catch (err) {
								if (!/No active steerable runs|Multiple active runs/i.test(errorMessage(err))) throw err;
								noActiveRunError = err;
							}
							if (!defaultRun) {
								if (service.hasRun(tokens[0]!, ctx.cwd)) taskId = tokens[0]!;
								else if (noActiveRunError) throw noActiveRunError;
								else return; // Esc from a multi-Run picker.
							} else {
								const isNodeInDefault = service.store.load(defaultRun, ctx.cwd, true).pane_manifest.some(
									entry => entry.node_id.toLowerCase() === tokens[0]!.toLowerCase(),
								);
								if (isNodeInDefault) { taskId = defaultRun; nodeId = tokens[0]!; }
								else if (service.hasRun(tokens[0]!, ctx.cwd)) taskId = tokens[0]!;
								else { taskId = defaultRun; nodeId = tokens[0]!; }
							}
						}
					} else { taskId = tokens[0]!; nodeId = tokens[1]!; }
					let notes: ReturnType<BootstrapService["listSteeringNotes"]>;
					try {
						notes = service.listSteeringNotes(taskId, { nodeId, cwd: ctx.cwd });
					} catch (error) {
						if (error instanceof MissingSteeringSessionError) {
							if (error.cleaned) {
								ctx.ui.notify(`Session files were removed for finished run ${taskId}; steering history is unavailable.`, "info");
								return;
							}
							throw error;
						}
						throw error;
					}
					if (notes.length === 0) {
						ctx.ui.notify(`No steering notes recorded for run ${taskId}${nodeId ? ` (node ${nodeId})` : ""}.`, "info");
						return;
					}
					const manifest = service.store.load(taskId, ctx.cwd, true);
					const { home } = service.getEnvironment();
					const blockedPaths = [manifest.session_dir, manifest.project_cwd, home];
					const lines = notes.map(note => {
						const attemptPart = note.attempt_id ? ` attempt=${note.attempt_id}` : "";
						const timePart = note.claimed_at ? `claimed=${note.claimed_at}` : note.cancelled_at ? `cancelled=${note.cancelled_at}` : `created=${note.created_at}`;
						const snippet = scrubSteeringNoteText(note.text, { maxChars: STEERING_DISPLAY_MAX_CHARS, blockedPaths });
						return `- ${note.note_id} | node=${note.node_id} | state=${note.state}${attemptPart} | ${timePart} | ${snippet}`;
					});
					ctx.ui.notify(`Steering notes for run ${taskId}${nodeId ? ` (node ${nodeId})` : ""}:\n${lines.join("\n")}`, "info");
					return;
				}
				if (first.token === "cancel") {
					const tokens = first.rest.trim() ? first.rest.trim().split(/\s+/) : [];
					if (tokens.length > 2) throw new Error("Usage: /bootsteer cancel [task_id] [note_id|@all|@persona:<name>]");
					let taskId: string;
					let targetToken: string | undefined;
					if (tokens.length === 0) {
						const selected = await resolveDefaultSteeringRun(ctx, false, true);
						if (!selected) return;
						taskId = selected;
					} else if (tokens.length === 1) {
						if (tokens[0] === "@all" || tokens[0]!.startsWith("@")) {
							const selected = await resolveDefaultSteeringRun(ctx, false, true);
							if (!selected) return;
							taskId = selected;
							targetToken = tokens[0]!;
						} else if (isActiveSteeringRun(tokens[0]!, ctx) || service.hasRun(tokens[0]!, ctx.cwd)) {
							taskId = tokens[0]!;
						} else {
							const selected = await resolveDefaultSteeringRun(ctx, false, true);
							if (!selected) return;
							taskId = selected;
							targetToken = tokens[0]!;
						}
					} else {
						taskId = tokens[0]!;
						targetToken = tokens[1]!;
					}
					if (!targetToken) {
						const picked = await pickPendingSteeringCancelTarget(ctx, taskId);
						if (!picked) return; // Esc or no pending notes: no cancellation is written.
						if (picked.kind === "note_ids") {
							cancelBulkAndNotifySteeringNotes(ctx, taskId, { kind: "note_ids", noteIds: picked.noteIds }, "matching text");
							return;
						}
						targetToken = picked.noteId;
					}
					if (targetToken === "@all") {
						cancelBulkAndNotifySteeringNotes(ctx, taskId, { kind: "all" }, "@all");
						return;
					}
					if (targetToken.startsWith("@persona:")) {
						const personaName = targetToken.slice("@persona:".length);
						cancelBulkAndNotifySteeringNotes(ctx, taskId, { kind: "persona", personaName }, targetToken);
						return;
					}
					if (targetToken.startsWith("@")) {
						const safeTarget = scrubSteeringNoteText(targetToken, { maxChars: 120, redactGenericPaths: true }) || "<invalid>";
						throw new Error(`Unknown steering target "${safeTarget}"; expected @all, @persona:<name>, or a note_id`);
					}
					const cancelled = service.cancelSteeringNote(taskId, targetToken, ctx.cwd);
					steeringCompletionCache = undefined;
					ctx.ui.notify(`Cancelled steering note ${cancelled.note_id} for node ${cancelled.node_id} in run ${cancelled.task_id}.`, "info");
					return;
				}
				let taskId: string;
				let targetToken: string;
				let instruction: string;
				const isExplicitNonTerminalRun = (
					isActiveSteeringRun(first.token, ctx)
					|| isMissingSessionSteeringRun(first.token, ctx)
					|| (graphs.attachedTaskIds().includes(first.token) && service.isActiveNonTerminalRun(first.token))
					|| service.isActiveNonTerminalRun(first.token, ctx.cwd)
				);
				if (isExplicitNonTerminalRun) {
					taskId = first.token;
					const second = splitFirstToken(first.rest);
					if (!second) throw new Error("Usage: /bootsteer <task_id> <node_id|@all|@persona:<name>> <instruction>");
					targetToken = second.token;
					instruction = second.rest;
				} else {
					const selected = await resolveDefaultSteeringRun(ctx, false, true);
					if (!selected) return; // Esc from the Run picker.
					taskId = selected;
					targetToken = first.token;
					instruction = first.rest;
				}
				if (targetToken === "@all") {
					broadcastAndNotifySteeringNote(ctx, taskId, { kind: "all" }, instruction);
					return;
				}
				if (targetToken.startsWith("@persona:")) {
					const personaName = targetToken.slice("@persona:".length);
					broadcastAndNotifySteeringNote(ctx, taskId, { kind: "persona", personaName }, instruction);
					return;
				}
				if (targetToken.startsWith("@")) {
					const safeTarget = scrubSteeringNoteText(targetToken, { maxChars: 120, redactGenericPaths: true }) || "<invalid>";
					throw new Error(`Unknown steering target "${safeTarget}"; expected @all, @persona:<name>, or <node_id>`);
				}
				addAndNotifySteeringNote(ctx, taskId, targetToken, instruction);
			} catch (error) {
				ctx.ui?.notify?.(errorMessage(error), "error");
			}
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		observedTerminalRuns.clear();
		inFlightWaitCounts.clear();
		stopWatchingRequests();
		revokeManagerAuthority(activeAuthority);
		sessionShutDown = false;
		activeBinding = currentBinding(ctx);
		activeProjectCwd = ctx.cwd;
		activeUi = ctx.ui;
		steeringCompletionCache = undefined;
		steeringCompletionWarnedKeys.clear();
		// Factory manager capabilities require OS boot/process identity and are created lazily only
		// when a factory operation is requested; ordinary standalone sessions remain independent.
		activeAuthority = undefined;
		graphs.reset();
		applyExtensionDefaults(import.meta.url, ctx);
		if (daemonMode) {
			if (factoryStoreError) {
				process.stderr.write(`[factory-daemon] [error] ${factoryStoreError}\n`);
				process.exit(1);
			}
			daemonTakeoverFailures.clear();
			daemonUnkeyedTakeoverFailures.length = 0;
			daemonSessionCtx = ctx;
			daemonWatchCtx = createDaemonWatchContext(ctx);
			if (!daemonServer) {
				const { env, home } = service.getEnvironment();
				const socketPath = resolveDaemonSocketPath(env, home);
				try {
					daemonServer = await createDaemonControlServer({
						socketPath,
						onRequest: handleDaemonControlRequest,
						onError: err => {
							process.stderr.write(`[factory-daemon] [error] control server: ${err.message}\n`);
						},
					});
				} catch (error) {
					process.stderr.write(`[factory-daemon] [error] ${errorMessage(error)}\n`);
					process.exit(1);
				}
			}
			const startup: Promise<void> = (runManagerMode ? Promise.resolve() : resumeDaemonMembers(ctx)).finally(() => {
				if (daemonStartupPromise === startup) daemonStartupPromise = undefined;
			});
			daemonStartupPromise = startup;
			await startup;
		}
	});
	// Pi applies transcript tool names while registering tools, including tools registered by later session_start hooks.
	// Reconcile after those hooks to preserve their restored names. Pi 1.7.0 can still clear pending names for later resources_discover hooks.
	pi.on("resources_discover", async (_event, ctx) => {
		if (inAgentSession()) return;
		const desired = new Set<string>();
		try {
			// Discovery is read-only and must not create a factory store in ordinary sessions.
			try {
				if (!factoryStoreError && pathEntryExists(factoryStore)) {
					const factories = factory({ action: "list", busy_timeout_ms: 200 });
					if (factories.length) desired.add("factory_inspect");
				}
			} catch { /* Commands can inspect unavailable evidence explicitly. */ }
			let hasOpenRun = false;
			try {
				for (const run of service.store.list(Number.MAX_SAFE_INTEGER)) {
					try {
						if (run.status !== "cleaned" && samePath(run.project_cwd, ctx.cwd)) {
							hasOpenRun = true;
							break;
						}
					} catch { /* Skip malformed per-record evidence without aborting discovery. */ }
				}
			} catch { /* Reconcile from factory and local run evidence already read. */ }
			if (!hasOpenRun) {
				try { hasOpenRun = service.store.listLocalOnly(ctx.cwd).some(run => run.status !== "cleaned"); }
				catch { /* Reconcile from factory and run evidence already read. */ }
			}
			if (hasOpenRun) for (const name of runTools) desired.add(name);
		} catch {
			// Discovery is best-effort; always reconcile any capabilities supported by evidence already read.
		} finally {
			try { reconcileLazyTools(desired); }
			catch { /* An unavailable tool-selection facade must not crash session startup. */ }
		}
	});
	pi.on("session_shutdown", async () => {
		observedTerminalRuns.clear();
		inFlightWaitCounts.clear();
		stopWatchingRequests();
		if (daemonServer) {
			const server = daemonServer;
			daemonServer = undefined;
			try { await server.close(); } catch { /* best-effort close during shutdown */ }
		}
		daemonSessionCtx = undefined;
		daemonWatchCtx = undefined;
		daemonStartupPromise = undefined;
		daemonTakeoverFailures.clear();
		daemonUnkeyedTakeoverFailures.length = 0;
		daemonRunLog = undefined;
		revokeManagerAuthority(activeAuthority);
		activeAuthority = undefined;
		activeBinding = undefined;
		activeProjectCwd = undefined;
		activeUi = undefined;
		steeringCompletionCache = undefined;
		steeringCompletionWarnedKeys.clear();
		sessionShutDown = true;
		graphs.reset();
	});
}
