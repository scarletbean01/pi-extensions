import { createHash } from "node:crypto";

export type InputDisposition = "queued" | "launching" | "running" | "blocked" | "retryable" | "settled" | "cleared" | "discarded";
export const QUEUED_DISPOSITIONS = new Set<string>(["queued", "blocked", "retryable"]);
export const VALID_DISPOSITIONS = new Set<string>(["queued", "launching", "running", "blocked", "retryable", "settled", "cleared", "discarded"]);
const FINAL_DISPOSITIONS = new Set<string>(["settled", "cleared", "discarded"]);

export interface InputFinalityRef {
	disposition: string;
	has_pending_restart?: boolean;
}

/**
 * Whether a **Factory input** is finished and retired from launch eligibility.
 * Single source of truth for input finality: a `settled` input with a pending
 * **Restart** is not final until that restart runs and resolves.
 */
export function isInputFinal(input: InputFinalityRef): boolean {
	if (input.disposition === "settled" && input.has_pending_restart) return false;
	return FINAL_DISPOSITIONS.has(input.disposition);
}

/**
 * Whether a **Factory input** may accept a post-settlement **Outcome record**
 * and count toward outcome coverage ("N settled, M with outcome").
 */
export function isInputOutcomeEligible(input: InputFinalityRef): boolean {
	return isInputFinal(input) && input.disposition !== "discarded";
}

/**
 * Whether a **Factory input** is in a queued-family waiting state for head
 * selection, queue occupancy, or FIFO ordering checks.
 */
export function isInputQueued(input: InputFinalityRef): boolean {
	return QUEUED_DISPOSITIONS.has(input.disposition)
		|| (input.disposition === "settled" && !isInputFinal(input));
}
export const VALID_HOLD_STATES = new Set<string>(["reserved", "released", "failed_before_release"]);
export const CHECKOUT_KEY_PATTERN = /^dev:\d+:ino:\d+$/;
export const VERSION_PATTERN = /^v([1-9]\d*)$/;
export const MISSING_DELETION_TABLE_ERROR = "Factory deletion table is missing; restore the original evidence";
export const MISSING_OUTCOME_TABLE_ERROR = "Factory input outcome table is missing; restore the original evidence";
export const MISSING_RESTART_TABLE_ERROR = "Factory restart table is missing; restore the original evidence";
export const MISSING_DAEMON_MEMBERS_TABLE_ERROR = "Factory daemon membership table is missing; restore the original evidence";
export const MISSING_MANAGER_RELEASES_TABLE_ERROR = "Factory manager release table is missing; restore the original evidence";
export const RESTART_MIN_LIMIT = 1;
export const RESTART_MAX_LIMIT = 3;
export const RESTART_TRIGGERS = ["run_failed", "run_blocked", "launch_not_released"] as const;
export type RestartTrigger = (typeof RESTART_TRIGGERS)[number];
export const RESTART_STATES = ["pending", "launched", "discarded"] as const;
export type RestartState = (typeof RESTART_STATES)[number];
const VALID_RESTART_TRIGGERS = new Set<string>(RESTART_TRIGGERS);
const VALID_RESTART_STATES = new Set<string>(RESTART_STATES);
/**
 * Current factory SQLite storage version (v19): adds `factory_manager_releases` so a
 * live manager (such as the **Factory daemon** on `pi-factory remove`) can durably
 * release management while preserving state, queued inputs, attempts, holds, and stop
 * fences.
 * v14 through v18 stores remain readable without migration on read-only paths and
 * migrate forward to v19 on the first explicit write.
 */
export const FACTORY_STORAGE_VERSION = 19 as const;
export const INPUT_OUTCOME_KINDS = ["merged", "reverted", "abandoned", "escaped-defect"] as const;
export type InputOutcomeKind = (typeof INPUT_OUTCOME_KINDS)[number];

export function parseVersionToken(value: unknown, label = "version"): { version: string; version_num: number } {
	if (typeof value !== "string") {
		throw new Error(`${label} must be a version token like "v1"`);
	}
	const match = VERSION_PATTERN.exec(value);
	if (!match) {
		throw new Error(`${label} must be a version token like "v1" (got ${JSON.stringify(value)})`);
	}
	const version_num = Number(match[1]);
	if (!Number.isSafeInteger(version_num) || version_num < 1) {
		throw new Error(`${label} has an invalid version number`);
	}
	return { version: value, version_num };
}

