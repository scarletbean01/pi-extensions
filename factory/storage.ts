import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ConstraintProvenance, LearnedConstraintEntry } from "../bootstrap/constraints.ts";
import { CONSTRAINT_PROPOSALS_TABLE_SQL, hasProposalTable, type ConstraintProposalView } from "../bootstrap/constraint-proposals.ts";
import type { NodeAttemptCount } from "../bootstrap/contracts.ts";
import {
	inspectFactoryReleaseState,
	parseNormalizedFactoryManagedInfo,
	PROVEN_NON_RELEASE_ERROR,
	verifyFactoryNonReleaseEvidence,
	verifyTerminallySupersededNonReleaseAttempt,
	type StoredAttemptWithRowId,
} from "../bootstrap/factory-evidence.ts";
import {
	buildAttemptRow,
	buildCheckoutHoldRow,
	buildFactoryHoldRow,
	buildFactoryPointerRow,
	buildFactoryVersionRow,
	buildStateRow,
	managerRecordDigest,
	MISSING_DELETION_TABLE_ERROR,
	parseVersionToken,
	QUEUED_DISPOSITIONS,
	sha256Hex,
	stateRecordDigest,
	VALID_HOLD_STATES,
	validateAttemptRow,
	validateCheckoutHoldRow,
	validateFactoryDeletionRow,
	validateFactoryHoldRow,
	validateFactoryPointerRow,
	validateFactoryVersionRow,
	validateInputRow,
	validateManagedRunRow,
	type InputDisposition,
	type StoredAttempt,
	type StoredCheckoutHold,
	type StoredFactory,
	type StoredFactoryDeletion,
	type StoredFactoryHold,
	type StoredFactoryPointer,
	type StoredFactoryVersion,
	type StoredInput,
	type StoredManagedRun,
	type StoredManager,
	type StoredState,
} from "../bootstrap/factory-records.ts";
import {
	DIRECTION_APPROVAL_TABLE_SQL,
	DIRECTION_DELIVERY_TABLE_SQL,
	migrateRequestMailboxes,
	REQUEST_TABLE_SQL,
	requestVersion,
	REVISION_ESCALATION_TABLE_SQL,
	type DirectionRequestView,
} from "../bootstrap/factory-requests.ts";
import type { SettlementObservations } from "../bootstrap/factory-settlement.ts";
import type { InterventionPolicy } from "../bootstrap/intervention.ts";
import type { BootstrapService, SteeringProjection } from "../bootstrap/lifecycle.ts";
import {
	atomicJson,
	coordAnchorPath,
	coordMetaRecordDigest,
	errorMessage,
	parseCoordAnchor,
	pathEntryExists,
	readJson,
	type BootstrapManifest,
	type FactoryManagedInfo,
} from "../bootstrap/session-store.ts";

export const MAX_BRIEF_BYTES = 16 * 1024;
export const MAX_QUEUED_INPUTS = 32;
export const MAX_REFERENCE_BYTES = 256;

export type Definition = ReturnType<BootstrapService["prepareDefinition"]>;
export type SessionModel = Parameters<BootstrapService["prepareDefinition"]>[1];

export interface SessionBinding {
	pi_session_id?: string;
	pi_session_file?: string;
}

export interface ManagerAuthority {
	readonly incarnation_id: string;
}

export interface AuthorityRecord {
	incarnation_id: string;
	secret_digest: string;
	pi_session_id: string | null;
	pi_session_file: string | null;
	pid: number;
	revoked: boolean;
}

const authorities = new WeakMap<ManagerAuthority, AuthorityRecord>();
const revokedIncarnations = new Set<string>();

export const digest = sha256Hex;

function processIncarnation(pid: number): { boot: string; start: string } {
	try {
		const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const afterCommand = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
		const start = afterCommand[19]; // proc stat field 22 (starttime)
		if (!/^[0-9a-f-]{36}$/i.test(boot) || !/^\d+$/.test(start ?? "")) throw new Error("invalid process incarnation evidence");
		return { boot, start };
	} catch (error) {
		throw new Error(`Cannot establish durable process incarnation identity for PID ${pid}; refusing management without boot and process-start evidence (${errorMessage(error)})`);
	}
}

function managerIncarnationId(pid: number): string {
	const identity = processIncarnation(pid);
	return `${randomUUID()}|${identity.boot}|${pid}|${identity.start}`;
}

export function priorManagerCanStillRun(manager: StoredManager): boolean {
	// A live Pi process may have replaced /new or /resume'd its session. Its old authority was
	// explicitly revoked by the extension lifecycle, so PID identity alone must not strand takeover.
	if (manager.pid === process.pid && revokedIncarnations.has(manager.incarnation_id)) return false;
	const parts = manager.incarnation_id.split("|");
	if (parts.length !== 4 || !/^[0-9a-f-]{36}$/i.test(parts[0]) || !/^[0-9a-f-]{36}$/i.test(parts[1]) || !/^\d+$/.test(parts[2]) || !/^\d+$/.test(parts[3])) throw new Error("Recorded manager incarnation identity is unavailable or damaged; refusing takeover");
	if (Number(parts[2]) !== manager.pid) throw new Error("Recorded manager incarnation PID does not match manager record; refusing takeover");
	const currentBoot = processIncarnation(process.pid).boot;
	if (parts[1] !== currentBoot) return false;
	try { return processIncarnation(manager.pid).start === parts[3]; }
	catch (error) {
		if (/ENOENT|ESRCH/.test(errorMessage(error))) return false;
		throw error;
	}
}

export function createManagerAuthority(binding?: SessionBinding): ManagerAuthority {
	const incarnation_id = managerIncarnationId(process.pid);
	const secret = randomBytes(32).toString("hex");
	const handle: ManagerAuthority = Object.freeze({ incarnation_id });
	authorities.set(handle, {
		incarnation_id,
		secret_digest: digest(secret),
		pi_session_id: typeof binding?.pi_session_id === "string" && binding.pi_session_id.length > 0 ? binding.pi_session_id : null,
		pi_session_file: typeof binding?.pi_session_file === "string" && binding.pi_session_file.length > 0 ? binding.pi_session_file : null,
		pid: process.pid,
		revoked: false,
	});
	return handle;
}

export function revokeManagerAuthority(authority: ManagerAuthority | undefined): void {
	if (!authority) return;
	const record = authorities.get(authority);
	if (record) { record.revoked = true; revokedIncarnations.add(record.incarnation_id); }
}

export function requireAuthority(authority: unknown): AuthorityRecord {
	if (!authority || typeof authority !== "object") {
		throw new Error("Untrusted or missing managing session authority; explicitly resume management in an interactive Pi session");
	}
	const record = authorities.get(authority as ManagerAuthority);
	if (!record) {
		throw new Error("Untrusted managing session authority; authority cannot be forged or inherited from saved state");
	}
	if (record.revoked) {
		throw new Error("Managing session authority has been closed or replaced; explicitly resume management in the active session");
	}
	return record;
}

export function authorityMatches(row: StoredManager, record: AuthorityRecord): boolean {
	return (
		!record.revoked
		&& row.incarnation_id === record.incarnation_id
		&& row.authority_digest === record.secret_digest
		&& row.pi_session_id === record.pi_session_id
		&& row.pi_session_file === record.pi_session_file
		&& row.pid === record.pid
	);
}

export type List = { action: "list"; all?: boolean; include_damaged?: boolean; busy_timeout_ms?: number };
export type Identities = { action: "identities" };
export type Inspect = { action: "inspect"; factory_id: string; version?: string };
export type PublicationTarget = { action: "publication_target"; factory_id: string };
export type ReceiptLookup =
	| { action: "receipt"; factory_id: string; reference: string; input_id?: never }
	| { action: "receipt"; factory_id: string; input_id: string; reference?: never };
export type VerifyManager = { action: "verify_manager"; factory_id: string; authority: ManagerAuthority };
export type Publish = { action: "publish"; name: string; draft: unknown; sessionModel?: SessionModel };
/**
 * Publication of an already-managed factory is owned by its managing session: `authority` must be that session's live capability, and the optional
 * `assertAuthority` hook (the caller's live session/binding check) runs inside the write transaction and again at the commit boundary. A factory that is
 * unmanaged when the transaction runs may still be updated or restored by explicit human action without any authority, which creates none.
 */
export type PublicationAuthority = { authority?: ManagerAuthority; assertAuthority?: () => void };
export type Update = { action: "update"; factory_id: string; draft: unknown; sessionModel?: SessionModel; expected_current_version?: string } & PublicationAuthority;
export type Restore = { action: "restore"; factory_id: string; from_version: string; expected_current_version?: string } & PublicationAuthority;
export type Binding = { action: "binding"; factory_id: string; bound_version: string };
export type ListProposals = { action: "proposals"; factory_id: string; run_id?: string };
export type FactoryRead = List | Identities | Inspect | PublicationTarget | ReceiptLookup | Binding;

export interface DeleteFactoryTarget {
	factory_id: string;
	name: string;
	current_version: string;
	consequences: string;
}
export interface FactoryDeletionInfo {
	deleted_at: string;
	deleted_by: {
		incarnation_id: string;
		pi_session_id: string | null;
		pi_session_file: string | null;
		pid: number;
	};
}
export interface DeleteFactoryResult {
	deleted: boolean;
	already_deleted: boolean;
	factory_id: string;
	name: string;
	deletion?: FactoryDeletionInfo;
	message: string;
}
export interface FactoryCancellationTarget {
	factory_id: string;
	input_id: string;
	attempt_id: string;
	task_id: string;
	bound_version: string;
	consequences: string;
}
/** What the direct human sees and confirms: the exact run, both holds, what is missing or contradictory, and the consequences. */
export interface ClearanceTarget {
	factory_id: string;
	input_id: string;
	attempt_id: string;
	task_id: string;
	bound_version: string;
	canonical_checkout: string;
	holds: { factory_held_at: string; checkout_held_at: string };
	missing_or_contradictory: string[];
	/** The part of `missing_or_contradictory` that comes from the attempt's own records, as opposed to the run's execution observations. */
	evidence_problems: string[];
	/** True when the run's evidence could not be read at all when the dialog was shown; the human accepts that, and a run readable at the dialog but unreadable at commit is refused. */
	evidence_unreadable: boolean;
	action: string;
	consequences: string;
}
/** The human's own statements, collected by the direct command adapter alongside the confirmation; never a model-supplied flag. */
export interface ClearanceDecision { reason: string; evidence: string; acknowledged_unknown_effects: boolean }
export interface ClearanceRecord {
	cleared_at: string;
	reason: string;
	evidence: string;
	acknowledged_unknown_effects: true;
	/** The input's disposition at clearance, kept because clearance retires it without rewriting what was recorded. */
	prior_input_disposition: string;
	missing_or_contradictory: string[];
	/** The run's own settlement observations at clearance, kept apart from clearance: execution settlement stays whatever the evidence said. */
	observations: SettlementObservations;
	released_holds: { factory_held_at: string; checkout_held_at: string };
	/** Source rows exactly as they were at clearance. Retiring the input and deleting the holds and run association must never destroy a contradictory record, so their full content is kept here. */
	source_records: { input: StoredInput; managed_run: StoredManagedRun | null; factory_hold: StoredFactoryHold; checkout_hold: StoredCheckoutHold };
}
export type RetirementDiagnostic = { attempt_id: string; task_id: string; reason: string };
export type ExhaustionConfirmation = Readonly<Pick<DirectionRequestView, "factory_id" | "input_id" | "task_id" | "request_id" | "node_attempt_id" | "exhaustion"> & { choice: "takeover" | "discard" }>;
export interface ConstraintConfirmationTarget {
	proposal_id?: string;
	constraint_id?: string;
	action: "add" | "retire";
	factory_id: string;
	factory_name: string;
	canonical_checkout: string;
	text: string;
	normalized_text_digest: string;
	constraints_file_digest: string;
	provenance: ConstraintProvenance;
	conflicting_ids: string[];
	named_conflicts: Array<{ id: string; text: string; provenance: ConstraintProvenance; status: "active" | "retired" }>;
	active_constraints: Array<{ id: string; text: string; provenance: ConstraintProvenance; is_named_conflict: boolean }>;
	assigned_constraint_id?: string;
}
export type ConstraintConfirmationBinding = {
	proposal_id: string;
	normalized_text_digest: string;
	factory_id: string;
	canonical_checkout: string;
	action: "add" | "retire";
	constraints_file_digest: string;
};
export interface ConstraintConflictTarget {
	proposal_id: string;
	action: "add" | "retire";
	factory_id: string;
	factory_name: string;
	canonical_checkout: string;
	text: string;
	normalized_text_digest: string;
	conflict_reason: string;
	current_constraints_digest: string;
	current_constraints: LearnedConstraintEntry[];
	intended_entry?: LearnedConstraintEntry;
	projected_entries?: LearnedConstraintEntry[];
	projected_digest?: string;
	reapply_error?: string;
	provenance: ConstraintProvenance;
}
export type ConstraintConflictDecision =
	| { resolution: "reconfirm" }
	| { resolution: "abandon"; reason?: string }
	| "cancel"
	| undefined;

export type Identity = { factory_id: string; name: string };
export type ManagementState = "unmanaged" | "managed";
export type Factory = Identity & {
	current_version: string;
	management: ManagementState;
	deleted?: boolean;
	deletion?: FactoryDeletionInfo;
	deletion_error?: string;
};
export type RequestsListResult = DirectionRequestView[] & {
	readonly deleted?: boolean;
	readonly deletion?: FactoryDeletionInfo;
};
export type ProposalsListResult = ConstraintProposalView[] & {
	readonly deleted?: boolean;
	readonly deletion?: FactoryDeletionInfo;
};

