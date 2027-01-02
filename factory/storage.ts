import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveDelegateAuth, type DelegateAuthMode } from "../bootstrap/delegate-auth.ts";
import type { ConstraintProvenance, LearnedConstraintEntry } from "../bootstrap/constraints.ts";
import { CONSTRAINT_PROPOSALS_TABLE_SQL, hasProposalTable, type ConstraintProposalView } from "../bootstrap/constraint-proposals.ts";
import type { NodeAttemptCount } from "../bootstrap/contracts.ts";
import { parsePreviousRunReport, type PreviousRunReport } from "../bootstrap/restart-report.ts";
import {
	inspectFactoryReleaseState,
	parseNormalizedFactoryManagedInfo,
} from "../bootstrap/factory-evidence.ts";
import {
	buildDaemonMemberRow,
	buildFactoryPointerRow,
	buildFactoryVersionRow,
	buildManagerReleaseRow,
	buildStateRow,
	FACTORY_STORAGE_VERSION,
	INPUT_OUTCOME_KINDS,
	managerRecordDigest,
	MISSING_DAEMON_MEMBERS_TABLE_ERROR,
	MISSING_DELETION_TABLE_ERROR,
	MISSING_MANAGER_RELEASES_TABLE_ERROR,
	MISSING_OUTCOME_TABLE_ERROR,
	MISSING_RESTART_TABLE_ERROR,
	parseVersionToken,
	RESTART_MAX_LIMIT,
	RESTART_MIN_LIMIT,
	RESTART_STATES,
	RESTART_TRIGGERS,
	sha256Hex,
	stateRecordDigest,
	VALID_HOLD_STATES,
	validateAttemptRow,
	validateCheckoutHoldRow,
	validateDaemonMemberRow,
	validateFactoryDeletionRow,
	validateFactoryHoldRow,
	validateFactoryPointerRow,
	validateFactoryVersionRow,
	validateInputOutcomeRow,
	validateInputRow,
	validateManagedRunRow,
	validateManagerReleaseRow,
	validateRestartReportRow,
	validateRestartRow,
	type InputDisposition,
	type InputOutcomeKind,
	type StoredAttempt,
	type StoredCheckoutHold,
	type StoredDaemonMember,
	type StoredManagerRelease,
	type StoredRestartReport,
	type RestartState,
	type RestartTrigger,
	type StoredFactory,
	type StoredFactoryDeletion,
	type StoredFactoryHold,
	type StoredFactoryPointer,
	type StoredFactoryVersion,
	type StoredInput,
	type StoredInputOutcome,
	type StoredManagedRun,
	type StoredManager,
	type StoredRestart,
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
} from "../bootstrap/session-store.ts";
import type { AuthorityRecord, ManagerAuthority } from "./authority.ts";

export type Definition = ReturnType<BootstrapService["prepareDefinition"]>;
export type SessionModel = Parameters<BootstrapService["prepareDefinition"]>[1];

export const digest = sha256Hex;

type DatabaseRow = Record<string, unknown>;

function databaseRow(value: unknown): DatabaseRow {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Factory storage returned a malformed row");
	}
	return value as DatabaseRow;
}

function textColumn(row: DatabaseRow, name: string): string {
	const value = row[name];
	if (typeof value !== "string") throw new Error(`Factory storage returned a non-text ${name} column`);
	return value;
}

function nullableTextColumn(row: DatabaseRow, name: string): string | null {
	const value = row[name];
	if (value !== null && typeof value !== "string") throw new Error(`Factory storage returned an invalid nullable text ${name} column`);
	return value;
}

function integerColumn(row: DatabaseRow, name: string): number {
	const value = row[name];
	if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error(`Factory storage returned an invalid integer ${name} column`);
	return value;
}

export function decodeStoredFactoryRow(value: unknown): StoredFactory {
	const row = databaseRow(value);
	return { factory_id: textColumn(row, "factory_id"), name: textColumn(row, "name"), definition: textColumn(row, "definition"), digest: textColumn(row, "digest") };
}

export function decodeStoredFactoryVersionRow(value: unknown): StoredFactoryVersion {
	const row = databaseRow(value);
	return {
		factory_id: textColumn(row, "factory_id"), version: textColumn(row, "version"), version_num: integerColumn(row, "version_num"),
		definition: textColumn(row, "definition"), digest: textColumn(row, "digest"), restored_from_version: nullableTextColumn(row, "restored_from_version"),
		created_at: textColumn(row, "created_at"), record_digest: textColumn(row, "record_digest"),
	};
}

export function decodeStoredInputRow(value: unknown): StoredInput {
	const row = databaseRow(value);
	return {
		input_id: textColumn(row, "input_id"), factory_id: textColumn(row, "factory_id"), reference: textColumn(row, "reference"),
		queue_position: integerColumn(row, "queue_position"), bound_version: textColumn(row, "bound_version"), disposition: textColumn(row, "disposition"),
		brief: textColumn(row, "brief"), brief_bytes: integerColumn(row, "brief_bytes"), brief_digest: textColumn(row, "brief_digest"),
		accepted_at: textColumn(row, "accepted_at"), record_digest: textColumn(row, "record_digest"),
	};
}

export function decodeStoredAttemptRow(value: unknown): StoredAttempt {
	const row = databaseRow(value);
	return {
		attempt_id: textColumn(row, "attempt_id"), factory_id: textColumn(row, "factory_id"), input_id: textColumn(row, "input_id"),
		bound_version: textColumn(row, "bound_version"), request_id: textColumn(row, "request_id"), task_id: textColumn(row, "task_id"),
		canonical_checkout: textColumn(row, "canonical_checkout"), checkout_key: textColumn(row, "checkout_key"), state: textColumn(row, "state"),
		release_authorized: integerColumn(row, "release_authorized"), release_authorized_at: nullableTextColumn(row, "release_authorized_at"),
		release_token_digest: nullableTextColumn(row, "release_token_digest"), release_nonce_digest: nullableTextColumn(row, "release_nonce_digest"),
		error: nullableTextColumn(row, "error"), created_at: textColumn(row, "created_at"), updated_at: textColumn(row, "updated_at"),
		record_digest: textColumn(row, "record_digest"),
	};
}

export function decodeStoredAttemptWithRowId(value: unknown): StoredAttempt & { rowid: number } {
	const row = databaseRow(value);
	return { ...decodeStoredAttemptRow(row), rowid: integerColumn(row, "rowid") };
}

export function decodeStoredCheckoutHoldRow(value: unknown): StoredCheckoutHold {
	const row = databaseRow(value);
	return {
		canonical_checkout: textColumn(row, "canonical_checkout"), checkout_key: textColumn(row, "checkout_key"), factory_id: textColumn(row, "factory_id"),
		factory_name: textColumn(row, "factory_name"), factory_db_path: textColumn(row, "factory_db_path"), attempt_id: textColumn(row, "attempt_id"),
		input_id: textColumn(row, "input_id"), request_id: textColumn(row, "request_id"), task_id: textColumn(row, "task_id"), state: textColumn(row, "state"),
		held_at: textColumn(row, "held_at"), updated_at: textColumn(row, "updated_at"), record_digest: textColumn(row, "record_digest"),
	};
}

export function decodeStoredManagedRunRow(value: unknown): StoredManagedRun {
	const row = databaseRow(value);
	return {
		task_id: textColumn(row, "task_id"), request_id_digest: textColumn(row, "request_id_digest"), factory_id: textColumn(row, "factory_id"),
		factory_name: textColumn(row, "factory_name"), factory_db_path: textColumn(row, "factory_db_path"), input_id: textColumn(row, "input_id"),
		attempt_id: textColumn(row, "attempt_id"), canonical_checkout: textColumn(row, "canonical_checkout"), checkout_key: textColumn(row, "checkout_key"),
		created_at: textColumn(row, "created_at"), record_digest: textColumn(row, "record_digest"),
	};
}