export function validateCheckoutKey(value: unknown, label = "checkout_key"): string {
	if (typeof value !== "string" || !CHECKOUT_KEY_PATTERN.test(value)) {
		throw new Error(`${label} must be a valid physical checkout identity (dev:<n>:ino:<n>)`);
	}
	return value;
}

export interface StoredFactory {
	factory_id: string;
	name: string;
	definition: string;
	digest: string;
}

export interface StoredFactoryVersion {
	factory_id: string;
	version: string;
	version_num: number;
	definition: string;
	digest: string;
	restored_from_version: string | null;
	created_at: string;
	record_digest: string;
}

export interface StoredFactoryPointer {
	factory_id: string;
	current_version: string;
	current_version_num: number;
	definition_digest: string;
	updated_at: string;
	record_digest: string;
}

export interface StoredManager {
	factory_id: string;
	incarnation_id: string;
	authority_digest: string;
	pi_session_id: string | null;
	pi_session_file: string | null;
	pid: number;
	resumed_at: string;
	record_digest: string;
}

export interface StoredInput {
	input_id: string;
	factory_id: string;
	reference: string;
	queue_position: number;
	bound_version: string;
	disposition: string;
	brief: string;
	brief_bytes: number;
	brief_digest: string;
	accepted_at: string;
	record_digest: string;
}

export interface StoredState {
	factory_id: string;
	established: number;
	last_input_position: number;
	record_digest: string;
}

export interface StoredAttempt {
	attempt_id: string;
	factory_id: string;
	input_id: string;
	bound_version: string;
	request_id: string;
	task_id: string;
	canonical_checkout: string;
	checkout_key: string;
	state: string;
	release_authorized: number;
	release_authorized_at: string | null;
	release_token_digest: string | null;
	release_nonce_digest: string | null;
	error: string | null;
	created_at: string;
	updated_at: string;
	record_digest: string;
}

export interface StoredFactoryHold {
	factory_id: string;
	attempt_id: string;
	input_id: string;
	request_id: string;
	task_id: string;
	state: string;
	held_at: string;
	updated_at: string;
	record_digest: string;
}

export interface StoredCheckoutHold {
	canonical_checkout: string;
	checkout_key: string;
	factory_id: string;
	factory_name: string;
	factory_db_path: string;
	attempt_id: string;
	input_id: string;
	request_id: string;
	task_id: string;
	state: string;
	held_at: string;
	updated_at: string;
	record_digest: string;
}

export interface StoredManagedRun {
	task_id: string;
	request_id_digest: string;
	factory_id: string;
	factory_name: string;
	factory_db_path: string;
	input_id: string;
	attempt_id: string;
	canonical_checkout: string;
	checkout_key: string;
	created_at: string;
	record_digest: string;
}

export interface StoredFactoryDeletion {
	factory_id: string;
	deleted_at: string;
	incarnation_id: string;
	pi_session_id: string | null;
	pi_session_file: string | null;
	pid: number;
	record_digest: string;
}

export interface StoredInputOutcome {
	outcome_id: string;
	factory_id: string;
	input_id: string;
	outcome: InputOutcomeKind;
	note: string | null;
	recorded_at: string;
	recorded_by: string;
	seq: number;
	record_digest: string;
}

export interface StoredRestart {
	restart_id: string;
	factory_id: string;
	input_id: string;
	from_attempt_id: string;
	restart_seq: number;
	max_restarts: number;
	trigger: RestartTrigger;
	reason: string;
	state: RestartState;
	launched_attempt_id: string | null;
	created_at: string;
	updated_at: string;
	record_digest: string;
}

export interface StoredRestartReport {
	restart_id: string;
	factory_id: string;
	input_id: string;
	from_attempt_id: string;
	from_task_id: string;
	report_text: string;
	report_digest: string;
	truncated: number;
	created_at: string;
	record_digest: string;
}

export interface StoredDaemonMember {
	factory_id: string;
	added_at: string;
	record_digest: string;
}

export function daemonMemberRecordDigest(row: Omit<StoredDaemonMember, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		"factory-daemon-member-v1",
		row.factory_id,
		row.added_at,
	]));
}

export function buildDaemonMemberRow(row: Omit<StoredDaemonMember, "record_digest">): StoredDaemonMember {
	return { ...row, record_digest: daemonMemberRecordDigest(row) };
}