export type FactoryNodePolicySummary =
	| {
		kind?: "agent";
		node_id: string;
		persona_name: string;
		model: string;
		thinking: string;
		tools: { mode: "declared"; names: string[] } | { mode: "inherit"; note: string };
		skills: { mode: "declared"; names: string[] } | { mode: "inherit"; note: string };
		extensions: { mode: "isolated" | "inherit" | "inherit_with_additions"; declared: string[]; paths: string[]; note: string };
		mcp?: { mode: "disabled" | "inherit"; note: string };
		context_files?: { mode: "disabled" | "inherit"; note: string };
		/** Present only for a node the definition opted in to ask a human for direction. */
		intervention?: InterventionPolicy;
	}
	| {
		kind: "command";
		node_id: string;
		command: string;
		args: string[];
		working_directory: string;
	};

export interface FactoryVersionSummary {
	version: string;
	digest: string;
	created_at: string | null;
	restored_from_version: string | null;
	corrupt_reason?: string;
}

export interface AttemptSummary {
	attempt_id: string;
	factory_id: string;
	input_id: string;
	bound_version: string;
	current_version?: string;
	request_id: string;
	task_id: string;
	canonical_checkout: string;
	state: string;
	release_authorized: boolean;
	release_authorized_at: string | null;
	error: string | null;
	created_at: string;
	updated_at: string;
	uncertainty?: string[];
	non_release_proof?: { status: "proven" | "not_proven"; reason: string };
	retry_eligibility?: { eligible: boolean; reason: string };
	/** For the attempt holding capacity: whether an operator may clear the hold, what is missing or contradictory, and the exact action. */
	clearance_eligibility?: ClearanceEligibility;
	/** Set once an operator cleared the hold; separate from `settlement`, which keeps what the evidence said about execution. */
	clearance?: ClearanceRecord;
	historical?: boolean;
	/** Cancellation intent, resource closure, execution settlement and capacity release, each observed separately. */
	settlement?: AttemptSettlement;
	node_policies?: Record<string, FactoryNodePolicySummary>;
	/** Report-only per-node attempt and rollback counts derived from upstream-index.json. */
	node_counts?: NodeAttemptCount[];
	node_counts_error?: string;
	run?: {
		status: BootstrapManifest["status"];
		phase: string;
		error?: string;
		release_marker_present: boolean;
		abort_marker_present: boolean;
		outcome?: unknown;
		session_dir_removed?: boolean;
		pending?: string[];
		worker_errors?: string[];
		delivery_errors?: string[];
		learned_constraints?: { digest: string; used_ids: string[] };
	};
}

export interface ClearanceEligibility {
	eligible: boolean;
	reason: string;
	holds: { factory_held_at?: string; checkout_held_at?: string };
	missing_or_contradictory: string[];
	evidence_problems: string[];
	evidence_unreadable: boolean;
	resume_risk: string[];
	action: string;
	consequences: string;
}

export const CLEARANCE_ACTION = "Record an operator clearance for this exact run: release both its factory capacity hold and its checkout hold, and retire its input from launch eligibility.";
export const CLEARANCE_CONSEQUENCES = "VERIFY FIRST that no process of this run is still running; confirmation is your own assurance, the factory cannot check it. Past execution is not resolved: its recorded outcome and every source record are kept, no effect is undone, and nothing is launched or replayed on its behalf (intentional repetition needs a new submission). Effects of the original run on the checkout are unknown. If its work can still resume, it will conflict with whatever uses the checkout next. Confirmation never overrides evidence that conflicting work may still resume.";

/** The current released attempt that owns the factory's capacity holds, if any. */
export function heldReleasedAttempt(view: Pick<Inspection, "attempts">): AttemptSummary | undefined {
	return view.attempts.find(item => !item.historical && item.release_authorized && item.state === "released");
}

/** Both holds must belong to exactly this attempt's run in this factory database. */
export function assertOwnsBothHolds(db: DatabaseSync, factoryId: string, attempt: Pick<StoredAttempt, "attempt_id" | "task_id" | "canonical_checkout">, factoryDbPath: string, subject: string): { fHold: StoredFactoryHold; cHold: StoredCheckoutHold } {
	const fHold = selectFactoryHold(db, factoryId);
	const cHold = selectCheckoutHold(db, attempt.canonical_checkout);
	if (!fHold || !cHold || fHold.attempt_id !== attempt.attempt_id || cHold.attempt_id !== attempt.attempt_id || fHold.task_id !== attempt.task_id || cHold.task_id !== attempt.task_id || cHold.factory_db_path !== realpathSync(factoryDbPath)) throw new Error(`${subject} does not own both capacity holds`);
	return { fHold, cHold };
}

export interface AttentionItem { kind: "failed_run" | "uncertain" | "intervention" | "constraint_proposal" | "report_notice"; attempt_id?: string; input_id?: string; task_id?: string; request_id?: string; proposal_id?: string; reason: string }

export type AttemptSettlement = SettlementObservations & { capacity_release: "held" | "released"; settled_at?: string; released_holds?: { factory_held_at: string; checkout_held_at: string } };

const SETTLEMENT_PREFIX = "settlement:";
export function encodeSettlement(obs: SettlementObservations, settledAt: string, holds: { factory_held_at: string; checkout_held_at: string }): string {
	// The hold rows are deleted on settlement; their history is kept here, inside the digest-protected attempt record.
	return SETTLEMENT_PREFIX + JSON.stringify({ ...obs, capacity_release: "released", settled_at: settledAt, released_holds: holds });
}
export function decodeSettlement(error: string | null): AttemptSettlement | undefined {
	if (!error?.startsWith(SETTLEMENT_PREFIX)) return undefined;
	try {
		const value = JSON.parse(error.slice(SETTLEMENT_PREFIX.length)) as Partial<AttemptSettlement> | null;
		const intents = ["none", "requested", "unknown"], closures = ["closed", "unknown"];
		if (!value || typeof value !== "object"
			|| !intents.includes(value.cancellation?.intent as string)
			|| !closures.includes(value.resource_closure?.state as string)
			|| value.execution_settlement?.state !== "settled" || typeof value.execution_settlement.reason !== "string"
			|| value.capacity_release !== "released" || typeof value.settled_at !== "string"
			|| typeof value.outcome !== "string" || !Array.isArray(value.attention)) return undefined;
		return value as AttemptSettlement;
	} catch { return undefined; }
}

function validObservations(value: unknown): value is SettlementObservations {
	const obs = value as Partial<SettlementObservations> | null;
	return Boolean(obs && typeof obs === "object"
		&& ["none", "requested", "unknown"].includes(obs.cancellation?.intent as string)
		&& ["closed", "unknown"].includes(obs.resource_closure?.state as string)
		&& ["settled", "unsettled", "unknown"].includes(obs.execution_settlement?.state as string) && typeof obs.execution_settlement?.reason === "string"
		&& typeof obs.outcome === "string" && Array.isArray(obs.resume_risk) && Array.isArray(obs.attention));
}

const CLEARANCE_PREFIX = "clearance:";
export function encodeClearance(record: ClearanceRecord): string { return CLEARANCE_PREFIX + JSON.stringify(record); }
export function decodeClearance(error: string | null): ClearanceRecord | undefined {
	if (!error?.startsWith(CLEARANCE_PREFIX)) return undefined;
	try {
		const value = JSON.parse(error.slice(CLEARANCE_PREFIX.length)) as Partial<ClearanceRecord> | null;
		if (!value || typeof value !== "object"
			|| typeof value.cleared_at !== "string" || typeof value.reason !== "string" || !value.reason
			|| typeof value.evidence !== "string" || !value.evidence || value.acknowledged_unknown_effects !== true
			|| typeof value.prior_input_disposition !== "string" || !Array.isArray(value.missing_or_contradictory)
			|| !validObservations(value.observations) || !value.source_records?.input || typeof value.source_records.input !== "object" || !value.source_records.factory_hold || !value.source_records.checkout_hold || !("managed_run" in value.source_records)
			|| !value.released_holds
			|| typeof value.released_holds.factory_held_at !== "string" || typeof value.released_holds.checkout_held_at !== "string") return undefined;
		return value as ClearanceRecord;
	} catch { return undefined; }
}

export interface InputReceipt {
	factory_id: string;
	input_id: string;
	reference: string;
	bound_version: string;
	current_version?: string;
	disposition: InputDisposition;
	queue_position: number;
	brief: string;
	brief_bytes: number;
	accepted_at: string;
	deleted?: boolean;
	deletion?: FactoryDeletionInfo;
	attempt?: AttemptSummary;
}

export interface CapacityView {
	queue_used: number;
	queue_limit: number;
	factory_slot: "free" | "held" | "uncertain";
	checkout_slot: "free" | "held" | "uncertain";
	canonical_checkout: string;
	blocking_hold?: {
		scope: "factory" | "checkout" | "both";
		factory_id: string;
		factory_name?: string;
		input_id: string;
		attempt_id: string;
		request_id?: string;
		task_id: string;
		state: string;
		release_authorized?: boolean;
		held_at: string;
		reason?: string;
	};
}

export interface HeadStatus {
	eligible: boolean;
	input_id?: string;
	reference?: string;
	bound_version?: string;
	current_version?: string;
	blocking_kind?: "empty" | "unmanaged" | "stopped" | "factory_held" | "checkout_held" | "preflight" | "compatibility" | "ceiling" | "uncertain";
	reason?: string;
	/** Eligibility and any other blocker, independent of the control fence. */
	without_control_fence?: HeadStatus;
}

export interface RuntimeAssumptions {
	not_frozen: readonly string[];
	note: string;
}

export type Inspection = {
	factory: Factory;
	inspected_version: string;
	/** Absent when the inspected version's own record is damaged (see `inspected_error`); never another version's definition. */
	definition?: Definition;
	/** Set when the current version's definition (the pointer itself is intact) is missing or damaged. */
	current_error?: string;
	inspected_error?: string;
	/** Set when the head's own definition was unavailable: the retained version whose checkout path the capacity/hold evidence was computed against. */
	checkout_evidence_stand_in?: string;
	versions: FactoryVersionSummary[];
	node_policies?: Record<string, FactoryNodePolicySummary>;
	/** Policies of each retained version the queue or attempts are bound to (keyed by version), separate from the inspected version's `node_policies`. */
	bound_policies?: Record<string, Record<string, FactoryNodePolicySummary>>;
	runtime_assumptions: RuntimeAssumptions;
	/** Outstanding items that stay listed until resolved, so a missed notification never hides them: failed or unresolved runs and uncertain evidence. */
	attention: AttentionItem[];
	/** Steering-note projection grouped by released run; unavailable history is explicit after session-file deletion. */
	steering_runs?: Array<{ task_id: string; attempt_id: string; run_status: string; steering: SteeringProjection }>;
	/** Human-direction requests (pending, resolved, cancelled or failed) with response and consumption as separate observations. Absent while unmanaged. */
	requests?: DirectionRequestView[];
	/** Request evidence is independent of authority to stop execution or release a proven-safe hold. */
	request_evidence_error?: string;
	/** Learned-constraint proposals (pending, confirmed, rejected, dropped_duplicate). Absent while unmanaged unless damaged/historical. */
	proposals?: ConstraintProposalView[];
	proposal_evidence_error?: string;
	queue: InputReceipt[];
	/** Durable stop fence; absent when unmanaged or the control evidence is unreadable. */
	stopped?: boolean;
	control_error?: string;
	deleted?: boolean;
	deletion?: FactoryDeletionInfo;
	capacity: CapacityView;
	attempts: AttemptSummary[];
	head_status: HeadStatus;
	uncertainty: string[];
};
export type UpdateResult = {
	factory: Factory;
	version: string;
	digest: string;
	created_at: string;
	restored_from_version?: string;
};
/** Read-only account of the version a run or input is bound to, kept separate from whatever is current. */
export interface BindingView {
	factory_id: string;
	factory_name: string;
	bound_version: string;
	/** Absent when the factory's current pointer evidence is missing or damaged; never inferred from the bound version. */
	current_version?: string;
	bound_matches_current?: boolean;
	/** Set when the current pointer, or the current version's definition, cannot be verified. */
	current_error?: string;
	/** False when the retained bound version is missing, damaged or unreadable. */
	bound_retained: boolean;
	error?: string;
	node_policies?: Record<string, FactoryNodePolicySummary>;
	runtime_assumptions: RuntimeAssumptions;
}
export type LaunchResult = {
	factory_id: string;
	input_id: string;
	reference: string;
	bound_version: string;
	attempt_id: string;
	request_id: string;
	task_id: string;
	release_authorized: boolean;
	manifest: BootstrapManifest;
};
export type ResumeResult = { factory: Factory; resumed: true; already_managed: boolean };
export type CommitBoundary = (phase: "before_commit" | "after_commit" | "constraints_after_file_write") => void;
export type LaunchCommitBoundary = (phase: "reserve_before_commit" | "reserve_after_commit" | "release_before_commit" | "release_after_commit" | "settle_before_commit" | "settle_after_commit" | "pre_release_settle_before_tx" | "clear_before_commit" | "clear_after_commit") => void;
export interface FactoryOperationsOptions {
	atCommit?: CommitBoundary;
	atLaunchCommit?: LaunchCommitBoundary;
	coordinationPath?: string;
	/** Passive observer called only for the selected inspection's independently verified release. */
	observeReleased?: (evidence: ReleasedFactoryRun) => void;
}

export type ReleasedFactoryRun = { manifest: BootstrapManifest; definition: Definition; attempt_id: string; bound_version: string };
export type NonReleaseEvidenceReader = Partial<Pick<BootstrapService, "validateFactoryNonReleaseEvidence" | "validateFactoryPreReleaseAbortAndExit">>;
export type FactoryBootstrapService = NonReleaseEvidenceReader & Pick<BootstrapService, "prepareDefinition"> & Partial<Pick<BootstrapService, "prepareFromDefinition" | "launchFromDefinition" | "status" | "defaultCoordinationPath" | "store" | "cancelFactoryRun" | "settlementObservations" | "retryFactoryDelivery" | "directionObservation" | "directionRouting" | "directionExhaustions">>;