export type List = { action: "list"; all?: boolean; include_damaged?: boolean; busy_timeout_ms?: number };
export type Identities = { action: "identities" };
/** `assessCheckout` adds each direction request's Risk lane, which scans a waiting run's checkout; ask only when the result is shown. */
export type Inspect = { action: "inspect"; factory_id: string; version?: string; assessCheckout?: boolean };
export type PublicationTarget = { action: "publication_target"; factory_id: string };
export type ReceiptLookup =
	| { action: "receipt"; factory_id: string; reference: string; input_id?: never; input?: never; includeRunDetails?: boolean }
	| { action: "receipt"; factory_id: string; input_id: string; reference?: never; input?: never }
	| { action: "receipt"; factory_id: string; input: string; reference?: never; input_id?: never };
export type VerifyManager = { action: "verify_manager"; factory_id: string; authority: ManagerAuthority; subject?: string };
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
		model_ladder?: Array<{ model: string; thinking?: string; tries: number }>;
		tools: { mode: "declared"; names: string[] } | { mode: "inherit"; note: string };
		skills: { mode: "declared"; names: string[] } | { mode: "inherit"; note: string };
		extensions: { mode: "isolated" | "inherit" | "inherit_with_additions"; declared: string[]; paths: string[]; note: string };
		mcp?: { mode: "disabled" | "inherit"; note: string };
		context_files?: { mode: "disabled" | "inherit"; note: string };
		/** Present only for a node the definition opted in to ask a human for direction. */
		intervention?: InterventionPolicy;
		/** Present when an Agent decision node opted into structured review findings. */
		structured_review?: true;
	}
	| {
		kind: "command";
		node_id: string;
		command: string;
		args: string[];
		working_directory: string;
	}
	| {
		kind: "delegate";
		node_id: string;
		harness: "claude" | "codex" | "antigravity";
		permission_posture: "scoped" | "bypass";
		/** Claude only; absent in a frozen definition means `api_key`. */
		auth?: DelegateAuthMode;
		revision: "fresh" | "resume";
		inactivity_s: number;
		model?: string;
		effort?: string;
		unbounded_external_effects?: true;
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
	error?: string | null;
	created_at: string;
	updated_at: string;
	uncertainty?: string[];
	non_release_proof?: { status: "proven" | "not_proven"; reason: string };
	retry_eligibility?: { eligible: boolean; reason: string; replaces_pending_restart?: boolean };
	/** For the attempt holding capacity: whether an operator may clear the hold, what is missing or contradictory, and the exact action. */
	clearance_eligibility?: ClearanceEligibility;
	/** Set once an operator cleared the hold; separate from `settlement`, which keeps what the evidence said about execution. */
	clearance?: ClearanceRecord;
	/** True when a cleared or settled attempt still has a no-PID uncertain checkout hold in the observation registry. */
	kept_checkout_hold?: boolean;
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
		factory_knowledge?: { digest: string; topic_ids: string[] };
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

export interface RestartRecordView {
	restart_id: string;
	from_attempt_id: string;
	from_task_id?: string;
	restart_seq: number;
	max_restarts: number;
	remaining_restarts: number;
	trigger: RestartTrigger;
	reason: string;
	state: RestartState;
	launched_attempt_id: string | null;
	launched_task_id?: string | null;
	created_at: string;
	updated_at: string;
}

export interface PendingRestartView {
	restart_id: string;
	from_attempt_id: string;
	from_task_id?: string;
	restart_seq: number;
	max_restarts: number;
	remaining_restarts: number;
	trigger: RestartTrigger;
	reason: string;
	created_at: string;
	updated_at: string;
}

export interface ReceiptRunView {
	run_number: number;
	attempt_id: string;
	task_id: string;
	request_id: string;
	bound_version: string;
	state: string;
	release_authorized: boolean;
	release_authorized_at: string | null;
	outcome?: string | null;
	created_at: string;
	updated_at: string;
	restart?: {
		restart_id: string;
		restart_seq: number;
		max_restarts: number;
		trigger: RestartTrigger;
		reason: string;
		from_attempt_id: string;
		from_task_id?: string;
	};
	evidence?: "unavailable";
	evidence_error?: string;
	error?: string;
	nodes?: {
		node_id: string;
		state: string;
		summary?: string;
		reason?: string;
		failure?: import("./failure-summary.ts").NodeFailureSummary;
		recorded_error?: { message: string; source: "file" | "launch"; verification: "unconfirmed" };
		command?: { exit_code: number | null; signal: string | null; duration_ms: number };
		evidence_error?: string;
	}[];
}

export interface RestartExhaustedInfo {
	used_restarts: number;
	max_restarts: number;
	trigger: RestartTrigger;
	reason: string;
}

export interface AttentionItem {
	kind: "failed_run" | "uncertain" | "intervention" | "constraint_proposal" | "report_notice" | "pending_restart" | "restart_exhausted" | "restart_skipped";
	notice_kind?: "previous_report_unavailable";
	attempt_id?: string;
	input_id?: string;
	task_id?: string;
	request_id?: string;
	proposal_id?: string;
	request_state?: "awaiting_answer" | "awaiting_consumption" | "uncertain";
	restart_id?: string;
	restart_seq?: number;
	used_restarts?: number;
	max_restarts?: number;
	remaining_restarts?: number;
	trigger?: RestartTrigger;
	skip_action?: "retry" | "receipt";
	stopped?: boolean;
	retry_eligible?: boolean;
	reason: string;
}

export type AttemptSettlement = SettlementObservations & {
	capacity_release: "held" | "released";
	settled_at?: string;
	released_holds?: { factory_held_at: string; checkout_held_at: string };
	restart_unavailable_reason?: string;
	restart_exhausted?: RestartExhaustedInfo;
};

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
	has_pending_restart?: boolean;
	pending_restart?: PendingRestartView;
	restart_called_off?: boolean;
	restarts?: RestartRecordView[];
	runs?: ReceiptRunView[];
	/** Recorded operator outcome, falling back to the last run outcome. */
	outcome?: string;
	outcome_evidence_error?: string;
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

export interface InputOutcomeView {
	input_id: string;
	/** Effective (latest `seq`) outcome record for display; supersedes earlier records. */
	current: StoredInputOutcome;
	/** Total number of append-only outcome rows recorded for this input (including `current`). */
	history_count: number;
	/** Full append-only history ordered by ascending `seq`. */
	history: StoredInputOutcome[];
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
	attention?: AttentionItem[];
	/** Steering-note projection grouped by released run; unavailable history is explicit after session-file deletion. */
	steering_runs?: Array<{ task_id: string; attempt_id: string; run_status: string; steering: SteeringProjection }>;
	/** Human-direction requests (pending, resolved, cancelled or failed) with response and consumption as separate observations. Absent while unmanaged. */
	requests?: DirectionRequestView[];
	/** Request evidence is independent of authority to stop execution or release a proven-safe hold. */
	request_evidence_error?: string;
	/** Learned-constraint proposals (pending, confirmed, rejected, dropped_duplicate). Absent while unmanaged unless damaged/historical. */
	proposals?: ConstraintProposalView[];
	proposal_evidence_error?: string;
	/** Post-settlement human **Outcome records**, kept strictly separate from settlement `disposition`. */
	outcomes?: InputOutcomeView[];
	/** Report-only error when `factory_input_outcomes` is missing or unreadable in a v14+ store. */
	outcome_evidence_error?: string;
	queue: InputReceipt[];
	/** The Restart report saved when the latest settled or cleared run ended, if that run has one. */
	ended_restart_report?: { attempt_id: string; restart_seq: number; max_restarts: number; report_text: string };
	/** Durable stop fence; absent when unmanaged or the control evidence is unreadable. */
	stopped?: boolean;
	/** Active managing process ID when managed; absent when unmanaged. */
	manager_pid?: number | null;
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
	restart?: {
		restart_id: string;
		restart_seq: number;
		max_restarts: number;
		remaining_restarts: number;
		trigger: RestartTrigger;
		reason: string;
		from_attempt_id: string;
		from_task_id?: string;
	};
	retirement_diagnostics?: RetirementDiagnostic[];
};
export type ResumeResult = {
	factory: Factory;
	resumed: true;
	already_managed: boolean;
	retirement_diagnostics?: Array<{ attempt_id: string; task_id: string; reason: string }>;
	restart_skipped?: Array<{ attempt_id: string; input_id: string; task_id: string; reason: string }>;
	constraint_sync_errors?: string[];
};
export type AddFactoryResult = {
	factory: Factory;
	added: true;
	already_managed: boolean;
	already_member: boolean;
	stopped: boolean;
	replaced_manager_incarnation_id?: string;
	retirement_diagnostics?: Array<{ attempt_id: string; task_id: string; reason: string }>;
	restart_skipped?: Array<{ attempt_id: string; input_id: string; task_id: string; reason: string }>;
	constraint_sync_errors?: string[];
};
export type ReleaseFactoryResult = {
	factory: Factory;
	released: true;
	released_at: string;
	released_incarnation_id: string;
	removed_from_daemon: boolean;
	stopped: boolean;
	queued_inputs: number;
	active_hold: boolean;
};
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
export type FactoryBootstrapService = NonReleaseEvidenceReader & Pick<BootstrapService, "prepareDefinition"> & Partial<Pick<BootstrapService, "prepareFromDefinition" | "launchFromDefinition" | "status" | "readPassiveStatus" | "defaultCoordinationPath" | "store" | "cancelFactoryRun" | "advanceFactoryRun" | "releaseFactoryCheckoutHolds" | "closeFactoryRunTerminals" | "checkoutObservationNoPidHoldRunIds" | "recoverFactoryNodeHold" | "settlementObservations" | "retryFactoryDelivery" | "directionObservation" | "directionRouting" | "directionExhaustions">>;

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

const OUTCOME_KIND_CHECK_SQL = INPUT_OUTCOME_KINDS.map(kind => `'${kind}'`).join(", ");
const RESTART_TRIGGER_CHECK_SQL = RESTART_TRIGGERS.map(trigger => `'${trigger}'`).join(", ");
const RESTART_STATE_CHECK_SQL = RESTART_STATES.map(state => `'${state}'`).join(", ");

/**
 * Append-only post-settlement human outcome table (SQLite schema v14).
 * Written only through the human-only `/factory outcome` workflow (`factory/outcomes.ts`).
 */
export const FACTORY_INPUT_OUTCOMES_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_input_outcomes (
		outcome_id TEXT PRIMARY KEY NOT NULL,
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		input_id TEXT NOT NULL REFERENCES factory_inputs(input_id),
		outcome TEXT NOT NULL CHECK (outcome IN (${OUTCOME_KIND_CHECK_SQL})),
		note TEXT,
		recorded_at TEXT NOT NULL,
		recorded_by TEXT NOT NULL,
		seq INTEGER NOT NULL CHECK (seq >= 1),
		record_digest TEXT NOT NULL,
		UNIQUE (factory_id, input_id, seq)
	) STRICT;
	CREATE INDEX IF NOT EXISTS factory_input_outcomes_by_input
		ON factory_input_outcomes (factory_id, input_id, seq);
`;

/**
 * Durable **Restart** records (SQLite schema v15).
 * Written inside the same transaction that settles a failed or blocked run (as `pending`),
 * and transitioned to `launched` inside the reservation transaction of the restarted run.
 */
const FACTORY_RESTARTS_BODY_SQL = `
		restart_id TEXT PRIMARY KEY NOT NULL,
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		input_id TEXT NOT NULL REFERENCES factory_inputs(input_id),
		from_attempt_id TEXT NOT NULL UNIQUE REFERENCES factory_attempts(attempt_id),
		restart_seq INTEGER NOT NULL CHECK (restart_seq >= ${RESTART_MIN_LIMIT} AND restart_seq <= ${RESTART_MAX_LIMIT}),
		max_restarts INTEGER NOT NULL CHECK (max_restarts >= ${RESTART_MIN_LIMIT} AND max_restarts <= ${RESTART_MAX_LIMIT}),
		trigger TEXT NOT NULL CHECK (trigger IN (${RESTART_TRIGGER_CHECK_SQL})),
		reason TEXT NOT NULL,
		state TEXT NOT NULL CHECK (state IN (${RESTART_STATE_CHECK_SQL})),
		launched_attempt_id TEXT UNIQUE REFERENCES factory_attempts(attempt_id),
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		record_digest TEXT NOT NULL,
		UNIQUE (factory_id, input_id, restart_seq)`;

const FACTORY_RESTARTS_INDEXES_SQL = `
	CREATE INDEX IF NOT EXISTS factory_restarts_by_input
		ON factory_restarts (factory_id, input_id, restart_seq);
	CREATE UNIQUE INDEX IF NOT EXISTS factory_restarts_one_pending_per_input
		ON factory_restarts (factory_id, input_id) WHERE state = 'pending';`;

export const FACTORY_RESTARTS_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_restarts (${FACTORY_RESTARTS_BODY_SQL}
	) STRICT;
${FACTORY_RESTARTS_INDEXES_SQL}
`;

/**
 * Additive durable storage for scrubbed, size-bounded previous-run reports captured at settlement
 * time for automatic **Restart** runs. Kept additive (no `user_version` bump) like
 * `factory_run_indexes`: never created on read-only paths, created inside the settlement write
 * transaction when recording a pending restart.
 *
 * `restart_id` intentionally omits a SQL foreign key to `factory_restarts`: both rows are inserted
 * in the same settlement transaction, nothing deletes restart rows, and `restartReportFromStored`
 * cross-checks `restart_id`, `factory_id`, `input_id`, and `from_attempt_id`. Omitting the FK keeps
 * corruption tests that drop `factory_restarts` failing cleanly with `MISSING_RESTART_TABLE_ERROR`.
 */
export const FACTORY_RESTART_REPORTS_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_restart_reports (
		restart_id TEXT PRIMARY KEY NOT NULL,
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		input_id TEXT NOT NULL REFERENCES factory_inputs(input_id),
		from_attempt_id TEXT NOT NULL REFERENCES factory_attempts(attempt_id),
		from_task_id TEXT NOT NULL,
		report_text TEXT NOT NULL,
		report_digest TEXT NOT NULL,
		truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
		created_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const FACTORY_DAEMON_MEMBERS_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_daemon_members (
		factory_id TEXT PRIMARY KEY NOT NULL REFERENCES factories(factory_id),
		added_at TEXT NOT NULL,
		record_digest TEXT NOT NULL
	) STRICT;
`;

export const FACTORY_MANAGER_RELEASES_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_manager_releases (
		factory_id TEXT NOT NULL REFERENCES factories(factory_id),
		manager_digest TEXT NOT NULL,
		incarnation_id TEXT NOT NULL,
		released_at TEXT NOT NULL,
		pi_session_id TEXT,
		pi_session_file TEXT,
		pid INTEGER NOT NULL,
		record_digest TEXT NOT NULL,
		PRIMARY KEY (factory_id, manager_digest)
	) STRICT;
`;

const FACTORY_APPLY_PUBLICATIONS_TABLE_SQL = `
	CREATE TABLE IF NOT EXISTS factory_apply_publications (
		factory_id TEXT NOT NULL,
		version TEXT NOT NULL,
		version_record_digest TEXT NOT NULL,
		record_digest TEXT NOT NULL,
		PRIMARY KEY (factory_id, version),
		FOREIGN KEY (factory_id, version) REFERENCES factory_versions(factory_id, version)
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

export function validateToken(value: unknown, label: string, maxBytes = 256): string {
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
	const resolved = resolve(path);
	assertNoSymlinkComponents(resolved);
	let existingAncestor = resolved;
	while (!existsSync(existingAncestor)) {
		const parent = dirname(existingAncestor);
		if (parent === existingAncestor) throw new Error(`Cannot find an existing parent for factory state directory ${path}`);
		existingAncestor = parent;
	}
	mkdirSync(resolved, { recursive: true, mode: 0o700 });
	// Sync every newly created directory plus its immediate pre-existing ancestor once,
	// without walking up to `/` (which fails on 0711/read-only parent mounts).
	for (let current = resolved; ; current = dirname(current)) {
		syncDirectory(current);
		if (current === existingAncestor) break;
		const parent = dirname(current);
		if (parent === current) break;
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
		if (agent.node.kind === "delegate" || ("kind" in agent && agent.kind === "delegate")) {
			const cfg = agent.node.delegate!;
			const auth = resolveDelegateAuth(cfg);
			out[agent.node.node_id] = {
				kind: "delegate",
				node_id: agent.node.node_id,
				harness: cfg.harness,
				permission_posture: cfg.permission_posture,
				...(auth ? { auth } : {}),
				revision: cfg.revision,
				inactivity_s: cfg.inactivity_s,
				...(cfg.model !== undefined ? { model: cfg.model } : {}),
				...(cfg.effort !== undefined ? { effort: cfg.effort } : {}),
				...(cfg.permission_posture === "bypass" ? { unbounded_external_effects: true as const } : {}),
			};
			continue;
		}
		const agentEntry = agent as Exclude<(typeof definition.agents)[number], { kind: "command" | "delegate" }>;
		const extMode = agentEntry.extensions?.mode ?? "inherit_with_additions";
		const extNote = extMode === "isolated"
			? "Isolated (--no-extensions); loads only Coms, worker, and declared and common additions; extension contents are not snapshotted"
			: "Inherits live Pi extensions plus declared and common additions; extension contents are not snapshotted";
		const mcpPolicy = (agentEntry as { mcp?: { mode: "disabled" | "inherit" } }).mcp;
		const contextFilesMode = agentEntry.context_files?.mode;
		out[agentEntry.node.node_id] = {
			node_id: agentEntry.node.node_id,
			persona_name: agentEntry.persona_name,
			model: agentEntry.model,
			thinking: agentEntry.thinking,
			...(agentEntry.model_ladder ? { model_ladder: agentEntry.model_ladder.map(rung => ({ ...rung })) } : {}),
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
			...(agentEntry.decision?.structured_review ? { structured_review: true as const } : {}),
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

export { FACTORY_STORAGE_VERSION };
export type SchemaVer = 0 | 1 | 2 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | typeof FACTORY_STORAGE_VERSION;
export function schemaVersion(db: DatabaseSync): SchemaVer {
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (version === 3) {
		throw new Error("Unsupported path-only factory launch schema version 3 without physical checkout identity; refusing unsafe rekeying or clearance");
	}
	if (version !== 0 && version !== 1 && version !== 2 && version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13 && version !== 14 && version !== 15 && version !== 16 && version !== 17 && version !== 18 && version !== 19 && version !== FACTORY_STORAGE_VERSION) throw new Error(`Unsupported factory storage version ${version}`);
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
	if (version >= 14 && !hasTable(db, "factory_input_outcomes")) {
		throw new Error(MISSING_OUTCOME_TABLE_ERROR);
	}
	if (version >= 15 && !hasTable(db, "factory_restarts")) {
		throw new Error(MISSING_RESTART_TABLE_ERROR);
	}
	if (version >= 18 && !hasTable(db, "factory_daemon_members")) {
		throw new Error(MISSING_DAEMON_MEMBERS_TABLE_ERROR);
	}
	if (version >= 19 && !hasTable(db, "factory_manager_releases")) {
		throw new Error(MISSING_MANAGER_RELEASES_TABLE_ERROR);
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
		const existingFactories = db.prepare("SELECT factory_id, name, definition, digest FROM factories").all().map(decodeStoredFactoryRow);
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

function migrateRestartsTableToV17(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE factory_restarts_v17 (${FACTORY_RESTARTS_BODY_SQL}
		) STRICT;
		INSERT INTO factory_restarts_v17 (
			restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts,
			trigger, reason, state, launched_attempt_id, created_at, updated_at, record_digest
		) SELECT
			restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts,
			trigger, reason, state, launched_attempt_id, created_at, updated_at, record_digest
		FROM factory_restarts;
		DROP TABLE factory_restarts;
		ALTER TABLE factory_restarts_v17 RENAME TO factory_restarts;
${FACTORY_RESTARTS_INDEXES_SQL}
		PRAGMA user_version = 17;
	`);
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
	if (schemaVersion(db) === 13) db.exec(`${FACTORY_INPUT_OUTCOMES_TABLE_SQL}\nPRAGMA user_version = 14;`);
	if (schemaVersion(db) === 14) db.exec(`${FACTORY_RESTARTS_TABLE_SQL}\nPRAGMA user_version = 17;`);
	if (schemaVersion(db) === 15 || schemaVersion(db) === 16) migrateRestartsTableToV17(db);
	if (schemaVersion(db) === 17) db.exec(`${FACTORY_DAEMON_MEMBERS_TABLE_SQL}\nPRAGMA user_version = 18;`);
	if (schemaVersion(db) === 18) db.exec(`${FACTORY_MANAGER_RELEASES_TABLE_SQL}\nPRAGMA user_version = 19;`);
	if (schemaVersion(db) === 19) db.exec(`${FACTORY_APPLY_PUBLICATIONS_TABLE_SQL}\nPRAGMA user_version = ${FACTORY_STORAGE_VERSION};`);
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
		const existingFactories = db.prepare("SELECT factory_id, name, definition, digest FROM factories").all().map(decodeStoredFactoryRow);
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
	).all(factoryRow.factory_id).map(decodeStoredFactoryVersionRow);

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
		).all(factoryRow.factory_id).map(decodeStoredFactoryVersionRow);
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
export function assertLaunchStorageSchema(db: DatabaseSync, gate: string): 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | typeof FACTORY_STORAGE_VERSION {
	const version = schemaVersion(db);
	if (version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13 && version !== 14 && version !== 15 && version !== 16 && version !== 17 && version !== 18 && version !== 19 && version !== FACTORY_STORAGE_VERSION) throw new Error(`Factory storage version mismatch at ${gate}`);
	return version;
}