export function validateDaemonMemberRow(row: StoredDaemonMember): StoredDaemonMember {
	if (
		typeof row.factory_id !== "string"
		|| row.factory_id.length === 0
		|| typeof row.added_at !== "string"
		|| row.added_at.length === 0
		|| Number.isNaN(Date.parse(row.added_at))
		|| !SHA256_HEX.test(row.record_digest)
		|| daemonMemberRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id}: daemon membership evidence mismatch`);
	}
	return row;
}

export interface StoredManagerRelease {
	factory_id: string;
	manager_digest: string;
	incarnation_id: string;
	released_at: string;
	pi_session_id: string | null;
	pi_session_file: string | null;
	pid: number;
	record_digest: string;
}

export function managerReleaseRecordDigest(row: Omit<StoredManagerRelease, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		"factory-manager-release-v1",
		row.factory_id,
		row.manager_digest,
		row.incarnation_id,
		row.released_at,
		row.pi_session_id,
		row.pi_session_file,
		row.pid,
	]));
}

export function buildManagerReleaseRow(row: Omit<StoredManagerRelease, "record_digest">): StoredManagerRelease {
	return { ...row, record_digest: managerReleaseRecordDigest(row) };
}

export function validateManagerReleaseRow(row: StoredManagerRelease): StoredManagerRelease {
	if (
		typeof row.factory_id !== "string"
		|| row.factory_id.length === 0
		|| !SHA256_HEX.test(row.manager_digest)
		|| typeof row.incarnation_id !== "string"
		|| row.incarnation_id.length === 0
		|| typeof row.released_at !== "string"
		|| row.released_at.length === 0
		|| Number.isNaN(Date.parse(row.released_at))
		|| (row.pi_session_id !== null && typeof row.pi_session_id !== "string")
		|| (row.pi_session_file !== null && typeof row.pi_session_file !== "string")
		|| !Number.isInteger(row.pid)
		|| row.pid <= 0
		|| !SHA256_HEX.test(row.record_digest)
		|| managerReleaseRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id}: manager release evidence mismatch`);
	}
	return row;
}

export function isRestartTrigger(value: unknown): value is RestartTrigger {
	return typeof value === "string" && VALID_RESTART_TRIGGERS.has(value);
}

export function isRestartState(value: unknown): value is RestartState {
	return typeof value === "string" && VALID_RESTART_STATES.has(value);
}

const VALID_INPUT_OUTCOME_KINDS = new Set<string>(INPUT_OUTCOME_KINDS);

export function isInputOutcomeKind(value: unknown): value is InputOutcomeKind {
	return typeof value === "string" && VALID_INPUT_OUTCOME_KINDS.has(value);
}

export function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

export function managerRecordDigest(row: Omit<StoredManager, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.factory_id,
		row.incarnation_id,
		row.authority_digest,
		row.pi_session_id,
		row.pi_session_file,
		row.pid,
		row.resumed_at,
	]));
}

export function inputRecordDigest(row: Omit<StoredInput, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.input_id,
		row.factory_id,
		row.reference,
		row.queue_position,
		row.bound_version,
		row.disposition,
		row.brief,
		row.brief_bytes,
		row.brief_digest,
		row.accepted_at,
	]));
}

export function stateRecordDigest(row: Omit<StoredState, "record_digest">): string {
	return sha256Hex(JSON.stringify([row.factory_id, row.established, row.last_input_position]));
}

export function attemptRecordDigest(row: Omit<StoredAttempt, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.attempt_id,
		row.factory_id,
		row.input_id,
		row.bound_version,
		row.request_id,
		row.task_id,
		row.canonical_checkout,
		row.checkout_key,
		row.state,
		row.release_authorized,
		row.release_authorized_at,
		row.release_token_digest,
		row.release_nonce_digest,
		row.error,
		row.created_at,
		row.updated_at,
	]));
}

export function factoryHoldRecordDigest(row: Omit<StoredFactoryHold, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.factory_id,
		row.attempt_id,
		row.input_id,
		row.request_id,
		row.task_id,
		row.state,
		row.held_at,
		row.updated_at,
	]));
}

export function checkoutHoldRecordDigest(row: Omit<StoredCheckoutHold, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.canonical_checkout,
		row.checkout_key,
		row.factory_id,
		row.factory_name,
		row.factory_db_path,
		row.attempt_id,
		row.input_id,
		row.request_id,
		row.task_id,
		row.state,
		row.held_at,
		row.updated_at,
	]));
}