export const MANAGER_TABLE_SQL = `
	CREATE TABLE factory_managers (
		factory_id TEXT PRIMARY KEY NOT NULL REFERENCES factories(factory_id),
		incarnation_id TEXT NOT NULL,
		authority_digest TEXT NOT NULL,
		pi_session_id TEXT,
		pi_session_file TEXT,
		pid INTEGER NOT NULL,
		resumed_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const INPUT_TABLE_SQL = `
	CREATE TABLE factory_inputs (
		input_id TEXT PRIMARY KEY NOT NULL,
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		reference TEXT NOT NULL,
		queue_position INTEGER NOT NULL,
		bound_version TEXT NOT NULL,
		disposition TEXT NOT NULL,
		brief TEXT NOT NULL,
		brief_bytes INTEGER NOT NULL,
		brief_digest TEXT NOT NULL,
		accepted_at TEXT NOT NULL,
		record_digest TEXT NOT NULL,
		UNIQUE(factory_id, reference),
		UNIQUE(factory_id, queue_position)
	) STRICT;
`;

export const STATE_TABLE_SQL = `
	CREATE TABLE factory_state (
		factory_id TEXT PRIMARY KEY NOT NULL REFERENCES factories(factory_id),
		established INTEGER NOT NULL CHECK (established IN (0, 1)),
		last_input_position INTEGER NOT NULL CHECK (last_input_position >= 0),
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const ATTEMPT_TABLE_SQL = `
	CREATE TABLE factory_attempts (
		attempt_id TEXT PRIMARY KEY NOT NULL,
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		input_id TEXT NOT NULL REFERENCES factory_inputs(input_id),
		bound_version TEXT NOT NULL,
		request_id TEXT NOT NULL UNIQUE,
		task_id TEXT NOT NULL UNIQUE,
		canonical_checkout TEXT NOT NULL,
		checkout_key TEXT NOT NULL,
		state TEXT NOT NULL,
		release_authorized INTEGER NOT NULL CHECK (release_authorized IN (0, 1)),
		release_authorized_at TEXT,
		release_token_digest TEXT,
		release_nonce_digest TEXT,
		error TEXT,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const FACTORY_VERSION_TABLE_SQL = `
	CREATE TABLE factory_versions (
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		version TEXT NOT NULL,
		version_num INTEGER NOT NULL CHECK (version_num >= 1),
		definition TEXT NOT NULL,
		digest TEXT NOT NULL,
		restored_from_version TEXT,
		created_at TEXT NOT NULL,
		record_digest TEXT NOT NULL,
		PRIMARY KEY (factory_id, version),
		UNIQUE (factory_id, version_num)
	) STRICT;
`;

export const FACTORY_POINTER_TABLE_SQL = `
	CREATE TABLE factory_pointers (
		factory_id TEXT PRIMARY KEY NOT NULL REFERENCES factories(factory_id),
		current_version TEXT NOT NULL,
		current_version_num INTEGER NOT NULL CHECK (current_version_num >= 1),
		definition_digest TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const FACTORY_HOLD_TABLE_SQL = `
	CREATE TABLE factory_holds (
		factory_id TEXT PRIMARY KEY NOT NULL REFERENCES factories(factory_id),
		attempt_id TEXT NOT NULL UNIQUE REFERENCES factory_attempts(attempt_id),
		input_id TEXT NOT NULL REFERENCES factory_inputs(input_id),
		request_id TEXT NOT NULL,
		task_id TEXT NOT NULL,
		state TEXT NOT NULL,
		held_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const FACTORY_DELETION_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_deletions (
		factory_id TEXT PRIMARY KEY NOT NULL REFERENCES factories(factory_id),
		deleted_at TEXT NOT NULL,
		incarnation_id TEXT NOT NULL,
		pi_session_id TEXT,
		pi_session_file TEXT,
		pid INTEGER NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const COORD_META_TABLE_SQL = `
	CREATE TABLE coord.coord_meta (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		anchor_id TEXT NOT NULL,
		created_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const CHECKOUT_HOLD_TABLE_SQL = `
	CREATE TABLE coord.checkout_holds (
		canonical_checkout TEXT PRIMARY KEY NOT NULL,
		checkout_key TEXT NOT NULL UNIQUE,
		factory_id TEXT NOT NULL,
		factory_name TEXT NOT NULL,
		factory_db_path TEXT NOT NULL,
		attempt_id TEXT NOT NULL UNIQUE,
		input_id TEXT NOT NULL,
		request_id TEXT NOT NULL,
		task_id TEXT NOT NULL,
		state TEXT NOT NULL,
		held_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const MANAGED_RUN_TABLE_SQL = `
	CREATE TABLE coord.managed_runs (
		task_id TEXT PRIMARY KEY NOT NULL,
		request_id_digest TEXT NOT NULL UNIQUE,
		factory_id TEXT NOT NULL,
		factory_name TEXT NOT NULL,
		factory_db_path TEXT NOT NULL,
		input_id TEXT NOT NULL,
		attempt_id TEXT NOT NULL UNIQUE,
		canonical_checkout TEXT NOT NULL,
		checkout_key TEXT NOT NULL,
		created_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
	CREATE INDEX coord.managed_runs_checkout_idx ON managed_runs(canonical_checkout);
	CREATE INDEX coord.managed_runs_checkout_key_idx ON managed_runs(checkout_key);
`;

export function validateToken(value: unknown, label: string, maxBytes = MAX_REFERENCE_BYTES): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${label} must be a non-empty literal token`);
	}
	if (!value.isWellFormed()) {
		throw new Error(`${label} must be well-formed UTF-8 text`);
	}
	if (/[\s\x00-\x1f\x7f]/.test(value)) {
		throw new Error(`${label} cannot contain whitespace or control characters`);
	}
	if (Buffer.byteLength(value, "utf8") > maxBytes) {
		throw new Error(`${label} exceeds ${maxBytes} UTF-8 bytes`);
	}
	return value;
}

export function validateSubmissionReference(value: unknown): string {
	return validateToken(value, "reference");
}

export function validateBrief(value: unknown): { brief: string; brief_bytes: number; brief_digest: string } {
	if (typeof value !== "string") {
		throw new Error("Brief must be plain UTF-8 text");
	}
	if (!value.isWellFormed()) {
		throw new Error("Brief must be well-formed UTF-8 text");
	}
	if (value.trim().length === 0) {
		throw new Error("Brief must be nonblank plain text");
	}
	const brief_bytes = Buffer.byteLength(value, "utf8");
	if (brief_bytes > MAX_BRIEF_BYTES) {
		throw new Error(`Brief exceeds the 16 KiB (${MAX_BRIEF_BYTES} UTF-8 bytes) limit (got ${brief_bytes} bytes)`);
	}
	return { brief: value, brief_bytes, brief_digest: digest(value) };
}

export function syncDirectory(path: string): void {
	const fd = openSync(path, "r");
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Persist every newly-created directory entry, not only the leaf database parent. */
export function assertNoSymlinkComponents(path: string): void {
	const absolute = resolve(path);
	const components: string[] = [];
	for (let current = absolute; ; current = dirname(current)) {
		components.push(current);
		if (dirname(current) === current) break;
	}
	for (const component of components.reverse()) {
		try {
			if (lstatSync(component).isSymbolicLink()) throw new Error(`Factory storage path contains a symlink: ${component}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

export function createDurableDirectory(path: string): void {
	assertNoSymlinkComponents(path);
	let current = path;
	while (!existsSync(current)) {
		const parent = dirname(current);
		if (parent === current) throw new Error(`Cannot find an existing parent for factory state directory ${path}`);
		current = parent;
	}
	mkdirSync(path, { recursive: true, mode: 0o700 });
	// Sync the entire extant ancestry, not only directories this process created: a concurrent
	// creator may have made an entry but not yet persisted its parent before this publisher arrives.
	for (current = path; ; current = dirname(current)) {
		syncDirectory(current);
		if (dirname(current) === current) break;
		syncDirectory(dirname(current));
	}
}

export const FACTORY_RUNTIME_ASSUMPTIONS: RuntimeAssumptions = Object.freeze({
	not_frozen: Object.freeze([
		"pi_runtime",
		"live_tool_availability",
		"live_skill_availability",
		"extension_and_skill_contents",
		"provider_catalog_and_credentials",
		"checkout_contents",
	]),
	note: "Retained versions preserve graph, checkout, instructions, contracts, resolved persona/model/thinking, limits, and declared policies; inherited tools/skills/extensions, runtime prerequisites, extension/skill contents, provider catalog/credentials, and checkout contents remain live runtime inputs.",
});

export function summarizeNodePolicies(definition: Definition): Record<string, FactoryNodePolicySummary> {
	const out: Record<string, FactoryNodePolicySummary> = {};
	for (const agent of definition.agents) {
		if (agent.node.kind === "command" || ("kind" in agent && agent.kind === "command")) {
			out[agent.node.node_id] = {
				kind: "command",
				node_id: agent.node.node_id,
				command: agent.node.command!,
				args: [...(agent.node.args ?? [])],
				working_directory: agent.node.working_directory ?? definition.project_cwd,
			};
			continue;
		}
		const agentEntry = agent as Exclude<(typeof definition.agents)[number], { kind: "command" }>;
		const extMode = agentEntry.extensions?.mode ?? "inherit_with_additions";
		const extNote = extMode === "isolated"
			? "Isolated (--no-extensions); loads only Coms, worker, and declared additions; extension contents are not snapshotted"
			: "Inherits live Pi extensions plus declared additions; extension contents are not snapshotted";
		const mcpPolicy = (agentEntry as { mcp?: { mode: "disabled" | "inherit" } }).mcp;
		const contextFilesMode = agentEntry.context_files?.mode;
		out[agentEntry.node.node_id] = {
			node_id: agentEntry.node.node_id,
			persona_name: agentEntry.persona_name,
			model: agentEntry.model,
			thinking: agentEntry.thinking,
			tools: agentEntry.tools.mode === "declared"
				? { mode: "declared", names: [...agentEntry.tools.names] }
				: { mode: "inherit", note: "Inherits live Pi runtime tool availability at launch" },
			skills: agentEntry.skills.mode === "declared"
				? { mode: "declared", names: [...agentEntry.skills.names] }
				: { mode: "inherit", note: "Inherits live Pi runtime skill availability at launch" },
			extensions: {
				mode: extMode,
				declared: [...(agentEntry.extensions?.declared ?? [])],
				paths: [...(agentEntry.extensions?.paths ?? [])],
				note: extNote,
			},
			...(mcpPolicy ? {
				mcp: mcpPolicy.mode === "disabled"
					? { mode: "disabled" as const, note: "MCP disabled (--no-mcp)" }
					: { mode: "inherit" as const, note: "Inherits live Pi MCP servers at launch" },
			} : {}),
			context_files: contextFilesMode === "disabled"
				? { mode: "disabled", note: "Project context files disabled (--no-context-files)" }
				: {
					mode: "inherit",
					note: contextFilesMode === "inherit"
						? "Loads repository context files at launch"
						: "No context-file policy recorded; loads repository context files at launch.",
				},
			...(agentEntry.node.intervention ? { intervention: agentEntry.node.intervention } : {}),
		};
	}
	return out;
}

export function summary(identity: Identity, management: ManagementState = "unmanaged", current_version = "v1"): Factory {
	return { factory_id: identity.factory_id, name: identity.name, current_version, management };
}

export function hasTable(db: DatabaseSync, name: string): boolean {
	return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

export type SchemaVer = 0 | 1 | 2 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13;
export function schemaVersion(db: DatabaseSync): SchemaVer {
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (version === 3) {
		throw new Error("Unsupported path-only factory launch schema version 3 without physical checkout identity; refusing unsafe rekeying or clearance");
	}
	if (version !== 0 && version !== 1 && version !== 2 && version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13) throw new Error(`Unsupported factory storage version ${version}`);
	if (version === 0 && db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
		throw new Error("Factory storage corruption detected: version-zero database has a nonempty schema");
	}
	if (version >= 1 && !hasTable(db, "factories")) {
		throw new Error(`Factory storage corruption detected: version-${version} database is missing factories table`);
	}
	if (version >= 2 && (!hasTable(db, "factory_managers") || !hasTable(db, "factory_inputs") || !hasTable(db, "factory_state"))) {
		throw new Error(`Factory storage corruption detected: version-${version} database is missing required tables`);
	}
	if (version >= 4 && (!hasTable(db, "factory_attempts") || !hasTable(db, "factory_holds"))) {
		throw new Error(`Factory storage corruption detected: version-${version} database is missing required tables`);
	}
	if (version >= 5 && (!hasTable(db, "factory_versions") || !hasTable(db, "factory_pointers"))) {
		throw new Error("Factory storage corruption detected: version-five database is missing required tables");
	}
	if (version >= 6) requestVersion(db);
	if (version >= 12 && !hasProposalTable(db)) {
		throw new Error("Factory constraint proposal table is missing; restore the original evidence");
	}
	if (version >= 13 && !hasTable(db, "factory_deletions")) {
		throw new Error(MISSING_DELETION_TABLE_ERROR);
	}
	return version;
}

export function hasCoordTable(db: DatabaseSync, name: string): boolean {
	return Boolean(db.prepare("SELECT 1 FROM coord.sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

export function readAnchorFile(coordPath: string): ReturnType<typeof parseCoordAnchor> | undefined {
	const anchorPath = coordAnchorPath(coordPath);
	assertNoSymlinkComponents(anchorPath);
	if (!existsSync(anchorPath)) return undefined;
	return parseCoordAnchor(readJson<unknown>(anchorPath));
}

export function writeAnchorFile(coordPath: string, anchor: ReturnType<typeof parseCoordAnchor>): void {
	const anchorPath = coordAnchorPath(coordPath);
	assertNoSymlinkComponents(anchorPath);
	atomicJson(anchorPath, anchor, true);
}

export function inspectCoordContinuityReadOnly(
	coordPath: string,
	db: DatabaseSync | undefined,
): { coordVersion: 0 | 2; error?: string } {
	let anchor: ReturnType<typeof parseCoordAnchor> | undefined;
	try {
		anchor = readAnchorFile(coordPath);
	} catch (error) {
		return { coordVersion: 0, error: `Invalid factory coordination continuity anchor: ${errorMessage(error)}` };
	}
	if (!db) {
		if (anchor?.state === "committed") {
			return { coordVersion: 0, error: "Factory coordination database is missing despite prior initialization continuity anchor" };
		}
		return { coordVersion: 0 };
	}
	const version = db.prepare("PRAGMA coord.user_version").get()?.user_version;
	if (version === 1) {
		return { coordVersion: 0, error: "Unsupported path-only factory coordination storage version 1 without physical checkout identity; refusing unsafe rekeying or clearance" };
	}
	if (version !== 0 && version !== 2) {
		return { coordVersion: 0, error: `Unsupported factory coordination storage version ${version}` };
	}
	if (version === 0) {
		if (db.prepare("SELECT 1 FROM coord.sqlite_schema LIMIT 1").get()) {
			return { coordVersion: 0, error: "Factory coordination storage corruption detected: version-zero database has a nonempty schema" };
		}
		if (anchor?.state === "committed") {
			return { coordVersion: 0, error: "Factory coordination database is uninitialized despite prior initialization continuity anchor" };
		}
		return { coordVersion: 0 };
	}
	if (!hasCoordTable(db, "coord_meta") || !hasCoordTable(db, "checkout_holds") || !hasCoordTable(db, "managed_runs")) {
		return { coordVersion: 2, error: "Factory coordination storage corruption detected: version-two database is missing required tables" };
	}
	if (!anchor) {
		return { coordVersion: 2, error: "Factory coordination continuity anchor is missing for initialized coordination database" };
	}
	const meta = db.prepare("SELECT id, anchor_id, created_at, record_digest FROM coord.coord_meta WHERE id = 1").get() as
		| { id: number; anchor_id: string; created_at: string; record_digest: string }
		| undefined;
	if (!meta || coordMetaRecordDigest(meta.id, meta.anchor_id, meta.created_at) !== meta.record_digest) {
		return { coordVersion: 2, error: "Factory coordination metadata corruption detected: continuity record digest mismatch" };
	}
	if (meta.anchor_id !== anchor.anchor_id) {
		return { coordVersion: 2, error: "Factory coordination continuity mismatch: database identity does not match continuity anchor" };
	}
	return { coordVersion: 2 };
}

export function ensureCoordSchema(db: DatabaseSync, coordPath: string): { newlyInitialized: boolean; anchor: ReturnType<typeof parseCoordAnchor> } {
	const version = db.prepare("PRAGMA coord.user_version").get()?.user_version;
	if (version === 1) {
		throw new Error("Unsupported path-only factory coordination storage version 1 without physical checkout identity; refusing unsafe rekeying or clearance");
	}
	if (version !== 0 && version !== 2) throw new Error(`Unsupported factory coordination storage version ${version}`);
	const existingAnchor = readAnchorFile(coordPath);
	if (version === 0) {
		if (db.prepare("SELECT 1 FROM coord.sqlite_schema LIMIT 1").get()) {
			throw new Error("Factory coordination storage corruption detected: version-zero database has a nonempty schema");
		}
		if (existingAnchor && existingAnchor.state !== "pending") {
			throw new Error("Factory coordination database is uninitialized despite prior initialization continuity anchor");
		}
		const anchor: ReturnType<typeof parseCoordAnchor> = {
			version: 1,
			anchor_id: randomUUID(),
			state: "pending",
			created_at: new Date().toISOString(),
		};
		db.exec(`
			${COORD_META_TABLE_SQL}
			${CHECKOUT_HOLD_TABLE_SQL}
			${MANAGED_RUN_TABLE_SQL}
			PRAGMA coord.user_version = 2;
		`);
		db.prepare("INSERT INTO coord.coord_meta (id, anchor_id, created_at, record_digest) VALUES (?, ?, ?, ?)").run(
			1,
			anchor.anchor_id,
			anchor.created_at,
			coordMetaRecordDigest(1, anchor.anchor_id, anchor.created_at),
		);
		writeAnchorFile(coordPath, anchor);
		return { newlyInitialized: true, anchor };
	}
	if (!hasCoordTable(db, "coord_meta") || !hasCoordTable(db, "checkout_holds") || !hasCoordTable(db, "managed_runs")) {
		throw new Error("Factory coordination storage corruption detected: version-two database is missing required tables");
	}
	if (!existingAnchor) {
		throw new Error("Factory coordination continuity anchor is missing for initialized coordination database");
	}
	const meta = db.prepare("SELECT id, anchor_id, created_at, record_digest FROM coord.coord_meta WHERE id = 1").get() as
		| { id: number; anchor_id: string; created_at: string; record_digest: string }
		| undefined;
	if (!meta || coordMetaRecordDigest(meta.id, meta.anchor_id, meta.created_at) !== meta.record_digest) {
		throw new Error("Factory coordination metadata corruption detected: continuity record digest mismatch");
	}
	if (meta.anchor_id !== existingAnchor.anchor_id) {
		throw new Error("Factory coordination continuity mismatch: database identity does not match continuity anchor");
	}
	return { newlyInitialized: existingAnchor.state === "pending", anchor: existingAnchor };
}

export function verifyCoordSchemaForRelease(db: DatabaseSync, coordPath: string): void {
	const check = inspectCoordContinuityReadOnly(coordPath, db);
	if (check.error) throw new Error(check.error);
	if (check.coordVersion !== 2) throw new Error("Factory coordination storage is not initialized at release gate");
}

export function ensureV2Schema(db: DatabaseSync): SchemaVer {
	const version = schemaVersion(db);
	if (version === 0) {
		db.exec(`
			CREATE TABLE factories (factory_id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE COLLATE NOCASE, definition TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
			${MANAGER_TABLE_SQL}
			${INPUT_TABLE_SQL}
			${STATE_TABLE_SQL}
			PRAGMA user_version = 2;
		`);
	} else if (version === 1) {
		const existingFactories = db.prepare("SELECT factory_id, name, definition, digest FROM factories").all() as StoredFactory[];
		for (const row of existingFactories) verifyStoredFactory(row);
		db.exec(`
			${MANAGER_TABLE_SQL}
			${INPUT_TABLE_SQL}
			${STATE_TABLE_SQL}
			PRAGMA user_version = 2;
		`);
		const insertState = db.prepare(
			"INSERT INTO factory_state (factory_id, established, last_input_position, record_digest) VALUES (?, ?, ?, ?)",
		);
		for (const row of existingFactories) {
			const state = buildStateRow(row.factory_id, 0, 0);
			insertState.run(state.factory_id, state.established, state.last_input_position, state.record_digest);
		}
	}
	return version;
}

/** Migrate within the caller's write transaction; never reconstruct a v7 stop fence. */
export function ensureV7Schema(db: DatabaseSync): void {
	if (schemaVersion(db) >= 7) {
		if (!hasTable(db, "factory_controls")) throw new Error("Factory control table is missing in storage version 7 or newer; restore control evidence before proceeding");
		return;
	}
	ensureV6Schema(db);
	// Preserve any control records written before the schema version was bumped, including stops.
	if (!hasTable(db, "factory_controls")) {
		db.exec("CREATE TABLE factory_controls (factory_id TEXT PRIMARY KEY NOT NULL, stopped INTEGER NOT NULL CHECK (stopped IN (0, 1)), updated_at TEXT NOT NULL, record_digest TEXT NOT NULL) STRICT;");
		const initialAt = new Date().toISOString();
		for (const { factory_id } of db.prepare("SELECT factory_id FROM factories").all() as { factory_id: string }[]) {
			insertInitialControl(db, factory_id, initialAt);
		}
	}
	db.exec("PRAGMA user_version = 7");
}

export function readFailure(error: unknown): unknown {
	// SQLITE_READONLY_ROLLBACK: report uncertainty instead of recovering on an inspection path.
	return (error as { errcode?: number })?.errcode === 776
		? new Error("Factory evidence is unreadable without recovering a hot SQLite journal; read-only inspection left it intact", { cause: error })
		: error;
}

export function ensureCurrentSchema(db: DatabaseSync): void {
	ensureV7Schema(db);
	if (schemaVersion(db) === 7) {
		migrateRequestMailboxes(db);
		db.exec("PRAGMA user_version = 8");
	}
	if (schemaVersion(db) === 8) db.exec(`${DIRECTION_DELIVERY_TABLE_SQL}\nPRAGMA user_version = 9;`);
	if (schemaVersion(db) === 9) {
		// No v9 definition could offer a route. Do not synthesize authority from old answers.
		db.exec(`${DIRECTION_APPROVAL_TABLE_SQL}\nPRAGMA user_version = 10;`);
	}
	// schemaVersion checks all required v10 request tables before allowing this upgrade.
	if (schemaVersion(db) === 10) db.exec(`${REVISION_ESCALATION_TABLE_SQL}\nPRAGMA user_version = 11;`);
	if (schemaVersion(db) === 11) db.exec(`${CONSTRAINT_PROPOSALS_TABLE_SQL}\nPRAGMA user_version = 12;`);
	if (schemaVersion(db) === 12) db.exec(`${FACTORY_DELETION_TABLE_SQL}\nPRAGMA user_version = 13;`);
}

export function ensureV4Schema(db: DatabaseSync): SchemaVer {
	const prior = ensureV2Schema(db);
	const current = schemaVersion(db);
	if (current === 2) {
		db.exec(`
			${ATTEMPT_TABLE_SQL}
			${FACTORY_HOLD_TABLE_SQL}
			PRAGMA user_version = 4;
		`);
	}
	return prior;
}

/** Version 6 adds the human-direction request and fence tables; workers never create them. */
export function ensureV6Schema(db: DatabaseSync): SchemaVer {
	const prior = ensureV5Schema(db);
	if (schemaVersion(db) === 5) db.exec(`${REQUEST_TABLE_SQL}\nPRAGMA user_version = 6;`);
	return prior;
}

export function ensureV5Schema(db: DatabaseSync): SchemaVer {
	const prior = ensureV4Schema(db);
	const current = schemaVersion(db);
	if (current === 4) {
		const existingFactories = db.prepare("SELECT factory_id, name, definition, digest FROM factories").all() as StoredFactory[];
		for (const row of existingFactories) verifyStoredFactory(row);
		db.exec(`
			${FACTORY_VERSION_TABLE_SQL}
			${FACTORY_POINTER_TABLE_SQL}
			PRAGMA user_version = 5;
		`);
		const nowIso = new Date().toISOString();
		const insertVersion = db.prepare(
			"INSERT INTO factory_versions (factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		const insertPointer = db.prepare(
			"INSERT INTO factory_pointers (factory_id, current_version, current_version_num, definition_digest, updated_at, record_digest) VALUES (?, ?, ?, ?, ?, ?)",
		);
		for (const row of existingFactories) {
			const v1 = buildFactoryVersionRow({
				factory_id: row.factory_id,
				version: "v1",
				version_num: 1,
				definition: row.definition,
				digest: row.digest,
				restored_from_version: null,
				created_at: nowIso,
			});
			insertVersion.run(v1.factory_id, v1.version, v1.version_num, v1.definition, v1.digest, v1.restored_from_version, v1.created_at, v1.record_digest);
			const ptr = buildFactoryPointerRow({
				factory_id: row.factory_id,
				current_version: "v1",
				current_version_num: 1,
				definition_digest: row.digest,
				updated_at: nowIso,
			});
			insertPointer.run(ptr.factory_id, ptr.current_version, ptr.current_version_num, ptr.definition_digest, ptr.updated_at, ptr.record_digest);
		}
	}
	return prior;
}

export function verifyDefinitionJson(factoryId: string, definitionJson: string, expectedDigest: string, versionLabel = "v1"): Definition {
	if (!/^[a-f0-9]{64}$/.test(expectedDigest) || digest(definitionJson) !== expectedDigest) {
		throw new Error(`Factory storage corruption detected for ${factoryId} (${versionLabel}): definition digest mismatch`);
	}
	let definition: unknown;
	try { definition = JSON.parse(definitionJson); }
	catch { throw new Error(`Factory storage corruption detected for ${factoryId} (${versionLabel}): invalid definition JSON`); }
	if (!definition || typeof definition !== "object" || Array.isArray(definition) || (definition as Record<string, unknown>).topology === undefined || !Array.isArray((definition as Record<string, unknown>).agents)) {
		throw new Error(`Factory storage corruption detected for ${factoryId} (${versionLabel}): invalid ${versionLabel} definition envelope`);
	}
	return definition as Definition;
}

export function verifyStoredFactory(row: StoredFactory): Definition {
	return verifyDefinitionJson(row.factory_id, row.definition, row.digest, "v1");
}

export function selectPointer(db: DatabaseSync, factoryId: string): StoredFactoryPointer | undefined {
	return db.prepare(
		"SELECT factory_id, current_version, current_version_num, definition_digest, updated_at, record_digest FROM factory_pointers WHERE factory_id = ?",
	).get(factoryId) as StoredFactoryPointer | undefined;
}

export function verifyPointerRow(row: StoredFactoryPointer | undefined, identity: Identity): StoredFactoryPointer {
	if (!row) {
		throw new Error(`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): missing current version pointer evidence`);
	}
	return validateFactoryPointerRow(row);
}

export interface VerifiedVersionCatalog {
	currentVersion: string;
	currentNum: number;
	currentDefinition: Definition;
	versions: FactoryVersionSummary[];
	definitionsByVersion: Map<string, Definition>;
	rawByVersion: Map<string, { definition: string; digest: string }>;
	versionErrors: Map<string, string>;
}

export function loadFactoryVersionCatalog(
	db: DatabaseSync,
	schemaVer: SchemaVer,
	factoryRow: StoredFactory,
	options: { strictHistory?: boolean; currentVersion?: string } = {},
): VerifiedVersionCatalog {
	const v1Def = verifyStoredFactory(factoryRow);
	if (schemaVer < 5) {
		return {
			currentVersion: "v1",
			currentNum: 1,
			currentDefinition: v1Def,
			versions: [{ version: "v1", digest: factoryRow.digest, created_at: null, restored_from_version: null }],
			definitionsByVersion: new Map([["v1", v1Def]]),
			rawByVersion: new Map([["v1", { definition: factoryRow.definition, digest: factoryRow.digest }]]),
			versionErrors: new Map(),
		};
	}

	const pointer = verifyPointerRow(selectPointer(db, factoryRow.factory_id), factoryRow);
	const rows = db.prepare(
		"SELECT factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest FROM factory_versions WHERE factory_id = ? ORDER BY version_num ASC",
	).all(factoryRow.factory_id) as StoredFactoryVersion[];

	const definitionsByVersion = new Map<string, Definition>();
	const rawByVersion = new Map<string, { definition: string; digest: string }>();
	const versionErrors = new Map<string, string>();
	const rowByNum = new Map<number, StoredFactoryVersion>();

	for (const row of rows) {
		if (rowByNum.has(row.version_num)) {
			throw new Error(`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): duplicate version number ${row.version_num}`);
		}
		rowByNum.set(row.version_num, row);
	}

	if (rows.some(row => row.version_num > pointer.current_version_num)) {
		throw new Error(
			`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): version history exceeds current pointer ${pointer.current_version}`,
		);
	}

	const versions: FactoryVersionSummary[] = [];
	for (let num = 1; num <= pointer.current_version_num; num++) {
		const ver = `v${num}`;
		const row = rowByNum.get(num);
		if (!row) {
			const msg = `Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): missing retained version ${ver}`;
			if (options.strictHistory !== false || num === pointer.current_version_num) {
				throw new Error(msg);
			}
			versionErrors.set(ver, msg);
			versions.push({ version: ver, digest: "", created_at: null, restored_from_version: null, corrupt_reason: msg });
			continue;
		}
		try {
			validateFactoryVersionRow(row);
			if (num === 1 && (row.definition !== factoryRow.definition || row.digest !== factoryRow.digest)) {
				throw new Error(`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): v1 payload contradicts factories record`);
			}
			const parsed = verifyDefinitionJson(factoryRow.factory_id, row.definition, row.digest, ver);
			if (num === pointer.current_version_num && row.digest !== pointer.definition_digest) {
				throw new Error(`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): current pointer digest mismatch for ${ver}`);
			}
			definitionsByVersion.set(ver, parsed);
			rawByVersion.set(ver, { definition: row.definition, digest: row.digest });
			versions.push({
				version: row.version,
				digest: row.digest,
				created_at: row.created_at,
				restored_from_version: row.restored_from_version,
			});
		} catch (error) {
			const msg = errorMessage(error);
			if (options.strictHistory !== false || num === pointer.current_version_num) {
				throw error;
			}
			versionErrors.set(ver, msg);
			versions.push({
				version: row.version,
				digest: row.digest,
				created_at: row.created_at,
				restored_from_version: row.restored_from_version,
				corrupt_reason: msg,
			});
		}
	}

	const currentDefinition = definitionsByVersion.get(pointer.current_version);
	if (!currentDefinition) {
		throw new Error(`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): missing current version ${pointer.current_version}`);
	}
	return {
		currentVersion: pointer.current_version,
		currentNum: pointer.current_version_num,
		currentDefinition,
		versions,
		definitionsByVersion,
		rawByVersion,
		versionErrors,
	};
}

/**
 * Read-only view of the version history when the current pointer or the current version's row may be damaged.
 * Retained versions are verified independently, so a bound version that is intact stays readable; the current
 * version is reported as unknown (`currentVersion` absent) or unreadable (`currentError`) instead of throwing,
 * and is never inferred from the bound version or any other surviving row.
 */
export type ReadCatalog = Omit<VerifiedVersionCatalog, "currentVersion" | "currentNum" | "currentDefinition"> & {
	currentVersion?: string;
	currentNum?: number;
	currentDefinition?: Definition;
	/** Why the current pointer or the current version's definition cannot be verified. */
	currentError?: string;
};

export function loadReadCatalog(db: DatabaseSync, schemaVer: SchemaVer, factoryRow: StoredFactory): ReadCatalog {
	try {
		return loadFactoryVersionCatalog(db, schemaVer, factoryRow, { strictHistory: false });
	} catch (strictError) {
		// Only schema 5 has a pointer and version rows; a damaged factory record or earlier schema stays an error.
		if (schemaVer < 5) throw strictError;
		verifyStoredFactory(factoryRow);
		let pointer: StoredFactoryPointer | undefined;
		let pointerError: string | undefined;
		try { pointer = verifyPointerRow(selectPointer(db, factoryRow.factory_id), factoryRow); }
		catch (error) { pointerError = errorMessage(error); }
		const rows = db.prepare(
			"SELECT factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest FROM factory_versions WHERE factory_id = ? ORDER BY version_num ASC",
		).all(factoryRow.factory_id) as StoredFactoryVersion[];
		const rowByNum = new Map<number, StoredFactoryVersion>();
		for (const row of rows) {
			if (rowByNum.has(row.version_num)) throw strictError;
			rowByNum.set(row.version_num, row);
		}
		// Structural contradictions (history beyond the pointer) are not something to read around.
		if (pointer && rows.some(row => row.version_num > pointer!.current_version_num)) throw strictError;
		const last = pointer ? pointer.current_version_num : Math.max(0, ...rows.map(row => row.version_num));
		const definitionsByVersion = new Map<string, Definition>();
		const rawByVersion = new Map<string, { definition: string; digest: string }>();
		const versionErrors = new Map<string, string>();
		const versions: FactoryVersionSummary[] = [];
		for (let num = 1; num <= last; num++) {
			const ver = `v${num}`;
			const row = rowByNum.get(num);
			if (!row) {
				const msg = `Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): missing retained version ${ver}`;
				versionErrors.set(ver, msg);
				versions.push({ version: ver, digest: "", created_at: null, restored_from_version: null, corrupt_reason: msg });
				continue;
			}
			try {
				validateFactoryVersionRow(row);
				if (num === 1 && (row.definition !== factoryRow.definition || row.digest !== factoryRow.digest)) {
					throw new Error(`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): v1 payload contradicts factories record`);
				}
				const parsed = verifyDefinitionJson(factoryRow.factory_id, row.definition, row.digest, ver);
				if (pointer && num === pointer.current_version_num && row.digest !== pointer.definition_digest) {
					throw new Error(`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): current pointer digest mismatch for ${ver}`);
				}
				definitionsByVersion.set(ver, parsed);
				rawByVersion.set(ver, { definition: row.definition, digest: row.digest });
				versions.push({ version: row.version, digest: row.digest, created_at: row.created_at, restored_from_version: row.restored_from_version });
			} catch (error) {
				const msg = errorMessage(error);
				versionErrors.set(ver, msg);
				versions.push({ version: row.version, digest: row.digest, created_at: row.created_at, restored_from_version: row.restored_from_version, corrupt_reason: msg });
			}
		}
		const currentDefinition = pointer ? definitionsByVersion.get(pointer.current_version) : undefined;
		const currentError = pointer
			? (currentDefinition ? undefined : versionErrors.get(pointer.current_version))
			: `Current version pointer cannot be verified: ${pointerError}`;
		// Nothing readable explains the strict failure: do not paper over it.
		if (!currentError) throw strictError;
		return {
			...(pointer ? { currentVersion: pointer.current_version, currentNum: pointer.current_version_num } : {}),
			...(currentDefinition ? { currentDefinition } : {}),
			currentError,
			versions,
			definitionsByVersion,
			rawByVersion,
			versionErrors,
		};
	}
}

/** Resolve the exact retained definition an input is bound to. Never substitutes the current or any other version. */
export function resolveBoundVersion(
	catalog: Pick<ReadCatalog, "definitionsByVersion" | "rawByVersion" | "versionErrors">,
	identity: Identity,
	boundVersion: string,
): { definition?: Definition; raw?: { definition: string; digest: string }; error?: string } {
	const definition = catalog.definitionsByVersion.get(boundVersion);
	const raw = catalog.rawByVersion.get(boundVersion);
	if (definition && raw) return { definition, raw };
	return {
		error: catalog.versionErrors.get(boundVersion)
			?? `Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): bound version ${boundVersion} is not retained`,
	};
}

/** Run controls and release gates also accept legacy runs, without migrating their storage. */
export function assertLaunchStorageSchema(db: DatabaseSync, gate: string): 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 {
	const version = schemaVersion(db);
	if (version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13) throw new Error(`Factory storage version mismatch at ${gate}`);
	return version;
}

export function verifyBoundVersionAtGate(
	db: DatabaseSync,
	schemaVer: 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13,
	factoryRow: StoredFactory,
	boundVersion: string,
	checkout: string,
	gate: string,
): void {
	const catalog = loadFactoryVersionCatalog(db, schemaVer, factoryRow, { strictHistory: false });
	const bound = resolveBoundVersion(catalog, factoryRow, boundVersion);
	if (!bound.definition) throw new Error(`${bound.error} (${gate})`);
	if (bound.definition.project_cwd !== checkout) {
		throw new Error(`Bound version ${boundVersion} checkout contradicts the reserved checkout at ${gate}`);
	}
}

export function verifyManagerRow(row: StoredManager): void {
	if (!/^[a-f0-9]{64}$/.test(row.authority_digest) || !/^[a-f0-9]{64}$/.test(row.record_digest) || managerRecordDigest(row) !== row.record_digest) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id}: manager authority evidence mismatch`);
	}
}