export function verifyBoundVersionAtGate(
	db: DatabaseSync,
	schemaVer: 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | typeof FACTORY_STORAGE_VERSION,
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

export function decodeStoredRestartRow(value: unknown): StoredRestart {
	const row = databaseRow(value);
	return {
		restart_id: textColumn(row, "restart_id"),
		factory_id: textColumn(row, "factory_id"),
		input_id: textColumn(row, "input_id"),
		from_attempt_id: textColumn(row, "from_attempt_id"),
		restart_seq: integerColumn(row, "restart_seq"),
		max_restarts: integerColumn(row, "max_restarts"),
		trigger: textColumn(row, "trigger") as StoredRestart["trigger"],
		reason: textColumn(row, "reason"),
		state: textColumn(row, "state") as StoredRestart["state"],
		launched_attempt_id: nullableTextColumn(row, "launched_attempt_id"),
		created_at: textColumn(row, "created_at"),
		updated_at: textColumn(row, "updated_at"),
		record_digest: textColumn(row, "record_digest"),
	};
}

export function remainingRestartsFor(
	row: Pick<StoredRestart, "state" | "restart_seq" | "max_restarts">,
	options?: { replaced?: boolean },
): number {
	if (row.state === "discarded") {
		return options?.replaced ? Math.max(0, row.max_restarts - row.restart_seq) : 0;
	}
	if (row.state === "pending") return Math.max(0, row.max_restarts - row.restart_seq + 1);
	return Math.max(0, row.max_restarts - row.restart_seq);
}

/** True when a discarded restart row was superseded by a later restart or a newer attempt (e.g., manual retry). */
export function isReplacedDiscardedRestart(
	row: Pick<StoredRestart, "state" | "restart_seq" | "from_attempt_id">,
	allInputRestarts: readonly Pick<StoredRestart, "restart_seq">[],
	latestAttemptId?: string,
): boolean {
	return row.state === "discarded" && (
		allInputRestarts.some(other => other.restart_seq > row.restart_seq)
		|| (latestAttemptId !== undefined && row.from_attempt_id !== latestAttemptId)
	);
}

export interface ClassifiedRestartRows {
	pendingRestartInputIds: Set<string>;
	pendingRestartByInput: Map<string, StoredRestart>;
	pendingNonReleaseRestartByInput: Map<string, StoredRestart>;
	pendingRestartFromAttemptIds: Set<string>;
	discardedRestartFromAttemptsByInput: Map<string, Set<string>>;
	discardedNonReleaseAttemptIds: Set<string>;
	restartedLinks: Map<string, string>;
}

export function classifyRestartRows(restartRows: readonly StoredRestart[]): ClassifiedRestartRows {
	const pendingRestartInputIds = new Set<string>();
	const pendingRestartByInput = new Map<string, StoredRestart>();
	const pendingNonReleaseRestartByInput = new Map<string, StoredRestart>();
	const pendingRestartFromAttemptIds = new Set<string>();
	const discardedRestartFromAttemptsByInput = new Map<string, Set<string>>();
	const discardedNonReleaseAttemptIds = new Set<string>();
	const restartedLinks = new Map<string, string>();
	for (const r of restartRows) {
		if (r.state === "pending") {
			pendingRestartInputIds.add(r.input_id);
			pendingRestartByInput.set(r.input_id, r);
			pendingRestartFromAttemptIds.add(r.from_attempt_id);
			if (r.trigger === "launch_not_released") {
				pendingNonReleaseRestartByInput.set(r.input_id, r);
			}
		} else if (r.state === "launched" && r.launched_attempt_id) {
			restartedLinks.set(r.from_attempt_id, r.launched_attempt_id);
		} else if (r.state === "discarded") {
			let sources = discardedRestartFromAttemptsByInput.get(r.input_id);
			if (!sources) {
				sources = new Set<string>();
				discardedRestartFromAttemptsByInput.set(r.input_id, sources);
			}
			sources.add(r.from_attempt_id);
			if (r.trigger === "launch_not_released") {
				discardedNonReleaseAttemptIds.add(r.from_attempt_id);
			}
		}
	}
	return {
		pendingRestartInputIds,
		pendingRestartByInput,
		pendingNonReleaseRestartByInput,
		pendingRestartFromAttemptIds,
		discardedRestartFromAttemptsByInput,
		discardedNonReleaseAttemptIds,
		restartedLinks,
	};
}

export function toPendingRestartView(row: StoredRestart, taskIdByAttempt?: ReadonlyMap<string, string>): PendingRestartView {
	const fromTaskId = taskIdByAttempt?.get(row.from_attempt_id);
	return {
		restart_id: row.restart_id,
		from_attempt_id: row.from_attempt_id,
		...(fromTaskId ? { from_task_id: fromTaskId } : {}),
		restart_seq: row.restart_seq,
		max_restarts: row.max_restarts,
		remaining_restarts: remainingRestartsFor(row),
		trigger: row.trigger,
		reason: row.reason,
		created_at: row.created_at,
		updated_at: row.updated_at,
	};
}

export function toRestartRecordView(
	row: StoredRestart,
	taskIdByAttempt?: ReadonlyMap<string, string>,
	options?: { replaced?: boolean },
): RestartRecordView {
	const fromTaskId = taskIdByAttempt?.get(row.from_attempt_id);
	const launchedTaskId = row.launched_attempt_id ? (taskIdByAttempt?.get(row.launched_attempt_id) ?? null) : null;
	return {
		restart_id: row.restart_id,
		from_attempt_id: row.from_attempt_id,
		...(fromTaskId ? { from_task_id: fromTaskId } : {}),
		restart_seq: row.restart_seq,
		max_restarts: row.max_restarts,
		remaining_restarts: remainingRestartsFor(row, options),
		trigger: row.trigger,
		reason: row.reason,
		state: row.state,
		launched_attempt_id: row.launched_attempt_id,
		launched_task_id: launchedTaskId,
		created_at: row.created_at,
		updated_at: row.updated_at,
	};
}

export function selectRestartRows(db: DatabaseSync, factoryId: string, version: SchemaVer): StoredRestart[] {
	if (version < 15) return [];
	if (!hasTable(db, "factory_restarts")) throw new Error(MISSING_RESTART_TABLE_ERROR);
	const rows = db.prepare(
		`SELECT restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts, trigger, reason,
			state, launched_attempt_id, created_at, updated_at, record_digest
		FROM factory_restarts WHERE factory_id = ? ORDER BY input_id ASC, restart_seq ASC`,
	).all(factoryId).map(decodeStoredRestartRow);
	return rows.map(validateRestartRow);
}

export function selectRestartRowsForInput(db: DatabaseSync, factoryId: string, inputId: string, version: SchemaVer): StoredRestart[] {
	if (version < 15) return [];
	if (!hasTable(db, "factory_restarts")) throw new Error(MISSING_RESTART_TABLE_ERROR);
	const rows = db.prepare(
		`SELECT restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts, trigger, reason,
			state, launched_attempt_id, created_at, updated_at, record_digest
		FROM factory_restarts WHERE factory_id = ? AND input_id = ? ORDER BY restart_seq ASC`,
	).all(factoryId, inputId).map(decodeStoredRestartRow);
	return rows.map(validateRestartRow);
}

export function selectPendingRestartInputIds(db: DatabaseSync, factoryId: string, version: SchemaVer): Set<string> {
	const ids = new Set<string>();
	for (const row of selectRestartRows(db, factoryId, version)) {
		if (row.state === "pending") ids.add(row.input_id);
	}
	return ids;
}

export function selectPendingRestartForInput(db: DatabaseSync, factoryId: string, inputId: string, version: SchemaVer): StoredRestart | undefined {
	if (version < 15) return undefined;
	if (!hasTable(db, "factory_restarts")) throw new Error(MISSING_RESTART_TABLE_ERROR);
	const raw = db.prepare(
		`SELECT restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts, trigger, reason,
			state, launched_attempt_id, created_at, updated_at, record_digest
		FROM factory_restarts WHERE factory_id = ? AND input_id = ? AND state = 'pending'`,
	).get(factoryId, inputId);
	return raw === undefined ? undefined : validateRestartRow(decodeStoredRestartRow(raw));
}

export function hasPendingRestartForInput(db: DatabaseSync, factoryId: string, inputId: string, version: SchemaVer): boolean {
	return selectPendingRestartForInput(db, factoryId, inputId, version) !== undefined;
}

export function countRestartsForInput(db: DatabaseSync, factoryId: string, inputId: string, version: SchemaVer): number {
	return selectRestartRowsForInput(db, factoryId, inputId, version).length;
}

export function ensureRestartReportsTable(db: DatabaseSync): void {
	db.exec(FACTORY_RESTART_REPORTS_TABLE_SQL);
}

function decodeStoredRestartReportRow(raw: unknown): StoredRestartReport {
	const row = raw as Record<string, unknown>;
	return {
		restart_id: textColumn(row, "restart_id"),
		factory_id: textColumn(row, "factory_id"),
		input_id: textColumn(row, "input_id"),
		from_attempt_id: textColumn(row, "from_attempt_id"),
		from_task_id: textColumn(row, "from_task_id"),
		report_text: textColumn(row, "report_text"),
		report_digest: textColumn(row, "report_digest"),
		truncated: integerColumn(row, "truncated"),
		created_at: textColumn(row, "created_at"),
		record_digest: textColumn(row, "record_digest"),
	};
}

export function selectRestartReportRow(db: DatabaseSync, restartId: string): StoredRestartReport | undefined {
	if (!hasTable(db, "factory_restart_reports")) return undefined;
	const raw = db.prepare(
		`SELECT restart_id, factory_id, input_id, from_attempt_id, from_task_id, report_text, report_digest,
			truncated, created_at, record_digest
		FROM factory_restart_reports WHERE restart_id = ?`,
	).get(restartId);
	return raw === undefined ? undefined : validateRestartReportRow(decodeStoredRestartReportRow(raw));
}

export function restartTriggerLabel(trigger: RestartTrigger): string {
	if (trigger === "run_blocked") return "blocked";
	if (trigger === "launch_not_released") return "launch not released";
	return "failed";
}

export function restartTriggerOutcome(trigger: RestartTrigger): "blocked" | "failed" {
	return trigger === "run_blocked" ? "blocked" : "failed";
}

export function restartReportFromStored(restart: StoredRestart, row: StoredRestartReport): PreviousRunReport {
	if (
		row.restart_id !== restart.restart_id
		|| row.factory_id !== restart.factory_id
		|| row.input_id !== restart.input_id
		|| row.from_attempt_id !== restart.from_attempt_id
	) {
		throw new Error(`Restart report ${row.restart_id} does not match restart record ${restart.restart_id}`);
	}
	return parsePreviousRunReport({
		restart_id: row.restart_id,
		restart_seq: restart.restart_seq,
		max_restarts: restart.max_restarts,
		from_attempt_id: row.from_attempt_id,
		from_task_id: row.from_task_id,
		outcome: restartTriggerOutcome(restart.trigger),
		truncated: row.truncated === 1,
		report_text: row.report_text,
		report_digest: row.report_digest,
	}, "stored previous_run_report");
}

export type RestartReportLookup =
	| { kind: "none" }
	| { kind: "ok"; restart: StoredRestart; report: PreviousRunReport; fromTaskId?: string }
	| { kind: "missing_saved"; restart: StoredRestart; fromTaskId?: string }
	| { kind: "corrupt_saved"; restart: StoredRestart; fromTaskId?: string; reason: string };

/**
 * Look up the restart record (and its validated saved report, if any) associated with either a
 * pending automatic restart or a manual retry of an unreleased restarted launch. Never throws for
 * a corrupt saved report row—callers decide whether to fail closed (automatic restart) or proceed
 * with an explicit unavailable-report notice (human-confirmed manual retry).
 */
export function lookupRestartReportForAttemptLaunch(
	db: DatabaseSync,
	factoryId: string,
	inputId: string,
	version: SchemaVer,
	options: {
		pendingRestart?: StoredRestart;
		retryPriorAttemptId?: string;
		attempts?: ReadonlyArray<{ attempt_id: string; state: string; task_id: string }>;
	},
): RestartReportLookup {
	let restart: StoredRestart | undefined;
	let fromTaskId: string | undefined;
	if (options.pendingRestart && options.pendingRestart.trigger !== "launch_not_released") {
		restart = options.pendingRestart;
		fromTaskId = options.attempts?.find(a => a.attempt_id === restart!.from_attempt_id)?.task_id;
	} else {
		const priorAttemptId = options.pendingRestart?.trigger === "launch_not_released"
			? options.pendingRestart.from_attempt_id
			: options.retryPriorAttemptId;
		if (!priorAttemptId || !options.attempts?.length || version < 15) {
			return { kind: "none" };
		}
		const attempts = options.attempts;
		let lastSettledIdx = -1;
		for (let i = 0; i < attempts.length; i++) {
			if (attempts[i]!.state === "settled") lastSettledIdx = i;
		}
		if (lastSettledIdx < 0) return { kind: "none" };
		const lastSettled = attempts[lastSettledIdx]!;
		const restartRows = selectRestartRows(db, factoryId, version).filter(row => row.input_id === inputId);
		const matched = restartRows.find(row => row.state === "launched" && row.from_attempt_id === lastSettled.attempt_id);
		if (!matched || !matched.launched_attempt_id) return { kind: "none" };
		const launchedIdx = attempts.findIndex(a => a.attempt_id === matched.launched_attempt_id);
		const priorIdx = attempts.findIndex(a => a.attempt_id === priorAttemptId);
		if (launchedIdx <= lastSettledIdx || priorIdx < launchedIdx) return { kind: "none" };
		restart = matched;
		fromTaskId = lastSettled.task_id;
	}
	try {
		const row = selectRestartReportRow(db, restart.restart_id);
		if (!row) {
			return { kind: "missing_saved", restart, ...(fromTaskId ? { fromTaskId } : {}) };
		}
		const report = restartReportFromStored(restart, row);
		if (fromTaskId && report.from_task_id !== fromTaskId) {
			throw new Error(`Restart report ${row.restart_id} task_id does not match attempt ${restart.from_attempt_id}`);
		}
		return { kind: "ok", restart, report, fromTaskId: fromTaskId ?? report.from_task_id };
	} catch (error) {
		return {
			kind: "corrupt_saved",
			restart,
			...(fromTaskId ? { fromTaskId } : {}),
			reason: error instanceof Error ? error.message : String(error),
		};
	}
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

export function wasPublishedByApply(db: DatabaseSync, schema: SchemaVer, factoryId: string, version: string): boolean {
	if (schema < 20) return false;
	const row = db.prepare(
		`SELECT p.version_record_digest, p.record_digest, v.record_digest AS expected_version_digest
		 FROM factory_apply_publications p JOIN factory_versions v USING (factory_id, version)
		 WHERE p.factory_id = ? AND p.version = ?`,
	).get(factoryId, version);
	if (!row) return false;
	const fields = [factoryId, version, row.expected_version_digest];
	if (row.version_record_digest !== row.expected_version_digest || row.record_digest !== digest(JSON.stringify(fields))) {
		throw new Error(`Corruption detected in apply publication provenance for ${version}`);
	}
	return true;
}

export function insertApplyPublication(db: DatabaseSync, version: StoredFactoryVersion): void {
	const fields = [version.factory_id, version.version, version.record_digest] as const;
	db.prepare(
		"INSERT INTO factory_apply_publications (factory_id, version, version_record_digest, record_digest) VALUES (?, ?, ?, ?)",
	).run(...fields, digest(JSON.stringify(fields)));
}

export function selectDaemonMember(db: DatabaseSync, factoryId: string, version: SchemaVer): StoredDaemonMember | undefined {
	if (version < 18) return undefined;
	if (!hasTable(db, "factory_daemon_members")) {
		throw new Error(MISSING_DAEMON_MEMBERS_TABLE_ERROR);
	}
	const row = db.prepare(
		"SELECT factory_id, added_at, record_digest FROM factory_daemon_members WHERE factory_id = ?",
	).get(factoryId) as StoredDaemonMember | undefined;
	return row ? validateDaemonMemberRow(row) : undefined;
}

export function insertDaemonMember(db: DatabaseSync, factoryId: string, addedAt = new Date().toISOString()): StoredDaemonMember {
	const row = buildDaemonMemberRow({ factory_id: factoryId, added_at: addedAt });
	db.prepare(
		"INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)",
	).run(row.factory_id, row.added_at, row.record_digest);
	return row;
}

export function deleteDaemonMember(db: DatabaseSync, factoryId: string): boolean {
	if (!hasTable(db, "factory_daemon_members")) return false;
	const result = db.prepare("DELETE FROM factory_daemon_members WHERE factory_id = ?").run(factoryId);
	return Number(result.changes) > 0;
}

export function selectManagerRelease(
	db: DatabaseSync,
	factoryId: string,
	manager: StoredManager,
	version: SchemaVer,
): StoredManagerRelease | undefined {
	if (version < 19) return undefined;
	if (!hasTable(db, "factory_manager_releases")) {
		throw new Error(MISSING_MANAGER_RELEASES_TABLE_ERROR);
	}
	const raw = db.prepare(
		"SELECT factory_id, manager_digest, incarnation_id, released_at, pi_session_id, pi_session_file, pid, record_digest FROM factory_manager_releases WHERE factory_id = ? AND manager_digest = ?",
	).get(factoryId, manager.record_digest) as Record<string, unknown> | undefined;
	if (!raw) return undefined;
	if (
		typeof raw.factory_id !== "string"
		|| typeof raw.manager_digest !== "string"
		|| typeof raw.incarnation_id !== "string"
		|| typeof raw.released_at !== "string"
		|| (raw.pi_session_id !== null && typeof raw.pi_session_id !== "string")
		|| (raw.pi_session_file !== null && typeof raw.pi_session_file !== "string")
		|| typeof raw.pid !== "number"
		|| typeof raw.record_digest !== "string"
	) {
		throw new Error(`Factory storage corruption detected for ${factoryId}: manager release evidence mismatch`);
	}
	const row = validateManagerReleaseRow({
		factory_id: raw.factory_id,
		manager_digest: raw.manager_digest,
		incarnation_id: raw.incarnation_id,
		released_at: raw.released_at,
		pi_session_id: raw.pi_session_id,
		pi_session_file: raw.pi_session_file,
		pid: raw.pid,
		record_digest: raw.record_digest,
	});
	if (
		row.factory_id !== factoryId
		|| row.manager_digest !== manager.record_digest
		|| row.incarnation_id !== manager.incarnation_id
		|| row.pi_session_id !== manager.pi_session_id
		|| row.pi_session_file !== manager.pi_session_file
		|| row.pid !== manager.pid
	) {
		throw new Error(`Factory storage corruption detected for ${factoryId}: manager release does not match manager record`);
	}
	return row;
}

export function insertManagerRelease(
	db: DatabaseSync,
	manager: StoredManager,
	releasedAt = new Date().toISOString(),
): StoredManagerRelease {
	const row = buildManagerReleaseRow({
		factory_id: manager.factory_id,
		manager_digest: manager.record_digest,
		incarnation_id: manager.incarnation_id,
		released_at: releasedAt,
		pi_session_id: manager.pi_session_id,
		pi_session_file: manager.pi_session_file,
		pid: manager.pid,
	});
	db.prepare(
		"INSERT INTO factory_manager_releases (factory_id, manager_digest, incarnation_id, released_at, pi_session_id, pi_session_file, pid, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	).run(
		row.factory_id,
		row.manager_digest,
		row.incarnation_id,
		row.released_at,
		row.pi_session_id,
		row.pi_session_file,
		row.pid,
		row.record_digest,
	);
	return row;
}

export function nextManagerResumedAt(previousResumedAt?: string): string {
	const now = Date.now();
	const prev = previousResumedAt ? Date.parse(previousResumedAt) : Number.NaN;
	return new Date(Number.isFinite(prev) ? Math.max(now, prev + 1) : now).toISOString();
}

export interface DaemonMemberReadResult {
	members: StoredDaemonMember[];
	corrupt: Array<{ factory_id?: string; error: string }>;
}

export function selectDaemonMembers(db: DatabaseSync, version: SchemaVer): DaemonMemberReadResult {
	if (version < 18) return { members: [], corrupt: [] };
	if (!hasTable(db, "factory_daemon_members")) {
		throw new Error(MISSING_DAEMON_MEMBERS_TABLE_ERROR);
	}
	const rows = db.prepare(
		"SELECT factory_id, added_at, record_digest FROM factory_daemon_members ORDER BY added_at ASC, factory_id ASC",
	).all() as Array<Record<string, unknown>>;
	const members: StoredDaemonMember[] = [];
	const corrupt: Array<{ factory_id?: string; error: string }> = [];
	for (const row of rows) {
		try {
			if (typeof row.factory_id !== "string" || typeof row.added_at !== "string" || typeof row.record_digest !== "string") {
				throw new Error(`Factory storage corruption detected for ${typeof row.factory_id === "string" ? row.factory_id : "(unknown)"}: daemon membership evidence mismatch`);
			}
			members.push(validateDaemonMemberRow({
				factory_id: row.factory_id,
				added_at: row.added_at,
				record_digest: row.record_digest,
			}));
		} catch (error) {
			corrupt.push({
				...(typeof row.factory_id === "string" && row.factory_id.length > 0 ? { factory_id: row.factory_id } : {}),
				error: errorMessage(error),
			});
		}
	}
	return { members, corrupt };
}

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

/** Verify factory mutability, established state + manager row digest, and caller authority inside a transaction. */
export function requireVerifiedManager(
	db: DatabaseSync,
	factoryId: string,
	authority: AuthorityRecord,
	options: {
		assertAuthority?: () => void;
		errorMessage?: string;
		unmanagedError?: (factoryRow: StoredFactory) => Error;
	} = {},
): { factoryRow: StoredFactory; version: SchemaVer; state: StoredState; manager: StoredManager } {
	const { factoryRow, version } = assertFactoryMutable(db, factoryId);
	if (version < 2) {
		throw options.unmanagedError ? options.unmanagedError(factoryRow) : new Error(options.errorMessage ?? unmanagedFactoryError(factoryRow).message);
	}
	const { state, manager } = verifyEstablishedState(
		factoryRow,
		selectState(db, factoryId),
		selectManager(db, factoryId),
		hasAcceptedInputs(db, factoryId),
	);
	if (manager && selectManagerRelease(db, factoryId, manager, version)) {
		throw options.unmanagedError ? options.unmanagedError(factoryRow) : new Error(options.errorMessage ?? unmanagedFactoryError(factoryRow).message);
	}
	const matches = Boolean(
		manager
		&& !authority.revoked
		&& manager.incarnation_id === authority.incarnation_id
		&& manager.authority_digest === authority.secret_digest
		&& manager.pi_session_id === authority.pi_session_id
		&& manager.pi_session_file === authority.pi_session_file
		&& manager.pid === authority.pid,
	);
	if (!matches || !manager) {
		throw new Error(options.errorMessage ?? `Operation requires the current managing session authority for "${factoryRow.name}" (${factoryRow.factory_id})`);
	}
	options.assertAuthority?.();
	return { factoryRow, version, state, manager };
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

function isHotJournalError(error: unknown): boolean {
	const cause = (error as { cause?: { errcode?: number } })?.cause;
	return (error as { errcode?: number })?.errcode === 776 || cause?.errcode === 776;
}

/**
 * Open a passive read transaction for daemon startup takeover. Forces a header read
 * so SQLite surfaces SQLITE_READONLY_ROLLBACK (776) on a hot journal, closes the
 * passive handle, and falls back to openWritableDb with query_only=ON only for 776.
 */
export function openDaemonMemberReadTransaction(dbPath: string): DatabaseSync | undefined {
	if (!databaseExists(dbPath)) return undefined;
	let passiveDb: DatabaseSync | undefined;
	try {
		passiveDb = openPassiveReadTransaction(dbPath);
		// BEGIN is deferred; force SQLite to read the database header so a hot journal surfaces as errcode 776.
		passiveDb.prepare("PRAGMA user_version").get();
		return passiveDb;
	} catch (error) {
		if (passiveDb) {
			try { passiveDb.close(); } catch { /* best-effort close before fallback */ }
			passiveDb = undefined;
		}
		if (!isHotJournalError(error)) throw error;
		const recoveryDb = openWritableDb(dbPath, false);
		if (!recoveryDb) return undefined;
		try {
			recoveryDb.exec("PRAGMA query_only = ON; BEGIN");
			return recoveryDb;
		} catch (recoveryError) {
			try { recoveryDb.close(); } catch { /* ignore */ }
			throw recoveryError;
		}
	}
}

export function openPassiveReadTransaction(
	dbPath: string,
	options: { coordPath?: string; busyTimeoutMs?: number } = {},
): DatabaseSync {
	const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
	if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
		throw new Error("Invalid busy_timeout_ms");
	}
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
	assertNoSymlinkComponents(mainPath);
	assertNoSymlinkComponents(coordPath);
	if (!databaseExists(mainPath)) throw new Error("Factory database is missing");
	const db = new DatabaseSync(mainPath);
	const hasCoord = databaseExists(coordPath);
	try {
		// ATTACH itself reads the coordination database and can encounter a concurrent commit.
		db.exec("PRAGMA busy_timeout = 5000");
		if (db.prepare("PRAGMA main.journal_mode").get()?.journal_mode !== "delete") {
			throw new Error("Factory storage requires SQLite DELETE journal mode");
		}
		db.exec("PRAGMA query_only = ON");
		if (hasCoord) {
			if (!databaseExists(coordPath)) {
				db.exec("BEGIN");
				return { db, hasCoord: false };
			}
			db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
			if (db.prepare("PRAGMA coord.journal_mode").get()?.journal_mode !== "delete") {
				throw new Error("Factory coordination storage requires SQLite DELETE journal mode");
			}
		}
		db.exec("BEGIN");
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
	if (!databaseExists(mainPath)) {
		throw new Error("Factory database is missing");
	}
	if (!databaseExists(coordPath)) {
		const existingAnchor = readAnchorFile(coordPath);
		if (existingAnchor?.state === "committed") {
			throw new Error("Factory coordination database is missing despite prior initialization continuity anchor");
		}
		if (!allowMissingCoordInit) {
			throw new Error("Factory coordination database is missing");
		}
		createDurableDirectory(dirname(coordPath));
		try { closeSync(openSync(coordPath, "wx", 0o600)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !databaseExists(coordPath)) throw error; }
		syncDirectory(dirname(coordPath));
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
	assertNoSymlinkComponents(coordPath);
	const hasCoord = databaseExists(coordPath);
	const db = openWritableDb(mainPath, false);
	if (!db) throw new Error(`Factory not found: ${missingFactoryId}`);
	if (hasCoord) {
		try {
			db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
			db.exec("PRAGMA coord.synchronous = EXTRA");
			if (db.prepare("PRAGMA coord.journal_mode").get()?.journal_mode !== "delete") {
				throw new Error("Factory coordination storage requires SQLite DELETE journal mode");
			}
			if (db.prepare("PRAGMA coord.synchronous").get()?.synchronous !== 3) {
				throw new Error("Factory coordination storage requires SQLite synchronous=EXTRA");
			}
		} catch (error) {
			db.close();
			throw error;
		}
	}
	return { db, hasCoord };
}

export function attachPassiveCoordInTransaction(db: DatabaseSync, coordPath: string): { mainVersion: SchemaVer; coordVersion: number } {
	db.exec("PRAGMA busy_timeout = 5000");
	db.prepare("ATTACH DATABASE ? AS coord").run(coordPath);
	db.exec("PRAGMA query_only = ON; BEGIN");
	return {
		mainVersion: schemaVersion(db),
		coordVersion: Number(db.prepare("PRAGMA coord.user_version").get()?.user_version),
	};
}

export function withAttachedCoordOnOpenDb<T>(db: DatabaseSync, coordPath: string, fn: (canonicalCoord: string) => T): T {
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
		return fn(realpathSync(coordPath));
	} finally { try { db.exec("DETACH DATABASE coord"); } catch { /* no attachment after a failed attach */ } }
}

export function selectAttemptRowsWithTokens(db: DatabaseSync, factoryId: string): {
	rows: StoredAttempt[];
	tokenDigests: Map<string, string | null>;
	nonceDigests: Map<string, string | null>;
	checkoutKeys: Map<string, string>;
} {
	const rows = db.prepare(
		`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
			release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
		FROM factory_attempts WHERE factory_id = ? ORDER BY created_at ASC, rowid ASC`,
	).all(factoryId).map(decodeStoredAttemptRow);
	const tokenDigests = new Map<string, string | null>();
	const nonceDigests = new Map<string, string | null>();
	const checkoutKeys = new Map<string, string>();
	for (const row of rows) {
		const validated = validateAttemptRow(row);
		tokenDigests.set(validated.attempt_id, validated.release_token_digest);
		nonceDigests.set(validated.attempt_id, validated.release_nonce_digest);
		checkoutKeys.set(validated.attempt_id, validated.checkout_key);
	}
	return { rows, tokenDigests, nonceDigests, checkoutKeys };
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
		for (const row of byPathStmt.all(p).map(decodeStoredCheckoutHoldRow)) {
			const verified = verifyCheckoutHoldRow(row);
			byPath.set(verified.canonical_checkout, verified);
		}
	}
	for (const k of new Set(keys)) {
		for (const row of byKeyStmt.all(k).map(decodeStoredCheckoutHoldRow)) {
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
	).all(factoryId, factoryDbPath).map(decodeStoredCheckoutHoldRow);
	return rows.map(verifyCheckoutHoldRow);
}

export function selectManagedRunsForFactory(db: DatabaseSync, factoryId: string, factoryDbPath: string): StoredManagedRun[] {
	const rows = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE factory_id = ? AND factory_db_path = ?`,
	).all(factoryId, factoryDbPath).map(decodeStoredManagedRunRow);
	return rows.map(verifyManagedRunRow);
}

export function selectManagedRunsForCheckout(db: DatabaseSync, canonicalCheckout: string): StoredManagedRun[] {
	const rows = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE canonical_checkout = ? ORDER BY created_at ASC, rowid ASC`,
	).all(canonicalCheckout).map(decodeStoredManagedRunRow);
	return rows.map(verifyManagedRunRow);
}

export function selectManagedRunsForCheckoutKey(db: DatabaseSync, checkoutKey: string): StoredManagedRun[] {
	const rows = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE checkout_key = ? ORDER BY created_at ASC, rowid ASC`,
	).all(checkoutKey).map(decodeStoredManagedRunRow);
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