export function managedRunRecordDigest(row: Omit<StoredManagedRun, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.task_id,
		row.request_id_digest,
		row.factory_id,
		row.factory_name,
		row.factory_db_path,
		row.input_id,
		row.attempt_id,
		row.canonical_checkout,
		row.checkout_key,
		row.created_at,
	]));
}

export function factoryVersionRecordDigest(row: Omit<StoredFactoryVersion, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.factory_id,
		row.version,
		row.version_num,
		row.definition,
		row.digest,
		row.restored_from_version,
		row.created_at,
	]));
}

export function factoryPointerRecordDigest(row: Omit<StoredFactoryPointer, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		row.factory_id,
		row.current_version,
		row.current_version_num,
		row.definition_digest,
		row.updated_at,
	]));
}

export function factoryDeletionRecordDigest(row: Omit<StoredFactoryDeletion, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		"factory-deletion-v1",
		row.factory_id,
		row.deleted_at,
		row.incarnation_id,
		row.pi_session_id,
		row.pi_session_file,
		row.pid,
	]));
}

export function inputOutcomeRecordDigest(row: Omit<StoredInputOutcome, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		"input-outcome-v1",
		row.outcome_id,
		row.factory_id,
		row.input_id,
		row.outcome,
		row.note,
		row.recorded_at,
		row.recorded_by,
		row.seq,
	]));
}

export function restartRecordDigest(row: Omit<StoredRestart, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		"factory-restart-v1",
		row.restart_id,
		row.factory_id,
		row.input_id,
		row.from_attempt_id,
		row.restart_seq,
		row.max_restarts,
		row.trigger,
		row.reason,
		row.state,
		row.launched_attempt_id,
		row.created_at,
		row.updated_at,
	]));
}

export function restartReportRecordDigest(row: Omit<StoredRestartReport, "record_digest">): string {
	return sha256Hex(JSON.stringify([
		"factory-restart-report-v1",
		row.restart_id,
		row.factory_id,
		row.input_id,
		row.from_attempt_id,
		row.from_task_id,
		row.report_text,
		row.report_digest,
		row.truncated,
		row.created_at,
	]));
}

export function buildRestartReportRow(row: Omit<StoredRestartReport, "record_digest">): StoredRestartReport {
	return { ...row, record_digest: restartReportRecordDigest(row) };
}

export function buildRestartRow(row: Omit<StoredRestart, "record_digest">): StoredRestart {
	return { ...row, record_digest: restartRecordDigest(row) };
}

export function buildInputOutcomeRow(row: Omit<StoredInputOutcome, "record_digest">): StoredInputOutcome {
	return { ...row, record_digest: inputOutcomeRecordDigest(row) };
}

export function buildFactoryDeletionRow(row: Omit<StoredFactoryDeletion, "record_digest">): StoredFactoryDeletion {
	return { ...row, record_digest: factoryDeletionRecordDigest(row) };
}

export function buildFactoryVersionRow(row: Omit<StoredFactoryVersion, "record_digest">): StoredFactoryVersion {
	return { ...row, record_digest: factoryVersionRecordDigest(row) };
}

export function buildFactoryPointerRow(row: Omit<StoredFactoryPointer, "record_digest">): StoredFactoryPointer {
	return { ...row, record_digest: factoryPointerRecordDigest(row) };
}

export function buildInputRow(row: Omit<StoredInput, "record_digest">): StoredInput {
	return { ...row, record_digest: inputRecordDigest(row) };
}

export function buildAttemptRow(row: Omit<StoredAttempt, "record_digest">): StoredAttempt {
	return { ...row, record_digest: attemptRecordDigest(row) };
}

export function buildFactoryHoldRow(row: Omit<StoredFactoryHold, "record_digest">): StoredFactoryHold {
	return { ...row, record_digest: factoryHoldRecordDigest(row) };
}

export function buildCheckoutHoldRow(row: Omit<StoredCheckoutHold, "record_digest">): StoredCheckoutHold {
	return { ...row, record_digest: checkoutHoldRecordDigest(row) };
}

export function buildManagedRunRow(row: Omit<StoredManagedRun, "record_digest">): StoredManagedRun {
	return { ...row, record_digest: managedRunRecordDigest(row) };
}