export function verifyInputRow(row: StoredInput, currentVersion?: string): InputReceipt {
	const validated = validateInputRow(row);
	return {
		factory_id: validated.factory_id,
		input_id: validated.input_id,
		reference: validated.reference,
		bound_version: validated.bound_version,
		...(currentVersion !== undefined ? { current_version: currentVersion } : {}),
		disposition: validated.disposition as InputDisposition,
		queue_position: validated.queue_position,
		brief: validated.brief,
		brief_bytes: validated.brief_bytes,
		accepted_at: validated.accepted_at,
	};
}

export function verifyAttemptRow(row: StoredAttempt, currentVersion?: string): AttemptSummary {
	const validated = validateAttemptRow(row);
	return {
		attempt_id: validated.attempt_id,
		factory_id: validated.factory_id,
		input_id: validated.input_id,
		bound_version: validated.bound_version,
		...(currentVersion !== undefined ? { current_version: currentVersion } : {}),
		request_id: validated.request_id,
		task_id: validated.task_id,
		canonical_checkout: validated.canonical_checkout,
		state: validated.state,
		release_authorized: validated.release_authorized === 1,
		release_authorized_at: validated.release_authorized_at,
		error: validated.state === "settled" || validated.state === "cleared" ? null : validated.error,
		...(validated.state === "settled" && decodeSettlement(validated.error) ? { settlement: decodeSettlement(validated.error)! } : {}),
		...(validated.state === "cleared" && decodeClearance(validated.error) ? { clearance: decodeClearance(validated.error)! } : {}),
		...(validated.state === "proven_not_released" ? {
			non_release_proof: { status: "proven" as const, reason: validated.error ?? "release permission was never committed" },
			retry_eligibility: { eligible: true, reason: "attempt is durably fenced from release" },
		} : {
			non_release_proof: { status: "not_proven" as const, reason: validated.release_authorized === 1 ? "release permission was committed" : "authoritative non-release evidence is incomplete" },
			retry_eligibility: { eligible: false, reason: validated.release_authorized === 1 ? "release permission was committed" : "authoritative non-release evidence is incomplete" },
		}),
		created_at: validated.created_at,
		updated_at: validated.updated_at,
	};
}

export const verifyFactoryHoldRow = validateFactoryHoldRow;
export const verifyCheckoutHoldRow = validateCheckoutHoldRow;
export const verifyManagedRunRow = validateManagedRunRow;

export function verifyStateRow(row: StoredState | undefined, identity: Identity): StoredState {
	if (!row) {
		throw new Error(`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): missing factory state evidence`);
	}
	if (
		(row.established !== 0 && row.established !== 1)
		|| !Number.isInteger(row.last_input_position)
		|| row.last_input_position < 0
		|| !/^[a-f0-9]{64}$/.test(row.record_digest)
		|| stateRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): factory state evidence mismatch`);
	}
	return row;
}

export function verifyEstablishedState(
	identity: Identity,
	state: StoredState | undefined,
	manager: StoredManager | undefined,
	hasInputs: boolean,
): { state: StoredState; manager: StoredManager | undefined } {
	const verifiedState = verifyStateRow(state, identity);
	if (verifiedState.established === 0) {
		if (manager) {
			throw new Error(`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): manager record exists for unmanaged factory state`);
		}
		if (verifiedState.last_input_position !== 0 || hasInputs) {
			throw new Error(`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): accepted input evidence exists for unmanaged factory state`);
		}
		return { state: verifiedState, manager: undefined };
	}
	if (!manager) {
		throw missingManagerCorruptionError(identity);
	}
	verifyManagerRow(manager);
	return { state: verifiedState, manager };
}

export function verifyQueueCompleteness(identity: Identity, inputs: StoredInput[], lastInputPosition: number, currentVersion?: string): InputReceipt[] {
	const verified = inputs.map(row => verifyInputRow(row, currentVersion));
	if (verified.length !== lastInputPosition) {
		throw new Error(
			`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): expected ${lastInputPosition} contiguous queued inputs, found ${verified.length}`,
		);
	}
	for (let i = 0; i < verified.length; i++) {
		if (verified[i]!.queue_position !== i + 1) {
			throw new Error(
				`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): missing or non-contiguous queue position ${i + 1}`,
			);
		}
	}
	return verified;
}

/** Active attempts are not waiting, except for a proven non-release that still needs explicit retry. */
export function waitingInputs<T extends Pick<StoredInput, "input_id" | "disposition">>(inputs: readonly T[], attempts: readonly Pick<AttemptSummary, "input_id" | "state">[]): T[] {
	const latestState = new Map(attempts.map(attempt => [attempt.input_id, attempt.state]));
	return inputs.filter(input => QUEUED_DISPOSITIONS.has(input.disposition) || (input.disposition === "launching" && latestState.get(input.input_id) === "proven_not_released"));
}

/** The earliest waiting input keeps its place even if blocked or awaiting retry. */
export function firstWaitingInput<T extends Pick<StoredInput, "input_id" | "disposition" | "queue_position">>(inputs: readonly T[], attempts: readonly Pick<AttemptSummary, "input_id" | "state">[]): T | undefined {
	return waitingInputs(inputs, attempts).reduce<T | undefined>((head, input) => !head || input.queue_position < head.queue_position ? input : head, undefined);
}

export function queueOccupancy(inputs: readonly Pick<StoredInput, "input_id" | "disposition">[], attempts: readonly Pick<AttemptSummary, "input_id" | "state">[]): number {
	const latestState = new Map<string, string>();
	for (const attempt of attempts) latestState.set(attempt.input_id, attempt.state);
	return inputs.filter(input => QUEUED_DISPOSITIONS.has(input.disposition) || (input.disposition === "launching" && ["reserved", "failed_before_release", "proven_not_released"].includes(latestState.get(input.input_id) ?? ""))).length;
}

export function verifyQueueSummary(
	identity: Identity,
	lastInputPosition: number,
	inputCount: number,
	minPos: number,
	maxPos: number,
): void {
	if (inputCount !== lastInputPosition) {
		throw new Error(
			`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): expected ${lastInputPosition} queued inputs, found ${inputCount}`,
		);
	}
	if (lastInputPosition > 0 && (minPos !== 1 || maxPos !== lastInputPosition)) {
		throw new Error(
			`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): missing or out-of-range queue positions (expected 1..${lastInputPosition}, got ${minPos}..${maxPos})`,
		);
	}
}

export function insertInitialControl(db: DatabaseSync, factoryId: string, timestamp: string): void {
	const controlDigest = sha256Hex(JSON.stringify([factoryId, false, timestamp]));
	try {
		db.prepare("INSERT INTO factory_controls (factory_id, stopped, updated_at, record_digest) VALUES (?, 0, ?, ?)").run(factoryId, timestamp, controlDigest);
	} catch (cause) {
		throw new Error(`Could not initialize factory control evidence for ${factoryId}; no changes committed`, { cause });
	}
}

export function isFactoryStopped(db: DatabaseSync, factoryId: string, version: SchemaVer = 7): boolean {
	if (!hasTable(db, "factory_controls")) {
		// Read-only legacy preflight/inspection sees the state that migration will initialize.
		if (version < 7) return false;
		throw new Error(`Factory control table is missing for ${factoryId}; refusing admission and launch`);
	}
	const row = db.prepare("SELECT stopped, updated_at, record_digest FROM factory_controls WHERE factory_id = ?").get(factoryId) as { stopped: number; updated_at: string; record_digest: string } | undefined;
	if (!row) throw new Error(`Factory control record for ${factoryId} is missing; refusing admission and launch`);
	if ((row.stopped !== 0 && row.stopped !== 1) || sha256Hex(JSON.stringify([factoryId, row.stopped === 1, row.updated_at])) !== row.record_digest) throw new Error(`Factory control record for ${factoryId} is damaged; refusing admission and launch`);
	return row.stopped === 1;
}

export function setFactoryStopped(db: DatabaseSync, factoryId: string, stopped: boolean): void {
	if (isFactoryStopped(db, factoryId) === stopped) return;
	const updatedAt = new Date().toISOString();
	const controlDigest = sha256Hex(JSON.stringify([factoryId, stopped, updatedAt]));
	db.prepare("UPDATE factory_controls SET stopped=?, updated_at=?, record_digest=? WHERE factory_id=?").run(Number(stopped), updatedAt, controlDigest, factoryId);
}

export function selectState(db: DatabaseSync, factoryId: string): StoredState | undefined {
	return db.prepare(
		"SELECT factory_id, established, last_input_position, record_digest FROM factory_state WHERE factory_id = ?",
	).get(factoryId) as StoredState | undefined;
}

export function selectManager(db: DatabaseSync, factoryId: string): StoredManager | undefined {
	return db.prepare(
		"SELECT factory_id, incarnation_id, authority_digest, pi_session_id, pi_session_file, pid, resumed_at, record_digest FROM factory_managers WHERE factory_id = ?",
	).get(factoryId) as StoredManager | undefined;
}

export function hasAcceptedInputs(db: DatabaseSync, factoryId: string): boolean {
	return Boolean(db.prepare("SELECT 1 FROM factory_inputs WHERE factory_id = ? LIMIT 1").get(factoryId));
}

const DELETION_TABLE_COLUMNS = [
	"factory_id",
	"deleted_at",
	"incarnation_id",
	"pi_session_id",
	"pi_session_file",
	"pid",
	"record_digest",
] as const;

export function selectDeletion(db: DatabaseSync, factoryId: string, version: SchemaVer): StoredFactoryDeletion | undefined {
	if (version < 13) return undefined;
	if (!hasTable(db, "factory_deletions")) {
		throw new Error(MISSING_DELETION_TABLE_ERROR);
	}
	const cols = new Set(
		(db.prepare("PRAGMA table_info('factory_deletions')").all() as Array<{ name: string }>).map(col => col.name),
	);
	if (DELETION_TABLE_COLUMNS.some(col => !cols.has(col))) {
		throw new Error(`Factory storage corruption detected for ${factoryId}: deletion evidence mismatch`);
	}
	const row = db.prepare(
		"SELECT factory_id, deleted_at, incarnation_id, pi_session_id, pi_session_file, pid, record_digest FROM factory_deletions WHERE factory_id = ?",
	).get(factoryId) as StoredFactoryDeletion | undefined;
	return row ? validateFactoryDeletionRow(row) : undefined;
}

export function toDeletionInfo(row: StoredFactoryDeletion): FactoryDeletionInfo {
	return {
		deleted_at: row.deleted_at,
		deleted_by: {
			incarnation_id: row.incarnation_id,
			pi_session_id: row.pi_session_id,
			pi_session_file: row.pi_session_file,
			pid: row.pid,
		},
	};
}

export function withDeletionMetadata<T extends unknown[]>(
	items: T,
	deletionRow: StoredFactoryDeletion | undefined,
): T & { readonly deleted?: boolean; readonly deletion?: FactoryDeletionInfo } {
	Object.defineProperty(items, "deleted", {
		value: Boolean(deletionRow),
		enumerable: false,
		configurable: true,
	});
	if (deletionRow) {
		Object.defineProperty(items, "deletion", {
			value: toDeletionInfo(deletionRow),
			enumerable: false,
			configurable: true,
		});
	}
	return items;
}

export function deletionActorLabel(row: StoredFactoryDeletion): string {
	return row.pi_session_id ? `${row.pi_session_id} (${row.incarnation_id})` : row.incarnation_id;
}

export function formatDeletedFactoryError(
	factoryRow: Pick<StoredFactory, "factory_id" | "name">,
	deletedAt: string,
	actorLabel: string,
	readOnly = false,
): Error {
	const detail = `is deleted (since ${deletedAt} by ${actorLabel}).`;
	return new Error(
		readOnly
			? `Factory "${factoryRow.name}" (${factoryRow.factory_id}) ${detail}`
			: `Cannot modify "${factoryRow.name}" (${factoryRow.factory_id}): this factory ${detail}`,
	);
}

export function unmanagedFactoryError(
	factoryRow: Pick<StoredFactory, "factory_id" | "name">,
	withTakeoverHint = false,
): Error {
	const takeover = withTakeoverHint ? ` (or /factory takeover ${factoryRow.factory_id} if another session died)` : "";
	return new Error(
		`Factory "${factoryRow.name}" (${factoryRow.factory_id}) is unmanaged; explicitly resume management with /factory resume ${factoryRow.factory_id}${takeover} first`,
	);
}

export function deleteTargetChangedError(detail?: string): Error {
	const base = "Delete target changed during confirmation; inspect again";
	return new Error(detail ? `${base} (${detail})` : base);
}

/** Refuse mutating operations once a factory has a durable deletion record. */
export function assertFactoryNotDeleted(
	db: DatabaseSync,
	factoryRow: Pick<StoredFactory, "factory_id" | "name">,
	version: SchemaVer,
): void {
	const deletion = selectDeletion(db, factoryRow.factory_id, version);
	if (deletion) {
		throw formatDeletedFactoryError(factoryRow, deletion.deleted_at, deletionActorLabel(deletion));
	}
}

/** Verify factory existence, v1 payload integrity, and non-deleted state on an open DB handle. */
export function assertFactoryMutable(db: DatabaseSync, factoryId: string): { factoryRow: StoredFactory; version: SchemaVer } {
	const version = schemaVersion(db);
	if (version === 0) throw new Error(`Factory not found: ${factoryId}`);
	const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
	if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
	verifyStoredFactory(factoryRow);
	assertFactoryNotDeleted(db, factoryRow, version);
	return { factoryRow, version };
}

export function alreadyDeletedResult(factoryRow: Pick<StoredFactory, "factory_id" | "name">, deletionRow: StoredFactoryDeletion): DeleteFactoryResult {
	return {
		deleted: true,
		already_deleted: true,
		factory_id: factoryRow.factory_id,
		name: factoryRow.name,
		deletion: toDeletionInfo(deletionRow),
		message: `Factory "${factoryRow.name}" (${factoryRow.factory_id}) is already deleted (deleted at ${deletionRow.deleted_at} by ${deletionActorLabel(deletionRow)})`,
	};
}

export function missingManagerCorruptionError(identity: Identity): Error {
	return new Error(
		`Factory storage corruption detected for "${identity.name}" (${identity.factory_id}): established management evidence exists without a manager record; refusing takeover or mutation. Recover valid receipts read-only with /factory receipt ${identity.factory_id} <reference>`,
	);
}

export function databaseExists(path: string): boolean {
	try {
		if (!statSync(path).isFile()) throw new Error(`Not a factory database file: ${path}`);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

// SQLite read-only connections can still create WAL shared-memory sidecars. Refuse
// unsupported stores before an open or attach; let SQLite itself enforce rollback
// journal locking and refuse recovery on the read-only connection.
export function assertPassiveDatabase(path: string): void {
	assertNoSymlinkComponents(path);
	if (!databaseExists(path)) throw new Error("Evidence database is missing");
	const header = Buffer.alloc(20);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Evidence database is not a regular file");
		readSync(fd, header, 0, header.length, 0);
	} finally { closeSync(fd); }
	if (header[18] === 2 || header[19] === 2 || pathEntryExists(`${path}-wal`) || pathEntryExists(`${path}-shm`)) {
		throw new Error("Unsupported SQLite evidence mode");
	}
}

export function openPassiveDatabase(path: string): DatabaseSync {
	assertPassiveDatabase(path);
	return new DatabaseSync(path, { readOnly: true });
}

export function openPassiveReadTransaction(
	dbPath: string,
	options: { coordPath?: string; busyTimeoutMs?: number } = {},
): DatabaseSync {
	const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
	let db: DatabaseSync | undefined;
	try {
		if (options.coordPath !== undefined) {
			assertPassiveDatabase(options.coordPath);
		}
		db = openPassiveDatabase(dbPath);
		db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
		if (options.coordPath !== undefined) {
			db.prepare("ATTACH DATABASE ? AS coord").run(options.coordPath);
		}
		db.exec("PRAGMA query_only = ON; BEGIN");
		return db;
	} catch (error) {
		if (db) {
			try { db.close(); } catch { /* best-effort close */ }
		}
		throw readFailure(error);
	}
}

/**
 * Open a writer-capable preflight connection for launch / retry_launch.
 * Unlike passive inspection, launch preflight may allow SQLite to recover a hot journal
 * and probe an optional coordination database before reserving holds.
 */
export function openPreflightConnection(mainPath: string, coordPath: string): { db: DatabaseSync; hasCoord: boolean } {
	const db = new DatabaseSync(mainPath);
	const hasCoord = databaseExists(coordPath);
	try {
		// ATTACH itself reads the coordination database and can encounter a concurrent commit.
		db.exec("PRAGMA busy_timeout = 5000");
		if (hasCoord) db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
		db.exec("PRAGMA query_only = ON; BEGIN");
		return { db, hasCoord };
	} catch (error) {
		try { db.close(); } catch { /* best-effort close */ }
		throw error;
	}
}

/** Read-only deletion lookup for command guards and read-only views; fails closed on damaged deletion records. */
export function readFactoryDeletion(
	dbPath: string,
	factoryId: string,
): { factory_id: string; name: string; deletion?: FactoryDeletionInfo; actor_label?: string } | undefined {
	assertNoSymlinkComponents(dbPath);
	if (!databaseExists(dbPath)) return undefined;
	const db = openPassiveReadTransaction(dbPath);
	try {
		const version = schemaVersion(db);
		if (version === 0) return undefined;
		const row = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!row) return undefined;
		const deletion = selectDeletion(db, row.factory_id, version);
		return {
			factory_id: row.factory_id,
			name: row.name,
			...(deletion ? { deletion: toDeletionInfo(deletion), actor_label: deletionActorLabel(deletion) } : {}),
		};
	} catch (error) {
		throw readFailure(error);
	} finally {
		db.close();
	}
}

/** Refuse mutating entry points when the factory store already has a durable deletion record. */
export function assertFactoryStoreNotDeleted(dbPath: string, factoryId: string): void {
	const state = readFactoryDeletion(dbPath, factoryId);
	if (state?.deletion) {
		throw formatDeletedFactoryError(
			{ factory_id: state.factory_id, name: state.name },
			state.deletion.deleted_at,
			state.actor_label ?? state.deletion.deleted_by.incarnation_id,
		);
	}
}

/**
 * Early non-deleted check that ignores SQLITE_READONLY_ROLLBACK (776) so hot-journal
 * recovery still reaches openWritableDb, where assertFactoryMutable re-checks under BEGIN IMMEDIATE.
 */
export function assertFactoryStoreNotDeletedIgnoringHotJournal(dbPath: string, factoryId: string): void {
	try {
		assertFactoryStoreNotDeleted(dbPath, factoryId);
	} catch (error) {
		const cause = (error as { cause?: { errcode?: number } })?.cause;
		if ((error as { errcode?: number })?.errcode === 776 || cause?.errcode === 776) return;
		throw error;
	}
}

export function inspectPassiveRelease(params: Parameters<typeof inspectFactoryReleaseState>[0], statePath: string, coordPath: string) {
	try {
		const meta = parseNormalizedFactoryManagedInfo(params.primaryMeta, "factory_managed");
		if (meta.state_db_path !== statePath || meta.coord_db_path !== coordPath) throw new Error("Release store binding does not match verified records");
		assertPassiveDatabase(statePath);
		assertPassiveDatabase(coordPath);
		return inspectFactoryReleaseState(params);
	} catch (error) {
		return { kind: "uncertain" as const, reason: errorMessage(error), release_marker_present: false };
	}
}

export function openWritableDb(path: string, createIfMissing: boolean): DatabaseSync | undefined {
	assertNoSymlinkComponents(path);
	if (createIfMissing) {
		// Do not depend on the umask for definitions containing private project instructions.
		createDurableDirectory(dirname(path));
		try { closeSync(openSync(path, "wx", 0o600)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !databaseExists(path)) throw error; }
		syncDirectory(dirname(path));
	} else if (!databaseExists(path)) {
		return undefined;
	}
	const db = new DatabaseSync(path);
	try {
		db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = EXTRA; PRAGMA foreign_keys = ON");
		if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw new Error("Factory storage requires SQLite DELETE journal mode");
		if (db.prepare("PRAGMA synchronous").get()?.synchronous !== 3) throw new Error("Factory storage requires SQLite synchronous=EXTRA");
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function openWritableWithCoord(mainPath: string, coordPath: string, allowMissingCoordInit = false): DatabaseSync {
	assertNoSymlinkComponents(mainPath);
	assertNoSymlinkComponents(coordPath);
	if (!databaseExists(coordPath)) {
		const existingAnchor = readAnchorFile(coordPath);
		if (existingAnchor?.state === "committed") {
			throw new Error("Factory coordination database is missing despite prior initialization continuity anchor");
		}
		if (!allowMissingCoordInit) {
			throw new Error("Factory coordination database is missing");
		}
	}
	for (const dbPath of [mainPath, coordPath]) {
		createDurableDirectory(dirname(dbPath));
		try { closeSync(openSync(dbPath, "wx", 0o600)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !databaseExists(dbPath)) throw error; }
		syncDirectory(dirname(dbPath));
	}
	const db = new DatabaseSync(mainPath);
	try {
		db.exec("PRAGMA busy_timeout = 5000; PRAGMA main.synchronous = EXTRA; PRAGMA foreign_keys = ON");
		db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
		db.exec("PRAGMA coord.synchronous = EXTRA");
		if (db.prepare("PRAGMA main.journal_mode").get()?.journal_mode !== "delete") throw new Error("Factory storage requires SQLite DELETE journal mode");
		if (db.prepare("PRAGMA coord.journal_mode").get()?.journal_mode !== "delete") throw new Error("Factory coordination storage requires SQLite DELETE journal mode");
		if (db.prepare("PRAGMA main.synchronous").get()?.synchronous !== 3) throw new Error("Factory storage requires SQLite synchronous=EXTRA");
		if (db.prepare("PRAGMA coord.synchronous").get()?.synchronous !== 3) throw new Error("Factory coordination storage requires SQLite synchronous=EXTRA");
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function openWritableWithOptionalCoord(mainPath: string, coordPath: string, missingFactoryId: string): { db: DatabaseSync; hasCoord: boolean } {
	const hasCoord = databaseExists(coordPath);
	if (hasCoord) assertNoSymlinkComponents(coordPath);
	const db = openWritableDb(mainPath, false);
	if (!db) throw new Error(`Factory not found: ${missingFactoryId}`);
	if (hasCoord) {
		try {
			db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
			db.exec("PRAGMA coord.synchronous = EXTRA");
			if (db.prepare("PRAGMA coord.journal_mode").get()?.journal_mode !== "delete") {
				throw new Error("Factory coordination storage requires SQLite DELETE journal mode");
			}
		} catch (error) {
			db.close();
			throw error;
		}
	}
	return { db, hasCoord };
}

export function selectAttemptsWithTokens(db: DatabaseSync, factoryId: string, currentVersion?: string): {
	attempts: AttemptSummary[];
	tokenDigests: Map<string, string | null>;
	nonceDigests: Map<string, string | null>;
	checkoutKeys: Map<string, string>;
} {
	const rows = db.prepare(
		`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
			release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
		FROM factory_attempts WHERE factory_id = ? ORDER BY created_at ASC, rowid ASC`,
	).all(factoryId) as StoredAttempt[];
	const tokenDigests = new Map<string, string | null>();
	const nonceDigests = new Map<string, string | null>();
	const checkoutKeys = new Map<string, string>();
	const attempts = rows.map(row => {
		const summaryRow = verifyAttemptRow(row, currentVersion);
		tokenDigests.set(row.attempt_id, row.release_token_digest);
		nonceDigests.set(row.attempt_id, row.release_nonce_digest);
		checkoutKeys.set(row.attempt_id, row.checkout_key);
		return summaryRow;
	});
	return { attempts, tokenDigests, nonceDigests, checkoutKeys };
}

export function hasConsistentUnreleasedHoldBinding(params: {
	attempt: Pick<StoredAttempt, "attempt_id" | "input_id" | "bound_version" | "request_id" | "task_id" | "canonical_checkout" | "checkout_key" | "release_authorized" | "release_authorized_at" | "release_token_digest" | "release_nonce_digest">;
	input: InputReceipt;
	fHold: StoredFactoryHold | undefined;
	cHold: StoredCheckoutHold | undefined;
	mRun: StoredManagedRun | undefined;
	factoryId: string;
	factoryName: string;
	canonicalDb: string;
	expectedHoldState: "reserved" | "failed_before_release";
}): boolean {
	const { attempt, input, fHold, cHold, mRun, factoryId, factoryName, canonicalDb, expectedHoldState } = params;
	return Boolean(
		attempt.release_authorized === 0
		&& attempt.release_authorized_at === null
		&& attempt.release_token_digest === null
		&& attempt.release_nonce_digest === null
		&& input.factory_id === factoryId
		&& input.bound_version === attempt.bound_version
		&& input.disposition === "launching"
		&& fHold && cHold && mRun
		&& fHold.state === expectedHoldState
		&& cHold.state === expectedHoldState
		&& fHold.attempt_id === attempt.attempt_id
		&& fHold.input_id === attempt.input_id
		&& fHold.request_id === attempt.request_id
		&& fHold.task_id === attempt.task_id
		&& cHold.attempt_id === attempt.attempt_id
		&& cHold.input_id === attempt.input_id
		&& cHold.request_id === attempt.request_id
		&& cHold.task_id === attempt.task_id
		&& cHold.factory_id === factoryId
		&& cHold.factory_name === factoryName
		&& cHold.factory_db_path === canonicalDb
		&& cHold.canonical_checkout === attempt.canonical_checkout
		&& cHold.checkout_key === attempt.checkout_key
		&& mRun.attempt_id === attempt.attempt_id
		&& mRun.factory_id === factoryId
		&& mRun.factory_name === factoryName
		&& mRun.factory_db_path === canonicalDb
		&& mRun.input_id === attempt.input_id
		&& mRun.request_id_digest === digest(attempt.request_id)
		&& mRun.canonical_checkout === attempt.canonical_checkout
		&& mRun.checkout_key === attempt.checkout_key
	);
}

export function verifyTerminallySupersededRunRowInDb(
	db: DatabaseSync,
	runRow: StoredManagedRun,
	factoryName: string,
	factoryDbPath: string,
	coordDbPath: string,
	bootstrap: NonReleaseEvidenceReader,
): boolean {
	try {
		const raw = db.prepare(
			`SELECT rowid, attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
				release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
			FROM main.factory_attempts WHERE attempt_id = ?`,
		).get(runRow.attempt_id) as StoredAttemptWithRowId | undefined;
		if (!raw) return false;
		const attempt = validateAttemptRow(raw);
		if (
			attempt.factory_id !== runRow.factory_id
			|| attempt.input_id !== runRow.input_id
			|| attempt.task_id !== runRow.task_id
			|| attempt.canonical_checkout !== runRow.canonical_checkout
			|| attempt.checkout_key !== runRow.checkout_key
			|| runRow.factory_name !== factoryName
			|| runRow.factory_db_path !== factoryDbPath
			|| runRow.request_id_digest !== digest(attempt.request_id)
		) {
			return false;
		}
		const inputRaw = db.prepare(
			"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM main.factory_inputs WHERE input_id = ?",
		).get(attempt.input_id) as StoredInput | undefined;
		if (!inputRaw) return false;
		const inputRow = validateInputRow(inputRaw);
		const meta: FactoryManagedInfo = {
			version: 1,
			factory_id: runRow.factory_id,
			factory_name: factoryName,
			input_id: attempt.input_id,
			attempt_id: attempt.attempt_id,
			request_id: attempt.request_id,
			bound_version: attempt.bound_version,
			canonical_checkout: attempt.canonical_checkout,
			checkout_key: attempt.checkout_key,
			state_db_path: factoryDbPath,
			coord_db_path: coordDbPath,
		};
		if (!bootstrap.validateFactoryNonReleaseEvidence) return false;
		const res = verifyTerminallySupersededNonReleaseAttempt({ db, attempt: raw, inputRow, meta });
		return res.matched && res.ok;
	} catch {
		return false;
	}
}

export function retireSupersededNonReleaseManagedRuns(
	db: DatabaseSync,
	params: {
		factoryId: string;
		factoryName: string;
		factoryDbPath: string;
		coordDbPath: string;
		bootstrap: NonReleaseEvidenceReader;
		inputId?: string;
	},
): { retired: number; kept: RetirementDiagnostic[] } {
	const { factoryId, factoryName, factoryDbPath, coordDbPath, bootstrap, inputId } = params;
	const rows = (inputId !== undefined
		? db.prepare(
			`SELECT rowid, attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
				release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
			FROM main.factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'proven_not_released' ORDER BY created_at ASC, rowid ASC`,
		).all(factoryId, inputId)
		: db.prepare(
			`SELECT rowid, attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
				release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
			FROM main.factory_attempts WHERE factory_id = ? AND state = 'proven_not_released' ORDER BY created_at ASC, rowid ASC`,
		).all(factoryId)) as StoredAttemptWithRowId[];
	let retired = 0;
	const kept: RetirementDiagnostic[] = [];
	const recordKeptIfRowExists = (attemptId: string, taskId: string, reason: string) => {
		try {
			if (db.prepare("SELECT 1 AS x FROM coord.managed_runs WHERE task_id = ? OR attempt_id = ? LIMIT 1").get(taskId, attemptId)) {
				kept.push({ attempt_id: attemptId, task_id: taskId, reason });
			}
		} catch {
			kept.push({ attempt_id: attemptId, task_id: taskId, reason });
		}
	};
	for (const raw of rows) {
		try {
			const attempt = validateAttemptRow(raw);
			if (!bootstrap.validateFactoryNonReleaseEvidence) {
				recordKeptIfRowExists(attempt.attempt_id, attempt.task_id, "Authoritative non-release evidence reader is unavailable");
				continue;
			}
			const inputRaw = db.prepare(
				"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM main.factory_inputs WHERE input_id = ?",
			).get(attempt.input_id) as StoredInput | undefined;
			if (!inputRaw) {
				recordKeptIfRowExists(attempt.attempt_id, attempt.task_id, `Input ${attempt.input_id} is missing`);
				continue;
			}
			const inputRow = validateInputRow(inputRaw);
			const meta: FactoryManagedInfo = {
				version: 1,
				factory_id: factoryId,
				factory_name: factoryName,
				input_id: attempt.input_id,
				attempt_id: attempt.attempt_id,
				request_id: attempt.request_id,
				bound_version: attempt.bound_version,
				canonical_checkout: attempt.canonical_checkout,
				checkout_key: attempt.checkout_key,
				state_db_path: factoryDbPath,
				coord_db_path: coordDbPath,
			};
			const res = verifyTerminallySupersededNonReleaseAttempt({ db, attempt: raw, inputRow, meta });
			if (!res.matched) {
				// Normal proven_not_released rows waiting for retry are not superseded; only diagnose settled/cleared inputs with leftover unretired rows.
				if (inputRow.disposition === "settled" || inputRow.disposition === "cleared") {
					recordKeptIfRowExists(attempt.attempt_id, attempt.task_id, `Attempt ${attempt.attempt_id} has no later terminal sibling`);
				}
				continue;
			}
			if (!res.ok) {
				recordKeptIfRowExists(attempt.attempt_id, attempt.task_id, res.reason);
				continue;
			}
			if (!res.managedRunPresent) continue;
			const deleted = db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(attempt.task_id, attempt.attempt_id);
			if (Number(deleted.changes) > 0) retired += Number(deleted.changes);
		} catch (error) {
			recordKeptIfRowExists(raw.attempt_id, raw.task_id, errorMessage(error));
		}
	}
	return { retired, kept };
}

export function hasUnretiredSupersededManagedRun(factoryDbPath: string, coordPath: string, factoryId: string): boolean {
	if (!databaseExists(factoryDbPath) || !databaseExists(coordPath)) return false;
	assertNoSymlinkComponents(factoryDbPath);
	assertNoSymlinkComponents(coordPath);
	assertPassiveDatabase(coordPath);
	const db = openPassiveDatabase(factoryDbPath);
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
		db.exec("PRAGMA query_only = ON; BEGIN");
		if (schemaVersion(db) < 4 || Number(db.prepare("PRAGMA coord.user_version").get()?.user_version) !== 2) return false;
		return Boolean(db.prepare(
			`SELECT 1 AS x FROM coord.managed_runs m
			JOIN main.factory_attempts a ON a.attempt_id = m.attempt_id
			WHERE a.factory_id = ? AND a.state = 'proven_not_released' LIMIT 1`,
		).get(factoryId));
	} catch {
		return false;
	} finally {
		db.close();
	}
}

export function reconcileProvenNonRelease(db: DatabaseSync, factoryId: string, factoryDbPath: string, coordPath: string, factoryName: string, bootstrap: NonReleaseEvidenceReader): RetirementDiagnostic[] {
	// Takeover is called only after the exact prior manager process is fenced. An intact reserved
	// attempt can therefore be fenced too, but only with its exact run manifest/sidecar, both holds,
	// managed-run association and no release marker. Marker absence alone is never proof.
	const attempts = db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
		release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
		FROM factory_attempts WHERE factory_id = ? AND state IN ('failed_before_release', 'reserved', 'proven_not_released') ORDER BY created_at, rowid`).all(factoryId) as StoredAttempt[];
	if (attempts.length === 0) return [];
	// ATTACH with a write-capable connection creates a missing database. Never let takeover turn
	// lost coordination evidence into an empty store outside rollback.
	assertNoSymlinkComponents(coordPath);
	if (!databaseExists(coordPath)) {
		const anchor = readAnchorFile(coordPath);
		throw new Error(anchor?.state === "committed"
			? "Factory coordination database is missing despite its committed continuity anchor; takeover refused without recreating it"
			: "Factory coordination database is missing for retained attempts; takeover refused without recreating it");
	}
	try {
		db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
		// Direct validated reads: this transaction is only a proof attempt, and any missing or
		// malformed coordination table fails closed without changing its evidence.
		db.prepare("SELECT task_id FROM coord.managed_runs LIMIT 0").all();
		db.prepare("SELECT task_id FROM coord.checkout_holds LIMIT 0").all();
		const continuity = inspectCoordContinuityReadOnly(coordPath, db);
		if (continuity.error) throw new Error(`Cannot prove non-release with invalid coordination continuity: ${continuity.error}`);
		const canonicalCoord = realpathSync(coordPath);
		for (const raw of attempts) {
			if (raw.state === "proven_not_released") continue;
			const attempt = validateAttemptRow(raw);
			const inputRaw = db.prepare("SELECT * FROM factory_inputs WHERE input_id = ?").get(attempt.input_id) as StoredInput | undefined;
			if (!inputRaw) continue;
			const input = validateInputRow(inputRaw);
			const fh = selectFactoryHold(db, factoryId);
			const ch = selectCheckoutHold(db, attempt.canonical_checkout);
			if (!fh || !ch) continue;
			const vf = validateFactoryHoldRow(fh);
			const vc = validateCheckoutHoldRow(ch);
			const run = db.prepare("SELECT * FROM coord.managed_runs WHERE task_id = ?").get(attempt.task_id) as StoredManagedRun | undefined;
			if (!run) continue;
			const verifiedRun = validateManagedRunRow(run);
			if (!hasConsistentUnreleasedHoldBinding({
				attempt,
				input,
				fHold: vf,
				cHold: vc,
				mRun: verifiedRun,
				factoryId,
				factoryName,
				canonicalDb: factoryDbPath,
				expectedHoldState: attempt.state as "reserved" | "failed_before_release",
			})) continue;
			const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
			const releasePath = join(sessionDir, "release.json");
			// Existing or unreadable release evidence is contradictory/unknown, never repair it.
			try { if (pathEntryExists(releasePath)) continue; } catch { continue; }
			try {
				validateNonReleaseEvidence(attempt, factoryId, factoryName, factoryDbPath, canonicalCoord, bootstrap);
			} catch { continue; }
			const next = buildAttemptRow({ ...attempt, state: "proven_not_released", error: PROVEN_NON_RELEASE_ERROR, updated_at: new Date().toISOString() });
			db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ? AND state = ? AND release_authorized = 0").run(next.state, next.error, next.updated_at, next.record_digest, next.attempt_id, attempt.state);
			const nextFactoryHold = buildFactoryHoldRow({ ...vf, state: "failed_before_release", updated_at: next.updated_at });
			db.prepare("UPDATE factory_holds SET state = ?, updated_at = ?, record_digest = ? WHERE factory_id = ? AND attempt_id = ?").run(nextFactoryHold.state, nextFactoryHold.updated_at, nextFactoryHold.record_digest, factoryId, attempt.attempt_id);
			const nextCheckoutHold = buildCheckoutHoldRow({ ...vc, state: "failed_before_release", updated_at: next.updated_at });
			db.prepare("UPDATE coord.checkout_holds SET state = ?, updated_at = ?, record_digest = ? WHERE canonical_checkout = ? AND attempt_id = ?").run(nextCheckoutHold.state, nextCheckoutHold.updated_at, nextCheckoutHold.record_digest, vc.canonical_checkout, attempt.attempt_id);
		}
		return retireSupersededNonReleaseManagedRuns(db, {
			factoryId,
			factoryName,
			factoryDbPath,
			coordDbPath: canonicalCoord,
			bootstrap,
		}).kept;
	} finally { try { db.exec("DETACH DATABASE coord"); } catch { /* no attachment after a failed attach */ } }
}