export function buildStateRow(factoryId: string, established: 0 | 1, lastInputPosition: number): StoredState {
	const base = { factory_id: factoryId, established, last_input_position: lastInputPosition };
	return { ...base, record_digest: stateRecordDigest(base) };
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Validate persisted `factory_versions` row invariants and digests. */
export function validateFactoryVersionRow(row: StoredFactoryVersion): StoredFactoryVersion {
	if (
		!Number.isInteger(row.version_num)
		|| row.version_num < 1
		|| row.version !== `v${row.version_num}`
		|| !SHA256_HEX.test(row.digest)
		|| sha256Hex(row.definition) !== row.digest
		|| (row.restored_from_version !== null && !VERSION_PATTERN.test(row.restored_from_version))
		|| typeof row.created_at !== "string"
		|| row.created_at.length === 0
		|| !SHA256_HEX.test(row.record_digest)
		|| factoryVersionRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id} version ${row.version}: version evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_pointers` row invariants and digest. */
export function validateFactoryPointerRow(row: StoredFactoryPointer): StoredFactoryPointer {
	if (
		!Number.isInteger(row.current_version_num)
		|| row.current_version_num < 1
		|| row.current_version !== `v${row.current_version_num}`
		|| !SHA256_HEX.test(row.definition_digest)
		|| typeof row.updated_at !== "string"
		|| row.updated_at.length === 0
		|| !SHA256_HEX.test(row.record_digest)
		|| factoryPointerRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id}: current version pointer mismatch`);
	}
	return row;
}

/** Validate persisted `factory_inputs` row invariants and digests without mapping to public views. */
export function validateInputRow(row: StoredInput): StoredInput {
	const expectedBytes = Buffer.byteLength(row.brief, "utf8");
	if (
		!Number.isInteger(row.queue_position)
		|| row.queue_position < 1
		|| !row.brief.isWellFormed()
		|| row.brief_bytes !== expectedBytes
		|| !SHA256_HEX.test(row.brief_digest)
		|| sha256Hex(row.brief) !== row.brief_digest
		|| !SHA256_HEX.test(row.record_digest)
		|| inputRecordDigest(row) !== row.record_digest
		|| !VERSION_PATTERN.test(row.bound_version)
		|| !VALID_DISPOSITIONS.has(row.disposition)
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id} input ${row.input_id}: input evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_attempts` row invariants and digest without mapping to public views. */
export function validateAttemptRow(row: StoredAttempt): StoredAttempt {
	if (
		(row.release_authorized !== 0 && row.release_authorized !== 1)
		|| !VERSION_PATTERN.test(row.bound_version)
		|| !CHECKOUT_KEY_PATTERN.test(row.checkout_key)
		|| !SHA256_HEX.test(row.record_digest)
		|| attemptRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id} attempt ${row.attempt_id}: attempt evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_holds` row digest. */
export function validateFactoryHoldRow(row: StoredFactoryHold): StoredFactoryHold {
	if (!SHA256_HEX.test(row.record_digest) || factoryHoldRecordDigest(row) !== row.record_digest) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id}: factory hold evidence mismatch`);
	}
	return row;
}

/** Validate persisted `coord.checkout_holds` row digest. */
export function validateCheckoutHoldRow(row: StoredCheckoutHold): StoredCheckoutHold {
	if (
		!CHECKOUT_KEY_PATTERN.test(row.checkout_key)
		|| !SHA256_HEX.test(row.record_digest)
		|| checkoutHoldRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory coordination corruption detected for checkout ${row.canonical_checkout}: checkout hold evidence mismatch`);
	}
	return row;
}