// A reservation can be inspected before Bootstrap writes any files. Once launch has
// failed, its exact persisted state still requires raw evidence even if the local
// manifest (or the whole session directory) has disappeared. This is applicability,
// not proof: only the authoritative evaluator below can establish non-release.
export function requiresNonReleaseEvidence(attempt: { release_authorized: boolean | number; state: string; canonical_checkout: string; task_id: string }): boolean {
	return !attempt.release_authorized && (
		attempt.state === "proven_not_released"
		|| attempt.state === "failed_before_release"
		|| pathEntryExists(join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id, "manifest.json"))
	);
}

export function validateNonReleaseEvidence(attempt: Pick<StoredAttempt, "task_id" | "input_id" | "attempt_id" | "request_id" | "bound_version" | "canonical_checkout" | "checkout_key">, factoryId: string, factoryName: string, factoryDbPath: string, coordDbPath: string, bootstrap: NonReleaseEvidenceReader): void {
	if (!bootstrap.validateFactoryNonReleaseEvidence) throw new Error("Authoritative non-release evidence reader is unavailable");
	bootstrap.validateFactoryNonReleaseEvidence(attempt.task_id, { version: 1, factory_id: factoryId, factory_name: factoryName, input_id: attempt.input_id, attempt_id: attempt.attempt_id, request_id: attempt.request_id, bound_version: attempt.bound_version, canonical_checkout: attempt.canonical_checkout, checkout_key: attempt.checkout_key, state_db_path: factoryDbPath, coord_db_path: coordDbPath });
}