/** Validate persisted `coord.managed_runs` row digest. */
export function validateManagedRunRow(row: StoredManagedRun): StoredManagedRun {
	if (
		!CHECKOUT_KEY_PATTERN.test(row.checkout_key)
		|| !SHA256_HEX.test(row.record_digest)
		|| managedRunRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory coordination corruption detected for run ${row.task_id}: managed run evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_deletions` row invariants and digest. */
export function validateFactoryDeletionRow(row: StoredFactoryDeletion): StoredFactoryDeletion {
	if (
		typeof row.factory_id !== "string"
		|| row.factory_id.length === 0
		|| typeof row.deleted_at !== "string"
		|| row.deleted_at.length === 0
		|| Number.isNaN(Date.parse(row.deleted_at))
		|| typeof row.incarnation_id !== "string"
		|| row.incarnation_id.length === 0
		|| (row.pi_session_id !== null && (typeof row.pi_session_id !== "string" || row.pi_session_id.length === 0))
		|| (row.pi_session_file !== null && (typeof row.pi_session_file !== "string" || row.pi_session_file.length === 0))
		|| !Number.isInteger(row.pid)
		|| row.pid <= 0
		|| !SHA256_HEX.test(row.record_digest)
		|| factoryDeletionRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id}: deletion evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_input_outcomes` row invariants and digest. */
export function validateInputOutcomeRow(row: StoredInputOutcome): StoredInputOutcome {
	if (
		typeof row.outcome_id !== "string"
		|| row.outcome_id.length === 0
		|| typeof row.factory_id !== "string"
		|| row.factory_id.length === 0
		|| typeof row.input_id !== "string"
		|| row.input_id.length === 0
		|| !isInputOutcomeKind(row.outcome)
		|| (row.note !== null && typeof row.note !== "string")
		|| typeof row.recorded_at !== "string"
		|| row.recorded_at.length === 0
		|| Number.isNaN(Date.parse(row.recorded_at))
		|| typeof row.recorded_by !== "string"
		|| row.recorded_by.length === 0
		|| !Number.isInteger(row.seq)
		|| row.seq < 1
		|| !SHA256_HEX.test(row.record_digest)
		|| inputOutcomeRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id} input ${row.input_id}: outcome evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_restart_reports` row invariants and digests. */
export function validateRestartReportRow(row: StoredRestartReport): StoredRestartReport {
	if (
		typeof row.restart_id !== "string"
		|| row.restart_id.length === 0
		|| typeof row.factory_id !== "string"
		|| row.factory_id.length === 0
		|| typeof row.input_id !== "string"
		|| row.input_id.length === 0
		|| typeof row.from_attempt_id !== "string"
		|| row.from_attempt_id.length === 0
		|| typeof row.from_task_id !== "string"
		|| row.from_task_id.length === 0
		|| typeof row.report_text !== "string"
		|| row.report_text.length === 0
		|| !SHA256_HEX.test(row.report_digest)
		|| sha256Hex(row.report_text) !== row.report_digest
		|| (row.truncated !== 0 && row.truncated !== 1)
		|| typeof row.created_at !== "string"
		|| row.created_at.length === 0
		|| Number.isNaN(Date.parse(row.created_at))
		|| !SHA256_HEX.test(row.record_digest)
		|| restartReportRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id} input ${row.input_id} restart ${row.restart_id}: restart report evidence mismatch`);
	}
	return row;
}

/** Validate persisted `factory_restarts` row invariants and digest. */
export function validateRestartRow(row: StoredRestart): StoredRestart {
	if (
		typeof row.restart_id !== "string"
		|| row.restart_id.length === 0
		|| typeof row.factory_id !== "string"
		|| row.factory_id.length === 0
		|| typeof row.input_id !== "string"
		|| row.input_id.length === 0
		|| typeof row.from_attempt_id !== "string"
		|| row.from_attempt_id.length === 0
		|| !Number.isInteger(row.restart_seq)
		|| row.restart_seq < RESTART_MIN_LIMIT
		|| row.restart_seq > RESTART_MAX_LIMIT
		|| !Number.isInteger(row.max_restarts)
		|| row.max_restarts < RESTART_MIN_LIMIT
		|| row.max_restarts > RESTART_MAX_LIMIT
		|| row.restart_seq > row.max_restarts
		|| !isRestartTrigger(row.trigger)
		|| typeof row.reason !== "string"
		|| row.reason.length === 0
		|| !isRestartState(row.state)
		|| ((row.state === "pending" || row.state === "discarded") && row.launched_attempt_id !== null)
		|| (row.state === "launched" && (typeof row.launched_attempt_id !== "string" || row.launched_attempt_id.length === 0))
		|| typeof row.created_at !== "string"
		|| row.created_at.length === 0
		|| Number.isNaN(Date.parse(row.created_at))
		|| typeof row.updated_at !== "string"
		|| row.updated_at.length === 0
		|| Number.isNaN(Date.parse(row.updated_at))
		|| !SHA256_HEX.test(row.record_digest)
		|| restartRecordDigest(row) !== row.record_digest
	) {
		throw new Error(`Factory storage corruption detected for ${row.factory_id} input ${row.input_id} restart ${row.restart_id}: restart evidence mismatch`);
	}
	return row;
}