export function checkSelfSessionPreReleaseNonRelease(
	attempt: Pick<StoredAttempt, "task_id" | "input_id" | "attempt_id" | "request_id" | "bound_version" | "canonical_checkout" | "checkout_key" | "release_authorized" | "release_authorized_at" | "release_token_digest" | "release_nonce_digest">,
	factoryId: string,
	factoryName: string,
	factoryDbPath: string,
	coordDbPath: string,
	bootstrap: NonReleaseEvidenceReader,
): { ok: true } | { ok: false; reason: string } {
	if (attempt.release_authorized !== 0 || attempt.release_authorized_at !== null || attempt.release_token_digest !== null || attempt.release_nonce_digest !== null) {
		return { ok: false, reason: "release permission metadata is present" };
	}
	if (!bootstrap.validateFactoryPreReleaseAbortAndExit) {
		return { ok: false, reason: "pre-release non-release evidence verifier is unavailable" };
	}
	return bootstrap.validateFactoryPreReleaseAbortAndExit(attempt.task_id, {
		version: 1,
		factory_id: factoryId,
		factory_name: factoryName,
		input_id: attempt.input_id,
		attempt_id: attempt.attempt_id,
		request_id: attempt.request_id,
		bound_version: attempt.bound_version,
		canonical_checkout: attempt.canonical_checkout,
		checkout_key: attempt.checkout_key,
		state_db_path: factoryDbPath,
		coord_db_path: coordDbPath,
	});
}

export function verifyHistoricalNonReleaseRun(attempt: StoredAttempt, factoryId: string, factoryName: string, factoryDbPath: string, coordDbPath: string, bootstrap: NonReleaseEvidenceReader): void {
	if (attempt.state !== "proven_not_released" || attempt.release_authorized !== 0 || attempt.release_authorized_at !== null || attempt.release_token_digest !== null || attempt.release_nonce_digest !== null || attempt.error !== PROVEN_NON_RELEASE_ERROR) throw new Error(`Attempt ${attempt.attempt_id} is not an exact proven non-release history row`);
	validateNonReleaseEvidence(attempt, factoryId, factoryName, factoryDbPath, coordDbPath, bootstrap);
}

export function selectFactoryHold(db: DatabaseSync, factoryId: string): StoredFactoryHold | undefined {
	const row = db.prepare(
		"SELECT factory_id, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest FROM factory_holds WHERE factory_id = ?",
	).get(factoryId) as StoredFactoryHold | undefined;
	return row ? verifyFactoryHoldRow(row) : undefined;
}

export function selectCheckoutHold(db: DatabaseSync, canonicalCheckout: string): StoredCheckoutHold | undefined {
	const row = db.prepare(
		`SELECT canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest
		FROM coord.checkout_holds WHERE canonical_checkout = ?`,
	).get(canonicalCheckout) as StoredCheckoutHold | undefined;
	return row ? verifyCheckoutHoldRow(row) : undefined;
}

export function selectCheckoutHoldsForIdentity(db: DatabaseSync, paths: string[], keys: string[]): StoredCheckoutHold[] {
	const byPath = new Map<string, StoredCheckoutHold>();
	const byPathStmt = db.prepare(
		`SELECT canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest
		FROM coord.checkout_holds WHERE canonical_checkout = ?`,
	);
	const byKeyStmt = db.prepare(
		`SELECT canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest
		FROM coord.checkout_holds WHERE checkout_key = ?`,
	);
	for (const p of new Set(paths)) {
		for (const row of byPathStmt.all(p) as StoredCheckoutHold[]) {
			const verified = verifyCheckoutHoldRow(row);
			byPath.set(verified.canonical_checkout, verified);
		}
	}
	for (const k of new Set(keys)) {
		for (const row of byKeyStmt.all(k) as StoredCheckoutHold[]) {
			const verified = verifyCheckoutHoldRow(row);
			byPath.set(verified.canonical_checkout, verified);
		}
	}
	return [...byPath.values()];
}

export function selectCheckoutHoldsForFactory(db: DatabaseSync, factoryId: string, factoryDbPath: string): StoredCheckoutHold[] {
	const rows = db.prepare(
		`SELECT canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest
		FROM coord.checkout_holds WHERE factory_id = ? AND factory_db_path = ?`,
	).all(factoryId, factoryDbPath) as StoredCheckoutHold[];
	return rows.map(verifyCheckoutHoldRow);
}

export function selectManagedRunsForFactory(db: DatabaseSync, factoryId: string, factoryDbPath: string): StoredManagedRun[] {
	const rows = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE factory_id = ? AND factory_db_path = ?`,
	).all(factoryId, factoryDbPath) as StoredManagedRun[];
	return rows.map(verifyManagedRunRow);
}

export function selectManagedRunsForCheckout(db: DatabaseSync, canonicalCheckout: string): StoredManagedRun[] {
	const rows = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE canonical_checkout = ? ORDER BY created_at ASC, rowid ASC`,
	).all(canonicalCheckout) as StoredManagedRun[];
	return rows.map(verifyManagedRunRow);
}

export function selectManagedRunsForCheckoutKey(db: DatabaseSync, checkoutKey: string): StoredManagedRun[] {
	const rows = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE checkout_key = ? ORDER BY created_at ASC, rowid ASC`,
	).all(checkoutKey) as StoredManagedRun[];
	return rows.map(verifyManagedRunRow);
}

export function selectManagedRunByTaskId(db: DatabaseSync, taskId: string): StoredManagedRun | undefined {
	const row = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE task_id = ?`,
	).get(taskId) as StoredManagedRun | undefined;
	return row ? verifyManagedRunRow(row) : undefined;
}

/** Resolve the default factory store path, matching `/factory list` precedence (`PI_FACTORY_STATE_DIR ?? PI_BOOTSTRAP_STATE_DIR ?? ~/.pi/agent/bootstrap-sessions`). */
export function defaultFactoryStorePath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	return join(env.PI_FACTORY_STATE_DIR ?? env.PI_BOOTSTRAP_STATE_DIR ?? join(home, ".pi", "agent", "bootstrap-sessions"), "factories.sqlite");
}
