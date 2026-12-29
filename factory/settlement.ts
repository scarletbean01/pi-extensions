import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { cancelPath, runCancelPath } from "../bootstrap/cancellation.ts";
import {
	PROVEN_NON_RELEASE_ERROR,
	resolveCheckoutIdentity,
	verifyDiscardedNonReleaseAttempt,
	verifyFactoryNonReleaseEvidence,
	verifyTerminallySupersededNonReleaseAttempt,
	type StoredAttemptWithRowId,
} from "../bootstrap/factory-evidence.ts";
import {
	buildAttemptRow,
	buildCheckoutHoldRow,
	buildFactoryHoldRow,
	buildInputRow,
	buildRestartReportRow,
	buildRestartRow,
	FACTORY_STORAGE_VERSION,
	RESTART_MAX_LIMIT,
	RESTART_MIN_LIMIT,
	validateAttemptRow,
	validateCheckoutHoldRow,
	validateFactoryHoldRow,
	validateFactoryVersionRow,
	validateInputRow,
	validateManagedRunRow,
	type RestartTrigger,
	type StoredAttempt,
	type StoredCheckoutHold,
	type StoredFactory,
	type StoredFactoryHold,
	type StoredInput,
	type StoredManagedRun,
} from "../bootstrap/factory-records.ts";
import { fenceAttempt, hasRequestTables } from "../bootstrap/factory-requests.ts";
import type { SettlementObservations } from "../bootstrap/factory-settlement.ts";
import type { RecoveryDeps, RecoveryReport } from "../bootstrap/recovery.ts";
import { pathEntryExists, type FactoryManagedInfo } from "../bootstrap/session-store.ts";
import { errorMessage } from "../bootstrap/session-store.ts";
import { authorityMatches, requireAuthority, type ManagerAuthority } from "./authority.ts";
import { attemptHasExhaustionRequest } from "./requests.ts";
import { homedir, tmpdir } from "node:os";
import { buildPreviousRunReport, extractRestartObservedReason, resolveRestartReportLookup } from "./restart-report.ts";
import { sanitizeOperatorText } from "./viewer/sanitize.ts";
import {
	assertFactoryMutable,
	assertLaunchStorageSchema,
	assertNoSymlinkComponents,
	assertPassiveDatabase,
	countRestartsForInput,
	decodeStoredAttemptRow,
	decodeStoredAttemptWithRowId,
	decodeStoredFactoryVersionRow,
	attachPassiveCoordInTransaction,
	databaseExists,
	digest,
	ensureCurrentSchema,
	ensureRestartReportsTable,
	hasPendingRestartForInput,
	inspectCoordContinuityReadOnly,
	lookupRestartReportForAttemptLaunch,
	openPassiveDatabase,
	openWritableWithCoord,
	readAnchorFile,
	requireVerifiedManager,
	restartTriggerLabel,
	schemaVersion,
	selectAttemptRowsWithTokens,
	selectCheckoutHold,
	selectFactoryHold,
	selectManagedRunByTaskId,
	selectManager,
	validateToken,
	verifyCoordSchemaForRelease,
	verifyDefinitionJson,
	verifyInputRow,
	verifyStoredFactory,
	withAttachedCoordOnOpenDb,
	type AttemptSettlement,
	type AttemptSummary,
	type ClearanceDecision,
	type ClearanceRecord,
	type ClearanceTarget,
	type Definition,
	type FactoryBootstrapService,
	type FactoryCancellationTarget,
	type Inspection,
	type LaunchCommitBoundary,
	type NonReleaseEvidenceReader,
	type RestartExhaustedInfo,
	type RetirementDiagnostic,
	type SchemaVer,
} from "./storage.ts";

export type CancelRun = {
	action: "cancel_run";
	factory_id: string;
	input_id: string;
	attempt_id: string;
	task_id: string;
	authority: ManagerAuthority;
	/** Supplied only by the direct command adapter, never by a structured tool or a JSON flag. */
	confirm: (target: Readonly<FactoryCancellationTarget>) => Promise<boolean>;
	assertAuthority?: () => void;
};

export type AdvanceRun = {
	action: "advance_run";
	factory_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	signal?: AbortSignal;
};

export type RecoverNodeHold = {
	action: "recover_node_hold";
	factory_id: string;
	input_id: string;
	attempt_id: string;
	task_id: string;
	node_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	signal?: AbortSignal;
};

export type RecoverNodeHoldResult = {
	recovered: boolean;
	node_id: string;
	instance_id: string;
	settled_successions: number;
	kept_holds: Array<{ node_id: string; instance_id: string; pid?: number; process_group_id?: number; reason: "writer_alive" | "process_group_alive" | "unverified_writer" }>;
	reason: string;
};

export type AdvanceRunResult = {
	advanced: boolean;
	committed: number;
	finalized: number;
	task_id?: string;
	reason?: string;
};

export type SettleRun = {
	action: "settle_run";
	factory_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
};

export type ClearHold = {
	action: "clear_hold";
	factory_id: string;
	input_id: string;
	attempt_id: string;
	task_id: string;
	authority: ManagerAuthority;
	/** Supplied only by the direct command adapter, never by a structured tool or a JSON flag. Resolves to the human's statements, or undefined when declined. */
	confirm: (target: Readonly<ClearanceTarget>) => Promise<ClearanceDecision | undefined>;
	assertAuthority?: () => void;
};

export type RedeliverHandoff = {
	action: "redeliver_handoff";
	factory_id: string;
	authority: ManagerAuthority;
	/** Successor node whose inbound handoff to redeliver. */
	agent: string;
	source?: string;
	wake?: RecoveryDeps["wake"];
	senderSession?: string;
	signal?: AbortSignal;
	assertAuthority?: () => void;
};

export type ClearHoldResult = {
	cleared: boolean;
	target: ClearanceTarget;
	clearance?: ClearanceRecord;
	retirement_diagnostics?: RetirementDiagnostic[];
};

export type SettleRunResult = {
	settled: boolean;
	proven_not_released?: boolean;
	reason: string;
	settlement?: AttemptSettlement;
	retirement_diagnostics?: RetirementDiagnostic[];
	restart_pending?: {
		restart_id: string;
		restart_seq: number;
		max_restarts: number;
		trigger: RestartTrigger;
	};
	restart_unavailable_reason?: string;
	restart_exhausted?: RestartExhaustedInfo;
};

export type CancelRunResult = {
	cancelled: boolean;
	target: FactoryCancellationTarget;
};

export const CLEARANCE_ACTION = "Record an operator clearance for this exact run: release both its factory capacity hold and its checkout hold, and retire its input from launch eligibility.";
export const CLEARANCE_CONSEQUENCES = "VERIFY FIRST that no process of this run is still running; confirmation is your own assurance, the factory cannot check it. Past execution is not resolved: its recorded outcome and every source record are kept, no effect is undone, and nothing is launched or replayed on its behalf (intentional repetition needs a new submission). Effects of the original run on the checkout are unknown. If its work can still resume, it will conflict with whatever uses the checkout next. Confirmation never overrides evidence that conflicting work may still resume.";

/** The current released attempt that owns the factory's capacity holds, if any. */
export function heldReleasedAttempt(view: Pick<Inspection, "attempts">): AttemptSummary | undefined {
	return view.attempts.find(item => !item.historical && item.release_authorized && item.state === "released");
}

/** Both holds must belong to exactly this attempt's run in this factory database. */
export function assertOwnsBothHolds(
	db: DatabaseSync,
	factoryId: string,
	attempt: Pick<StoredAttempt, "attempt_id" | "task_id" | "canonical_checkout" | "input_id" | "request_id" | "checkout_key">,
	factoryDbPath: string,
	subject: string,
	options: { strictReleased?: boolean } = {},
): { fHold: StoredFactoryHold; cHold: StoredCheckoutHold } {
	const fHold = selectFactoryHold(db, factoryId);
	const cHold = selectCheckoutHold(db, attempt.canonical_checkout);
	const baseMismatch =
		!fHold
		|| !cHold
		|| fHold.attempt_id !== attempt.attempt_id
		|| cHold.attempt_id !== attempt.attempt_id
		|| fHold.task_id !== attempt.task_id
		|| cHold.task_id !== attempt.task_id
		|| cHold.factory_db_path !== realpathSync(factoryDbPath);
	const strictMismatch = options.strictReleased && fHold && cHold
		? (
			fHold.state !== "released"
			|| cHold.state !== "released"
			|| cHold.factory_id !== factoryId
			|| fHold.input_id !== attempt.input_id
			|| cHold.input_id !== attempt.input_id
			|| fHold.request_id !== attempt.request_id
			|| cHold.request_id !== attempt.request_id
			|| cHold.checkout_key !== attempt.checkout_key
		)
		: false;
	if (baseMismatch || strictMismatch) {
		throw new Error(`${subject} does not own both capacity holds`);
	}
	return { fHold: fHold!, cHold: cHold! };
}

const SETTLEMENT_PREFIX = "settlement:";

export function encodeSettlement(
	obs: SettlementObservations,
	settledAt: string,
	holds: { factory_held_at: string; checkout_held_at: string },
	extra?: { restart_unavailable_reason?: string; restart_exhausted?: RestartExhaustedInfo },
): string {
	// The hold rows are deleted on settlement; their history is kept here, inside the digest-protected attempt record.
	return SETTLEMENT_PREFIX + JSON.stringify({
		...obs,
		capacity_release: "released",
		settled_at: settledAt,
		released_holds: holds,
		...(extra?.restart_unavailable_reason ? { restart_unavailable_reason: extra.restart_unavailable_reason } : {}),
		...(extra?.restart_exhausted ? { restart_exhausted: extra.restart_exhausted } : {}),
	});
}

export function decodeSettlement(error: string | null): AttemptSettlement | undefined {
	if (!error?.startsWith(SETTLEMENT_PREFIX)) return undefined;
	try {
		const value = JSON.parse(error.slice(SETTLEMENT_PREFIX.length)) as Partial<AttemptSettlement> | null;
		const intents = ["none", "requested", "unknown"], closures = ["closed", "unknown"];
		if (
			!value
			|| typeof value !== "object"
			|| !intents.includes(value.cancellation?.intent as string)
			|| !closures.includes(value.resource_closure?.state as string)
			|| value.execution_settlement?.state !== "settled"
			|| typeof value.execution_settlement.reason !== "string"
			|| value.capacity_release !== "released"
			|| typeof value.settled_at !== "string"
			|| typeof value.outcome !== "string"
			|| !Array.isArray(value.attention)
		) {
			return undefined;
		}
		return value as AttemptSettlement;
	} catch {
		return undefined;
	}
}

function validObservations(value: unknown): value is SettlementObservations {
	const obs = value as Partial<SettlementObservations> | null;
	return Boolean(
		obs
		&& typeof obs === "object"
		&& ["none", "requested", "unknown"].includes(obs.cancellation?.intent as string)
		&& ["closed", "unknown"].includes(obs.resource_closure?.state as string)
		&& ["settled", "unsettled", "unknown"].includes(obs.execution_settlement?.state as string)
		&& typeof obs.execution_settlement?.reason === "string"
		&& typeof obs.outcome === "string"
		&& Array.isArray(obs.resume_risk)
		&& Array.isArray(obs.attention),
	);
}

const CLEARANCE_PREFIX = "clearance:";

export function encodeClearance(record: ClearanceRecord): string {
	return CLEARANCE_PREFIX + JSON.stringify(record);
}

export function decodeClearance(error: string | null): ClearanceRecord | undefined {
	if (!error?.startsWith(CLEARANCE_PREFIX)) return undefined;
	try {
		const value = JSON.parse(error.slice(CLEARANCE_PREFIX.length)) as Partial<ClearanceRecord> | null;
		if (
			!value
			|| typeof value !== "object"
			|| typeof value.cleared_at !== "string"
			|| typeof value.reason !== "string"
			|| !value.reason
			|| typeof value.evidence !== "string"
			|| !value.evidence
			|| value.acknowledged_unknown_effects !== true
			|| typeof value.prior_input_disposition !== "string"
			|| !Array.isArray(value.missing_or_contradictory)
			|| !validObservations(value.observations)
			|| !value.source_records?.input
			|| typeof value.source_records.input !== "object"
			|| !value.source_records.factory_hold
			|| !value.source_records.checkout_hold
			|| !("managed_run" in value.source_records)
			|| !value.released_holds
			|| typeof value.released_holds.factory_held_at !== "string"
			|| typeof value.released_holds.checkout_held_at !== "string"
		) {
			return undefined;
		}
		return value as ClearanceRecord;
	} catch {
		return undefined;
	}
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

export function selectAttemptsWithTokens(db: DatabaseSync, factoryId: string, currentVersion?: string): {
	attempts: AttemptSummary[];
	tokenDigests: Map<string, string | null>;
	nonceDigests: Map<string, string | null>;
	checkoutKeys: Map<string, string>;
} {
	const { rows, tokenDigests, nonceDigests, checkoutKeys } = selectAttemptRowsWithTokens(db, factoryId);
	return {
		attempts: rows.map(row => verifyAttemptRow(row, currentVersion)),
		tokenDigests,
		nonceDigests,
		checkoutKeys,
	};
}

export function hasConsistentUnreleasedHoldBinding(params: {
	attempt: Pick<StoredAttempt, "attempt_id" | "input_id" | "bound_version" | "request_id" | "task_id" | "canonical_checkout" | "checkout_key" | "release_authorized" | "release_authorized_at" | "release_token_digest" | "release_nonce_digest">;
	input: Pick<StoredInput, "factory_id" | "bound_version" | "disposition">;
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
		&& mRun.checkout_key === attempt.checkout_key,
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
		if (res.matched) return res.ok;
		const disc = verifyDiscardedNonReleaseAttempt({ db, attempt: raw, inputRow, meta });
		return disc.matched && disc.ok;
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
		).all(factoryId)).map(decodeStoredAttemptWithRowId);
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
				const disc = verifyDiscardedNonReleaseAttempt({ db, attempt: raw, inputRow, meta });
				if (disc.matched) {
					if (!disc.ok) {
						recordKeptIfRowExists(attempt.attempt_id, attempt.task_id, disc.reason);
						continue;
					}
					if (!disc.managedRunPresent) continue;
					const deleted = db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(attempt.task_id, attempt.attempt_id);
					if (Number(deleted.changes) > 0) retired += Number(deleted.changes);
					continue;
				}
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
		const versions = attachPassiveCoordInTransaction(db, coordPath);
		if (versions.mainVersion < 4 || versions.coordVersion !== 2) return false;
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

export interface RestartSkippedDiagnostic {
	attempt_id: string;
	input_id: string;
	task_id: string;
	reason: string;
}

export function reconcileProvenNonRelease(
	db: DatabaseSync,
	factoryId: string,
	factoryDbPath: string,
	coordPath: string,
	factoryName: string,
	bootstrap: NonReleaseEvidenceReader,
	coordPreAttached?: boolean,
	onRestartSkipped?: (entry: RestartSkippedDiagnostic) => void,
): RetirementDiagnostic[] {
	// Takeover is called only after the exact prior manager process is fenced. An intact reserved
	// attempt can therefore be fenced too, but only with its exact run manifest/sidecar, both holds,
	// managed-run association and no release marker. Marker absence alone is never proof.
	const attempts = db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
		release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
		FROM factory_attempts WHERE factory_id = ? AND state IN ('failed_before_release', 'reserved', 'proven_not_released') ORDER BY created_at ASC, rowid ASC`).all(factoryId).map(decodeStoredAttemptRow);
	if (attempts.length === 0) return [];
	const runWithCoord = (canonicalCoord: string): RetirementDiagnostic[] => {
		const factoryRaw = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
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
			const priorError = attempt.error;
			const priorState = attempt.state;
			const nowIso = new Date().toISOString();
			const next = buildAttemptRow({ ...attempt, state: "proven_not_released", error: PROVEN_NON_RELEASE_ERROR, updated_at: nowIso });
			const updated = db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ? AND state = ? AND release_authorized = 0").run(next.state, next.error, next.updated_at, next.record_digest, next.attempt_id, priorState);
			const nextFactoryHold = buildFactoryHoldRow({ ...vf, state: "failed_before_release", updated_at: next.updated_at });
			db.prepare("UPDATE factory_holds SET state = ?, updated_at = ?, record_digest = ? WHERE factory_id = ? AND attempt_id = ?").run(nextFactoryHold.state, nextFactoryHold.updated_at, nextFactoryHold.record_digest, factoryId, attempt.attempt_id);
			const nextCheckoutHold = buildCheckoutHoldRow({ ...vc, state: "failed_before_release", updated_at: next.updated_at });
			db.prepare("UPDATE coord.checkout_holds SET state = ?, updated_at = ?, record_digest = ? WHERE canonical_checkout = ? AND attempt_id = ?").run(nextCheckoutHold.state, nextCheckoutHold.updated_at, nextCheckoutHold.record_digest, vc.canonical_checkout, attempt.attempt_id);
			if (Number(updated.changes) === 1 && factoryRaw) {
				const strictProof = checkSelfSessionPreReleaseNonRelease(next, factoryId, factoryName, factoryDbPath, canonicalCoord, bootstrap);
				if (!strictProof.ok) {
					const ver = schemaVersion(db);
					const boundResult = readBoundDefinitionForRestart(db, ver, factoryRaw, next.bound_version);
					const boundDef = boundResult.ok ? boundResult.definition : undefined;
					const maxRestarts = readRestartLimit(boundDef);
					if (
						boundDef
						&& maxRestarts >= 1
						&& !hasPendingRestartForInput(db, factoryId, next.input_id, ver)
						&& countRestartsForInput(db, factoryId, next.input_id, ver) < maxRestarts
						&& !isPreReleaseAttemptCancelled(db, next, factoryRaw, factoryDbPath, canonicalCoord)
					) {
						onRestartSkipped?.({
							attempt_id: next.attempt_id,
							input_id: next.input_id,
							task_id: next.task_id,
							reason: strictProof.reason,
						});
					}
				} else {
					const planned = planNonReleaseRestart(db, {
						factoryRow: factoryRaw,
						attempt: next,
						canonicalDb: factoryDbPath,
						canonicalCoord,
						rawReason: priorError ?? (priorState === "reserved" ? "launch interrupted before release" : "launch failed before release"),
						nowIso,
					});
					if (planned.kind === "pending") {
						insertPendingNonReleaseRestart(db, planned);
					} else if (planned.kind === "unavailable") {
						onRestartSkipped?.({
							attempt_id: next.attempt_id,
							input_id: next.input_id,
							task_id: next.task_id,
							reason: planned.reason,
						});
					}
				}
			}
		}
		return retireSupersededNonReleaseManagedRuns(db, {
			factoryId,
			factoryName,
			factoryDbPath,
			coordDbPath: canonicalCoord,
			bootstrap,
		}).kept;
	};
	if (coordPreAttached !== undefined) {
		if (!coordPreAttached) {
			const anchor = readAnchorFile(coordPath);
			throw new Error(anchor?.state === "committed"
				? "Factory coordination database is missing despite its committed continuity anchor; takeover refused without recreating it"
				: "Factory coordination database is missing for retained attempts; takeover refused without recreating it");
		}
		db.prepare("SELECT task_id FROM coord.managed_runs LIMIT 0").all();
		db.prepare("SELECT task_id FROM coord.checkout_holds LIMIT 0").all();
		const continuity = inspectCoordContinuityReadOnly(coordPath, db);
		if (continuity.error) throw new Error(`Cannot prove non-release with invalid coordination continuity: ${continuity.error}`);
		return runWithCoord(realpathSync(coordPath));
	}
	return withAttachedCoordOnOpenDb(db, coordPath, runWithCoord);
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

export function validateNonReleaseEvidence(
	attempt: Pick<StoredAttempt, "task_id" | "input_id" | "attempt_id" | "request_id" | "bound_version" | "canonical_checkout" | "checkout_key">,
	factoryId: string,
	factoryName: string,
	factoryDbPath: string,
	coordDbPath: string,
	bootstrap: NonReleaseEvidenceReader,
): void {
	if (!bootstrap.validateFactoryNonReleaseEvidence) throw new Error("Authoritative non-release evidence reader is unavailable");
	bootstrap.validateFactoryNonReleaseEvidence(attempt.task_id, {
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

export function verifyHistoricalNonReleaseRun(
	attempt: StoredAttempt,
	factoryId: string,
	factoryName: string,
	factoryDbPath: string,
	coordDbPath: string,
	bootstrap: NonReleaseEvidenceReader,
): void {
	if (attempt.state !== "proven_not_released" || attempt.release_authorized !== 0 || attempt.release_authorized_at !== null || attempt.release_token_digest !== null || attempt.release_nonce_digest !== null || attempt.error !== PROVEN_NON_RELEASE_ERROR) {
		throw new Error(`Attempt ${attempt.attempt_id} is not an exact proven non-release history row`);
	}
	validateNonReleaseEvidence(attempt, factoryId, factoryName, factoryDbPath, coordDbPath, bootstrap);
}

export interface SettlementContext {
	path: string;
	coordPath: string;
	bootstrap: FactoryBootstrapService;
	atLaunchCommit?: LaunchCommitBoundary;
	inspectFactory: (factoryId: string) => Inspection;
}

export async function redeliverHandoff(ctx: SettlementContext, request: RedeliverHandoff): Promise<RecoveryReport> {
	const { path, coordPath, bootstrap, inspectFactory } = ctx;
	if (!bootstrap.retryFactoryDelivery) throw new Error("Factory redelivery runtime is unavailable");
	const factoryId = validateToken(request.factory_id, "factory_id");
	const view = inspectFactory(factoryId);
	const held = heldReleasedAttempt(view);
	if (!held) throw new Error("No released run holds this factory's capacity");
	if (view.uncertainty.length > 0) {
		const reason = `Cannot redeliver handoff while factory evidence is uncertain: ${view.uncertainty.join("; ")}`;
		return { task_id: held.task_id, action: "retry_delivery", assessments: [], closed: reason, refused: reason, next_steps: [] };
	}
	if (held.uncertainty && held.uncertainty.length > 0) {
		const reason = `Cannot redeliver handoff while active attempt evidence is uncertain: ${held.uncertainty.join("; ")}`;
		return { task_id: held.task_id, action: "retry_delivery", assessments: [], closed: reason, refused: reason, next_steps: [] };
	}
	const check = () => {
		request.assertAuthority?.();
		const authority = requireAuthority(request.authority);
		const db = openWritableWithCoord(path, coordPath);
		let inTx = false;
		try {
			db.exec("BEGIN IMMEDIATE");
			inTx = true;
			assertLaunchStorageSchema(db, "factory redelivery");
			verifyCoordSchemaForRelease(db, coordPath);
			requireVerifiedManager(db, factoryId, authority, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Factory redelivery requires the current managing session authority",
			});
			const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(held.attempt_id) as StoredAttempt | undefined;
			if (!raw) throw new Error("Redelivery target attempt is missing");
			const attempt = validateAttemptRow(raw);
			if (attempt.factory_id !== factoryId || attempt.task_id !== held.task_id || attempt.state !== "released" || attempt.release_authorized !== 1) {
				throw new Error("Redelivery target is no longer a released attempt");
			}
			assertOwnsBothHolds(db, factoryId, attempt, path, "Redelivery target", { strictReleased: true });
			const checkoutIdentity = resolveCheckoutIdentity(attempt.canonical_checkout);
			if (checkoutIdentity.checkout_key !== attempt.checkout_key) {
				throw new Error("Redelivery target physical checkout identity changed");
			}
			db.exec("ROLLBACK");
			inTx = false;
		} finally {
			if (inTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
			db.close();
		}
	};
	check();
	return bootstrap.retryFactoryDelivery(
		held.task_id,
		{ agent: request.agent, ...(request.source !== undefined ? { source: request.source } : {}) },
		{ cwd: held.canonical_checkout, ...(request.wake ? { wake: request.wake } : {}), ...(request.senderSession ? { senderSession: request.senderSession } : {}), ...(request.signal ? { signal: request.signal } : {}) },
		check,
	);
}

/** Read only the bound version's definition for restart eligibility; never touches current version and fails closed to no restart. */
function readBoundDefinitionForRestart(
	db: DatabaseSync,
	settleVersion: SchemaVer,
	factoryRow: StoredFactory,
	boundVersion: string,
): { ok: true; definition: Definition } | { ok: false; reason: string } {
	try {
		if (settleVersion < 5) {
			if (boundVersion !== "v1") return { ok: false, reason: `unexpected bound version ${boundVersion} for storage v${settleVersion}` };
			return { ok: true, definition: verifyStoredFactory(factoryRow) };
		}
		const raw = db.prepare(
			`SELECT factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest
			FROM factory_versions WHERE factory_id = ? AND version = ?`,
		).get(factoryRow.factory_id, boundVersion);
		if (raw === undefined) return { ok: false, reason: `bound version row ${boundVersion} is missing` };
		const row = validateFactoryVersionRow(decodeStoredFactoryVersionRow(raw));
		if (row.version_num === 1 && (row.definition !== factoryRow.definition || row.digest !== factoryRow.digest)) {
			return { ok: false, reason: `bound version ${boundVersion} disagrees with factory definition` };
		}
		return { ok: true, definition: verifyDefinitionJson(factoryRow.factory_id, row.definition, row.digest, boundVersion) };
	} catch (error) {
		return { ok: false, reason: errorMessage(error) };
	}
}

function readRestartLimit(definition: Definition | undefined): number {
	const raw = definition?.restart?.max_restarts;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < RESTART_MIN_LIMIT || raw > RESTART_MAX_LIMIT) {
		return 0;
	}
	return raw;
}

/**
 * Fail-closed check whether a pre-release launch attempt was cancelled: returns true if either
 * manifest has phase `"cancelled"`, any run or node cancel record exists, or any evidence/cancel
 * record is unreadable.
 */
export function isPreReleaseAttemptCancelled(
	db: DatabaseSync,
	attempt: Pick<StoredAttempt, "attempt_id" | "input_id" | "bound_version" | "request_id" | "task_id" | "canonical_checkout" | "checkout_key">,
	factoryRow: Pick<StoredFactory, "factory_id" | "name">,
	canonicalDb: string,
	canonicalCoord: string,
): boolean {
	try {
		const meta: FactoryManagedInfo = {
			version: 1,
			factory_id: factoryRow.factory_id,
			factory_name: factoryRow.name,
			input_id: attempt.input_id,
			attempt_id: attempt.attempt_id,
			request_id: attempt.request_id,
			bound_version: attempt.bound_version,
			canonical_checkout: attempt.canonical_checkout,
			checkout_key: attempt.checkout_key,
			state_db_path: canonicalDb,
			coord_db_path: canonicalCoord,
		};
		const { indexed, local } = verifyFactoryNonReleaseEvidence(attempt.task_id, meta, { db });
		if (indexed.phase === "cancelled" || local.phase === "cancelled") {
			return true;
		}
		const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
		if (pathEntryExists(runCancelPath(sessionDir))) return true;
		for (const manifest of [local, indexed]) {
			for (const entry of manifest.pane_manifest) {
				if (pathEntryExists(cancelPath(sessionDir, entry.instance_id))) return true;
				if (entry.attempt_id && entry.attempt_id !== entry.instance_id && pathEntryExists(cancelPath(sessionDir, entry.attempt_id))) return true;
			}
		}
		for (const name of readdirSync(sessionDir)) {
			if (name === "cancel.json" || name.endsWith(".cancel.json")) return true;
		}
		return false;
	} catch {
		return true;
	}
}

export type PlannedNonReleaseRestart =
	| { kind: "none" }
	| { kind: "pending"; restartRow: ReturnType<typeof buildRestartRow>; needsSchemaUpgrade: boolean }
	| { kind: "exhausted"; info: RestartExhaustedInfo }
	| { kind: "unavailable"; reason: string };

/**
 * Evaluate whether a newly-proven `proven_not_released` attempt should record a pending
 * `launch_not_released` restart inside the caller's write transaction. Shares the per-input
 * limit with failed/blocked runs and fails closed if cancelled or if an earlier settled run's
 * report is unavailable.
 */
export function planNonReleaseRestart(
	db: DatabaseSync,
	params: {
		factoryRow: StoredFactory;
		attempt: Pick<StoredAttempt, "attempt_id" | "input_id" | "bound_version" | "request_id" | "task_id" | "canonical_checkout" | "checkout_key">;
		canonicalDb: string;
		canonicalCoord: string;
		rawReason: string;
		nowIso: string;
	},
): PlannedNonReleaseRestart {
	const { factoryRow, attempt, canonicalDb, canonicalCoord, rawReason, nowIso } = params;
	const factoryId = factoryRow.factory_id;
	const version = schemaVersion(db);
	const boundResult = readBoundDefinitionForRestart(db, version, factoryRow, attempt.bound_version);
	const boundDefinition = boundResult.ok ? boundResult.definition : undefined;
	const maxRestarts = readRestartLimit(boundDefinition);
	if (!boundDefinition || maxRestarts < 1) return { kind: "none" };
	if (hasPendingRestartForInput(db, factoryId, attempt.input_id, version)) return { kind: "none" };
	if (isPreReleaseAttemptCancelled(db, attempt, factoryRow, canonicalDb, canonicalCoord)) return { kind: "none" };
	const used = countRestartsForInput(db, factoryId, attempt.input_id, version);
	const reason = sanitizeOperatorText(rawReason, 512, [canonicalDb, canonicalCoord, attempt.canonical_checkout, homedir(), tmpdir()]) || "launch failed before release";
	if (used >= maxRestarts) {
		return {
			kind: "exhausted",
			info: {
				used_restarts: used,
				max_restarts: maxRestarts,
				trigger: "launch_not_released",
				reason,
			},
		};
	}
	const inputAttempts = db.prepare(
		`SELECT attempt_id, state, task_id FROM factory_attempts WHERE factory_id = ? AND input_id = ? ORDER BY created_at ASC, rowid ASC`,
	).all(factoryId, attempt.input_id) as Array<{ attempt_id: string; state: string; task_id: string }>;
	const lookup = lookupRestartReportForAttemptLaunch(db, factoryId, attempt.input_id, version, {
		retryPriorAttemptId: attempt.attempt_id,
		attempts: inputAttempts,
	});
	const resolved = resolveRestartReportLookup({
		lookup,
		definition: boundDefinition,
		boundVersion: attempt.bound_version,
		canonicalCheckout: attempt.canonical_checkout,
		factoryDbPath: canonicalDb,
		coordDbPath: canonicalCoord,
	});
	if (resolved.kind === "unavailable") {
		return { kind: "unavailable", reason: resolved.reason };
	}
	const restartRow = buildRestartRow({
		restart_id: `rst-${randomUUID()}`,
		factory_id: factoryId,
		input_id: attempt.input_id,
		from_attempt_id: attempt.attempt_id,
		restart_seq: used + 1,
		max_restarts: maxRestarts,
		trigger: "launch_not_released",
		reason,
		state: "pending",
		launched_attempt_id: null,
		created_at: nowIso,
		updated_at: nowIso,
	});
	return {
		kind: "pending",
		restartRow,
		needsSchemaUpgrade: version < FACTORY_STORAGE_VERSION,
	};
}

export function insertPendingNonReleaseRestart(
	db: DatabaseSync,
	planned: Extract<PlannedNonReleaseRestart, { kind: "pending" }>,
): void {
	if (planned.needsSchemaUpgrade) {
		ensureCurrentSchema(db);
	}
	const { restartRow } = planned;
	db.prepare(
		`INSERT INTO factory_restarts (
			restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts,
			trigger, reason, state, launched_attempt_id, created_at, updated_at, record_digest
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		restartRow.restart_id,
		restartRow.factory_id,
		restartRow.input_id,
		restartRow.from_attempt_id,
		restartRow.restart_seq,
		restartRow.max_restarts,
		restartRow.trigger,
		restartRow.reason,
		restartRow.state,
		restartRow.launched_attempt_id,
		restartRow.created_at,
		restartRow.updated_at,
		restartRow.record_digest,
	);
}

import { readNodeSuccessions } from "../bootstrap/succession-store.ts";

function attemptHasUncertainRecovery(attempt: StoredAttempt): boolean {
	try {
		const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
		if (!existsSync(sessionDir)) return false;
		if (readNodeSuccessions(sessionDir, attempt.task_id).some(rec => rec.phase === "uncertain" || rec.checkout_hold_settled === true)) {
			return true;
		}
		for (const name of readdirSync(sessionDir)) {
			if (!name.endsWith(".escalation.json")) continue;
			const raw = JSON.parse(readFileSync(join(sessionDir, name), "utf8")) as { phase?: unknown; checkout_hold_settled?: unknown };
			if (raw.phase === "uncertain" || raw.checkout_hold_settled === true) return true;
		}
		return false;
	} catch {
		return true;
	}
}

async function retryPriorReleasedCheckoutHolds(
	bootstrap: FactoryBootstrapService,
	view: { attempts: ReadonlyArray<{ attempt_id: string; task_id: string; canonical_checkout: string; release_authorized: boolean; state: string }> },
	keptDiagnostics: RetirementDiagnostic[],
): Promise<void> {
	if (!bootstrap.releaseFactoryCheckoutHolds) return;
	for (const item of view.attempts) {
		if (!item.release_authorized || (item.state !== "cleared" && item.state !== "settled")) continue;
		try {
			const retired = await bootstrap.releaseFactoryCheckoutHolds(item.task_id, item.canonical_checkout);
			for (const err of retired.errors) keptDiagnostics.push({ attempt_id: item.attempt_id, task_id: item.task_id, reason: `checkout hold retirement failed: ${err}` });
			for (const hold of retired.kept) keptDiagnostics.push({ attempt_id: item.attempt_id, task_id: item.task_id, reason: `checkout hold kept for ${hold.node_id} (${hold.instance_id}): ${hold.reason}` });
		} catch (error) {
			keptDiagnostics.push({ attempt_id: item.attempt_id, task_id: item.task_id, reason: `checkout hold retirement failed: ${errorMessage(error)}` });
		}
	}
}

export async function settleRun(ctx: SettlementContext, request: SettleRun): Promise<SettleRunResult> {
	const { path, coordPath, bootstrap, atLaunchCommit, inspectFactory } = ctx;
	if (!bootstrap.settlementObservations) throw new Error("Factory settlement runtime is unavailable");
	const factoryId = validateToken(request.factory_id, "factory_id");
	request.assertAuthority?.();
	// Settlement is judged from the same fenced evidence as inspection: contradictory or missing evidence never settles.
	const view = inspectFactory(factoryId);
	if (view.uncertainty.length > 0) return { settled: false, reason: `Evidence is uncertain: ${view.uncertainty.join("; ")}` };
	const held = heldReleasedAttempt(view);
	if (!held) {
		const heldFailed = view.attempts.find(item => !item.historical && item.state === "failed_before_release" && !item.release_authorized);
		if (!heldFailed) {
			let keptDiagnostics: RetirementDiagnostic[] = [];
			if (view.attempts.some(item => item.state === "proven_not_released") && hasUnretiredSupersededManagedRun(path, coordPath, factoryId)) {
				const db = openWritableWithCoord(path, coordPath);
				let inTx = false;
				try {
					db.exec("BEGIN IMMEDIATE");
					inTx = true;
					assertLaunchStorageSchema(db, "factory settlement");
					verifyCoordSchemaForRelease(db, coordPath);
					const { factoryRow, manager } = requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
						assertAuthority: request.assertAuthority,
						errorMessage: "Factory settlement requires the current managing session authority",
					});
					keptDiagnostics = retireSupersededNonReleaseManagedRuns(db, {
						factoryId,
						factoryName: factoryRow.name,
						factoryDbPath: realpathSync(path),
						coordDbPath: realpathSync(coordPath),
						bootstrap,
					}).kept;
					request.assertAuthority?.();
					if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Settlement authority changed before commit");
					db.exec("COMMIT");
					inTx = false;
				} catch (error) {
					if (inTx) { try { db.exec("ROLLBACK"); } catch { /* already finished */ } }
					throw error;
				} finally { db.close(); }
			}
			// Repeatable retry of checkout-hold retirement for every already cleared/settled attempt.
			await retryPriorReleasedCheckoutHolds(bootstrap, view, keptDiagnostics);
			return {
				settled: false,
				reason: keptDiagnostics.length > 0
					? `No released attempt holds capacity (${keptDiagnostics.map(k => `${k.task_id}: ${k.reason}`).join("; ")})`
					: "No released attempt holds capacity",
				...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
			};
		}
		atLaunchCommit?.("pre_release_settle_before_tx");
		const db = openWritableWithCoord(path, coordPath);
		let inTx = false;
		try {
			db.exec("BEGIN IMMEDIATE");
			inTx = true;
			assertLaunchStorageSchema(db, "factory settlement");
			verifyCoordSchemaForRelease(db, coordPath);
			const { factoryRow, manager } = requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
				assertAuthority: request.assertAuthority,
				errorMessage: "Factory settlement requires the current managing session authority",
			});
			const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(heldFailed.attempt_id) as StoredAttempt | undefined;
			if (!raw) throw new Error("Failed pre-release attempt is missing");
			const attempt = validateAttemptRow(raw);
			if (attempt.factory_id !== factoryId || attempt.state !== "failed_before_release" || attempt.release_authorized !== 0 || attempt.release_authorized_at !== null || attempt.release_token_digest !== null || attempt.release_nonce_digest !== null) {
				throw new Error("Failed pre-release attempt changed before commit");
			}
			const fHold = selectFactoryHold(db, factoryId);
			const cHold = selectCheckoutHold(db, attempt.canonical_checkout);
			const mRun = selectManagedRunByTaskId(db, attempt.task_id);
			const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?").get(attempt.input_id) as StoredInput | undefined;
			if (!fHold || !cHold || !mRun || !inputRaw) throw new Error("Required durable hold or input records are missing");
			const input = verifyInputRow(inputRaw);
			const canonicalDb = realpathSync(path);
			const canonicalCoord = realpathSync(coordPath);
			if (!hasConsistentUnreleasedHoldBinding({
				attempt,
				input,
				fHold,
				cHold,
				mRun,
				factoryId,
				factoryName: factoryRow.name,
				canonicalDb,
				expectedHoldState: "failed_before_release",
			})) {
				throw new Error("Pre-release non-release evidence contradicts durable holds or run association");
			}
			const proof = checkSelfSessionPreReleaseNonRelease(attempt, factoryId, factoryRow.name, canonicalDb, canonicalCoord, bootstrap);
			if (!proof.ok) {
				db.exec("ROLLBACK");
				inTx = false;
				return { settled: false, reason: `Launch failed before release and non-release is not yet proven: ${proof.reason}` };
			}
			const priorError = attempt.error;
			const nowIso = new Date().toISOString();
			const next = buildAttemptRow({ ...attempt, state: "proven_not_released", error: PROVEN_NON_RELEASE_ERROR, updated_at: nowIso });
			db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ? AND state = 'failed_before_release' AND release_authorized = 0")
				.run(next.state, next.error, next.updated_at, next.record_digest, next.attempt_id);
			const planned = planNonReleaseRestart(db, {
				factoryRow,
				attempt: next,
				canonicalDb,
				canonicalCoord,
				rawReason: priorError ?? "launch failed before release",
				nowIso,
			});
			let restartPending: SettleRunResult["restart_pending"];
			let restartExhausted: RestartExhaustedInfo | undefined;
			let restartUnavailableReason: string | undefined;
			if (planned.kind === "pending") {
				insertPendingNonReleaseRestart(db, planned);
				restartPending = {
					restart_id: planned.restartRow.restart_id,
					restart_seq: planned.restartRow.restart_seq,
					max_restarts: planned.restartRow.max_restarts,
					trigger: planned.restartRow.trigger,
				};
			} else if (planned.kind === "exhausted") {
				restartExhausted = planned.info;
			} else if (planned.kind === "unavailable") {
				restartUnavailableReason = planned.reason;
			}
			request.assertAuthority?.();
			if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Settlement authority changed before commit");
			db.exec("COMMIT");
			inTx = false;
			const reason = restartPending
				? `Attempt ${attempt.attempt_id} is proven not released; restart ${restartPending.restart_seq}/${restartPending.max_restarts} (${restartTriggerLabel(restartPending.trigger)}) is pending`
				: restartExhausted
					? `Attempt ${attempt.attempt_id} is proven not released and restart limit is used up (${restartExhausted.used_restarts}/${restartExhausted.max_restarts}); eligible for /factory retry ${factoryId} ${attempt.input_id} ${attempt.attempt_id}`
					: restartUnavailableReason
						? `Attempt ${attempt.attempt_id} is proven not released; automatic restart skipped (${restartUnavailableReason}); eligible for /factory retry ${factoryId} ${attempt.input_id} ${attempt.attempt_id}`
						: `Attempt ${attempt.attempt_id} is proven not released and eligible for /factory retry ${factoryId} ${attempt.input_id} ${attempt.attempt_id}`;
			return {
				settled: false,
				proven_not_released: true,
				reason,
				...(restartPending ? { restart_pending: restartPending } : {}),
				...(restartUnavailableReason ? { restart_unavailable_reason: restartUnavailableReason } : {}),
				...(restartExhausted ? { restart_exhausted: restartExhausted } : {}),
			};
		} catch (error) {
			if (inTx) { try { db.exec("ROLLBACK"); } catch { /* already finished */ } }
			throw error;
		} finally { db.close(); }
	}
	const db = openWritableWithCoord(path, coordPath);
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		assertLaunchStorageSchema(db, "factory settlement");
		verifyCoordSchemaForRelease(db, coordPath);
		const { factoryRow, manager } = requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
			assertAuthority: request.assertAuthority,
			errorMessage: "Factory settlement requires the current managing session authority",
		});
		const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(held.attempt_id) as StoredAttempt | undefined;
		if (!raw) throw new Error("Settlement target attempt is missing");
		const attempt = validateAttemptRow(raw);
		if (attempt.factory_id !== factoryId || attempt.state !== "released" || attempt.release_authorized !== 1) throw new Error("Settlement target changed before commit");
		const { fHold, cHold } = assertOwnsBothHolds(db, factoryId, attempt, path, "Settlement target", { strictReleased: true });
		const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ? AND factory_id = ?").get(attempt.input_id, factoryId) as StoredInput | undefined;
		if (!inputRaw) throw new Error("Settlement input is missing");
		verifyInputRow(inputRaw);
		if (inputRaw.disposition !== "running") throw new Error(`Settlement input is "${inputRaw.disposition}", not running`);
		// Re-observe inside the write transaction: only evidence read at the commit counts.
		const observed = bootstrap.settlementObservations(attempt.task_id, attempt.canonical_checkout);
		if (observed.execution_settlement.state !== "settled") {
			db.exec("ROLLBACK");
			inTx = false;
			const keptDiagnostics: RetirementDiagnostic[] = [];
			await retryPriorReleasedCheckoutHolds(bootstrap, view, keptDiagnostics);
			return {
				settled: false,
				reason: `Execution is ${observed.execution_settlement.state}: ${observed.execution_settlement.reason}`,
				settlement: { ...observed, capacity_release: "held" },
				...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
			};
		}
		const nowIso = new Date().toISOString();
		const canonicalFactoryDb = realpathSync(path);
		const canonicalCoordDb = realpathSync(coordPath);
		let restartPending: SettleRunResult["restart_pending"];
		let restartUnavailableReason: string | undefined;
		let restartExhausted: RestartExhaustedInfo | undefined;
		let plannedRestartInsert: {
			restartRow: ReturnType<typeof buildRestartRow>;
			reportRow: ReturnType<typeof buildRestartReportRow>;
			needsSchemaUpgrade: boolean;
		} | undefined;
		if (
			(observed.outcome === "failed" || observed.outcome === "blocked")
			&& observed.cancellation.intent === "none"
		) {
			const settleVersion = schemaVersion(db);
			const boundResult = readBoundDefinitionForRestart(db, settleVersion, factoryRow, attempt.bound_version);
			const boundDefinition = boundResult.ok ? boundResult.definition : undefined;
			const maxRestarts = readRestartLimit(boundDefinition);
			const blockedPaths = [canonicalFactoryDb, canonicalCoordDb, attempt.canonical_checkout, homedir(), tmpdir()];
			if (!boundResult.ok) {
				if (settleVersion >= 15) {
					restartUnavailableReason = sanitizeOperatorText(
						`bound definition ${attempt.bound_version} could not be read to check restart policy (${boundResult.reason})`,
						512,
						blockedPaths,
					);
				}
			} else if (
				boundDefinition
				&& maxRestarts >= 1
				&& !hasPendingRestartForInput(db, factoryId, attempt.input_id, settleVersion)
			) {
				if (observed.evidence_unreadable === true) {
					restartUnavailableReason = "settlement evidence is unreadable";
				} else if (observed.resume_risk.length > 0) {
					restartUnavailableReason = sanitizeOperatorText(
						`unresolved resume risk: ${observed.resume_risk.join("; ")}`,
						512,
						blockedPaths,
					);
				} else if (attemptHasUncertainRecovery(attempt)) {
					restartUnavailableReason = "node hold recovery involved unknown effects; automatic restart is suppressed";
				} else {
					const exhaustionCheck = attemptHasExhaustionRequest(db, path, bootstrap, attempt, boundDefinition);
					if (exhaustionCheck.status === "unreadable") {
						restartUnavailableReason = sanitizeOperatorText(exhaustionCheck.reason, 512, blockedPaths);
					} else if (exhaustionCheck.status === "exhausted") {
						restartUnavailableReason = sanitizeOperatorText(
							exhaustionCheck.reason ?? "exhaustion request raised; asks a person instead of restarting",
							512,
							blockedPaths,
						);
					} else if (exhaustionCheck.status === "none") {
						const used = countRestartsForInput(db, factoryId, attempt.input_id, settleVersion);
						const trigger: RestartTrigger = observed.outcome === "blocked" ? "run_blocked" : "run_failed";
						const rawReason = extractRestartObservedReason(observed);
						if (used < maxRestarts) {
							const restartId = `rst-${randomUUID()}`;
							const builtReport = buildPreviousRunReport({
								factoryId,
								inputId: attempt.input_id,
								fromAttemptId: attempt.attempt_id,
								fromTaskId: attempt.task_id,
								boundVersion: attempt.bound_version,
								canonicalCheckout: attempt.canonical_checkout,
								factoryDbPath: canonicalFactoryDb,
								coordDbPath: canonicalCoordDb,
								definition: boundDefinition,
								restartId,
								restartSeq: used + 1,
								maxRestarts,
								outcome: observed.outcome,
								observedReason: rawReason,
							});
							if (!builtReport.ok) {
								restartUnavailableReason = builtReport.reason;
							} else {
								const reason = builtReport.reason || sanitizeOperatorText(rawReason, 512, blockedPaths);
								const restartRow = buildRestartRow({
									restart_id: restartId,
									factory_id: factoryId,
									input_id: attempt.input_id,
									from_attempt_id: attempt.attempt_id,
									restart_seq: used + 1,
									max_restarts: maxRestarts,
									trigger,
									reason: reason || `run outcome is ${observed.outcome}`,
									state: "pending",
									launched_attempt_id: null,
									created_at: nowIso,
									updated_at: nowIso,
								});
								const reportRow = buildRestartReportRow({
									restart_id: restartRow.restart_id,
									factory_id: factoryId,
									input_id: attempt.input_id,
									from_attempt_id: attempt.attempt_id,
									from_task_id: attempt.task_id,
									report_text: builtReport.report.report_text,
									report_digest: builtReport.report.report_digest,
									truncated: builtReport.report.truncated ? 1 : 0,
									created_at: nowIso,
								});
								plannedRestartInsert = {
									restartRow,
									reportRow,
									needsSchemaUpgrade: settleVersion < FACTORY_STORAGE_VERSION,
								};
							}
						} else {
							const builtReasonReport = buildPreviousRunReport({
								factoryId,
								inputId: attempt.input_id,
								fromAttemptId: attempt.attempt_id,
								fromTaskId: attempt.task_id,
								boundVersion: attempt.bound_version,
								canonicalCheckout: attempt.canonical_checkout,
								factoryDbPath: canonicalFactoryDb,
								coordDbPath: canonicalCoordDb,
								definition: boundDefinition,
								restartId: `rst-exhausted-${attempt.attempt_id}`,
								restartSeq: used,
								maxRestarts,
								outcome: observed.outcome,
								observedReason: rawReason,
							});
							const fallbackReason = sanitizeOperatorText(rawReason, 512, blockedPaths);
							const reason = builtReasonReport.ok ? builtReasonReport.reason : fallbackReason;
							restartExhausted = {
								used_restarts: used,
								max_restarts: maxRestarts,
								trigger,
								reason: reason || `run outcome is ${observed.outcome}`,
							};
						}
					}
				}
			}
		}
		const settlementExtra = restartUnavailableReason || restartExhausted
			? {
				...(restartUnavailableReason ? { restart_unavailable_reason: restartUnavailableReason } : {}),
				...(restartExhausted ? { restart_exhausted: restartExhausted } : {}),
			}
			: undefined;
		const next = buildAttemptRow({ ...attempt, state: "settled", error: encodeSettlement(observed, nowIso, { factory_held_at: fHold.held_at, checkout_held_at: cHold.held_at }, settlementExtra), updated_at: nowIso });
		db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ? AND state = 'released'").run(next.state, next.error, next.updated_at, next.record_digest, next.attempt_id);
		const nextInput = buildInputRow({ ...inputRaw, disposition: "settled" });
		db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(nextInput.disposition, nextInput.record_digest, nextInput.input_id);
		db.prepare("DELETE FROM factory_holds WHERE factory_id = ? AND attempt_id = ?").run(factoryId, attempt.attempt_id);
		db.prepare("DELETE FROM coord.checkout_holds WHERE canonical_checkout = ? AND attempt_id = ?").run(attempt.canonical_checkout, attempt.attempt_id);
		// The coordination association is retired with the holds so no other factory on this checkout reads it as an orphan; the attempt row keeps the history.
		db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(attempt.task_id, attempt.attempt_id);
		const keptDiagnostics = retireSupersededNonReleaseManagedRuns(db, {
			factoryId,
			factoryName: factoryRow.name,
			factoryDbPath: canonicalFactoryDb,
			coordDbPath: canonicalCoordDb,
			bootstrap,
			inputId: attempt.input_id,
		}).kept;
		// A settled attempt can no longer act on any request: close what is still open so it is neither answered nor consumed later.
		if (hasRequestTables(db)) fenceAttempt(db, attempt.attempt_id, observed.outcome === "cancelled" ? "cancelled" : observed.outcome === "failed" ? "failed" : "closed");
		if (plannedRestartInsert) {
			if (plannedRestartInsert.needsSchemaUpgrade) {
				ensureCurrentSchema(db);
			}
			ensureRestartReportsTable(db);
			const { restartRow, reportRow } = plannedRestartInsert;
			db.prepare(
				`INSERT INTO factory_restarts (
					restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts,
					trigger, reason, state, launched_attempt_id, created_at, updated_at, record_digest
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				restartRow.restart_id,
				restartRow.factory_id,
				restartRow.input_id,
				restartRow.from_attempt_id,
				restartRow.restart_seq,
				restartRow.max_restarts,
				restartRow.trigger,
				restartRow.reason,
				restartRow.state,
				restartRow.launched_attempt_id,
				restartRow.created_at,
				restartRow.updated_at,
				restartRow.record_digest,
			);
			db.prepare(
				`INSERT INTO factory_restart_reports (
					restart_id, factory_id, input_id, from_attempt_id, from_task_id,
					report_text, report_digest, truncated, created_at, record_digest
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				reportRow.restart_id,
				reportRow.factory_id,
				reportRow.input_id,
				reportRow.from_attempt_id,
				reportRow.from_task_id,
				reportRow.report_text,
				reportRow.report_digest,
				reportRow.truncated,
				reportRow.created_at,
				reportRow.record_digest,
			);
			restartPending = {
				restart_id: restartRow.restart_id,
				restart_seq: restartRow.restart_seq,
				max_restarts: restartRow.max_restarts,
				trigger: restartRow.trigger,
			};
		}
		request.assertAuthority?.();
		if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Settlement authority changed before commit");
		atLaunchCommit?.("settle_before_commit");
		db.exec("COMMIT");
		inTx = false;
		atLaunchCommit?.("settle_after_commit");
		if (bootstrap.releaseFactoryCheckoutHolds) {
			try {
				const retired = await bootstrap.releaseFactoryCheckoutHolds(attempt.task_id, attempt.canonical_checkout);
				for (const err of retired.errors) keptDiagnostics.push({ attempt_id: attempt.attempt_id, task_id: attempt.task_id, reason: `checkout hold retirement failed: ${err}` });
				for (const hold of retired.kept) keptDiagnostics.push({ attempt_id: attempt.attempt_id, task_id: attempt.task_id, reason: `checkout hold kept for ${hold.node_id} (${hold.instance_id}): ${hold.reason}` });
			} catch (error) {
				keptDiagnostics.push({ attempt_id: attempt.attempt_id, task_id: attempt.task_id, reason: `checkout hold retirement failed: ${errorMessage(error)}` });
			}
		}
		await retryPriorReleasedCheckoutHolds(bootstrap, view, keptDiagnostics);
		return {
			settled: true,
			reason: observed.execution_settlement.reason,
			settlement: { ...observed, capacity_release: "released", settled_at: nowIso, ...(settlementExtra ?? {}) },
			...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
			...(restartPending ? { restart_pending: restartPending } : {}),
			...(restartUnavailableReason ? { restart_unavailable_reason: restartUnavailableReason } : {}),
			...(restartExhausted ? { restart_exhausted: restartExhausted } : {}),
		};
	} catch (error) {
		if (inTx) { try { db.exec("ROLLBACK"); } catch { /* already finished */ } }
		throw error;
	} finally { db.close(); }
}

export async function clearHold(ctx: SettlementContext, request: ClearHold): Promise<ClearHoldResult> {
	const { path, coordPath, bootstrap, atLaunchCommit, inspectFactory } = ctx;
	if (typeof request.confirm !== "function") throw new Error("Clearing a hold requires direct human confirmation, not a confirmed flag");
	if (!bootstrap.settlementObservations) throw new Error("Factory settlement runtime is unavailable");
	const factoryId = validateToken(request.factory_id, "factory_id");
	const inputId = validateToken(request.input_id, "input_id");
	const attemptId = validateToken(request.attempt_id, "attempt_id");
	const taskId = validateToken(request.task_id, "task_id");
	// Eligibility is judged from the same fenced evidence as inspection, before the dialog and again after it.
	const eligibleTarget = (): { held: AttemptSummary; target: ClearanceTarget } => {
		request.assertAuthority?.();
		const view = inspectFactory(factoryId);
		const held = view.attempts.find(item => item.attempt_id === attemptId && !item.historical);
		if (!held || held.input_id !== inputId || held.task_id !== taskId) throw new Error("Clearance target is not the run that holds this factory's capacity; inspect again");
		const eligibility = held.clearance_eligibility;
		if (!eligibility?.eligible || !eligibility.holds.factory_held_at || !eligibility.holds.checkout_held_at) throw new Error(`Clearance refused: ${eligibility?.reason ?? "this hold is not eligible for clearance"}`);
		return {
			held,
			target: Object.freeze({
				factory_id: factoryId,
				input_id: inputId,
				attempt_id: attemptId,
				task_id: taskId,
				bound_version: held.bound_version,
				canonical_checkout: held.canonical_checkout,
				holds: { factory_held_at: eligibility.holds.factory_held_at, checkout_held_at: eligibility.holds.checkout_held_at },
				missing_or_contradictory: eligibility.missing_or_contradictory,
				evidence_problems: eligibility.evidence_problems,
				evidence_unreadable: eligibility.evidence_unreadable,
				action: eligibility.action,
				consequences: eligibility.consequences,
			}),
		};
	};
	const first = eligibleTarget();
	const decision = await request.confirm(first.target);
	if (!decision) return { cleared: false, target: first.target };
	const reason = typeof decision.reason === "string" ? decision.reason.trim() : "";
	const evidence = typeof decision.evidence === "string" ? decision.evidence.trim() : "";
	if (!reason || !evidence || decision.acknowledged_unknown_effects !== true) throw new Error("Clearance requires a reason, supporting evidence that the original work cannot resume, and acknowledgement that past effects are unknown");
	const { target } = eligibleTarget();
	if (JSON.stringify(target) !== JSON.stringify(first.target)) throw new Error("The confirmed clearance target changed during confirmation; inspect again");
	const db = openWritableWithCoord(path, coordPath);
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		assertLaunchStorageSchema(db, "factory clearance");
		verifyCoordSchemaForRelease(db, coordPath);
		const { factoryRow, manager } = requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
			assertAuthority: request.assertAuthority,
			errorMessage: "Factory clearance requires the current managing session authority",
		});
		const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(attemptId) as StoredAttempt | undefined;
		if (!raw) throw new Error("Clearance target attempt is missing");
		const attempt = validateAttemptRow(raw);
		if (attempt.factory_id !== factoryId || attempt.input_id !== inputId || attempt.task_id !== taskId || attempt.bound_version !== target.bound_version || attempt.state !== "released" || attempt.release_authorized !== 1) throw new Error("Clearance target identity or eligibility changed before commit");
		const { fHold, cHold } = assertOwnsBothHolds(db, factoryId, attempt, path, "Clearance target");
		if (fHold.held_at !== target.holds.factory_held_at || cHold.held_at !== target.holds.checkout_held_at) throw new Error("Clearance holds changed after confirmation");
		const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ? AND factory_id = ?").get(inputId, factoryId) as StoredInput | undefined;
		if (!inputRaw) throw new Error("Clearance input is missing");
		verifyInputRow(inputRaw);
		if (inputRaw.disposition === "settled" || inputRaw.disposition === "cleared") throw new Error(`Clearance input is already "${inputRaw.disposition}"`);
		// Re-observe inside the write transaction: affirmative evidence that work may resume can never be overcome by confirmation.
		let observed: SettlementObservations;
		// Fail closed: a run that was readable when the dialog was shown and is unreadable at commit is refused. Evidence that was already unreadable when shown is part of what the human accepted.
		try { observed = bootstrap.settlementObservations(taskId, attempt.canonical_checkout); } catch (error) {
			const unreadable = `settlement evidence is unreadable: ${errorMessage(error)}`;
			if (!target.evidence_unreadable) throw new Error(`Clearance refused: the run could not be observed at commit (${errorMessage(error)})`);
			observed = { evidence_unreadable: true, cancellation: { intent: "unknown", error: unreadable }, resource_closure: { state: "unknown", recorded_closed: [], not_recorded_closed: [] }, execution_settlement: { state: "unknown", reason: unreadable }, outcome: "incomplete", resume_risk: [], attention: [] };
		}
		if (observed.evidence_unreadable && !target.evidence_unreadable && observed.resume_risk.length === 0) throw new Error("Clearance refused: the run could not be observed at commit");
		if (observed.resume_risk.length > 0) throw new Error(`Clearance refused: conflicting work may still resume; stop or isolate it first: ${observed.resume_risk.join("; ")}`);
		// Eligibility is recomputed from the commit-time observation: a run that became reliably settled with consistent own records is settled, not cleared.
		const missingNow = [...target.evidence_problems, ...(observed.execution_settlement.state !== "settled" ? [observed.execution_settlement.reason] : [])];
		if (missingNow.length === 0) throw new Error("Clearance refused: execution is now reliably settled and the evidence is consistent; settle the run instead");
		const managedRunRaw = db.prepare("SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").get(taskId, attemptId) as StoredManagedRun | undefined;
		const nowIso = new Date().toISOString();
		const clearance: ClearanceRecord = { cleared_at: nowIso, reason, evidence, acknowledged_unknown_effects: true, prior_input_disposition: inputRaw.disposition, missing_or_contradictory: missingNow, observations: observed, released_holds: target.holds, source_records: { input: { ...inputRaw }, managed_run: managedRunRaw ? { ...managedRunRaw } : null, factory_hold: { ...fHold }, checkout_hold: { ...cHold } } };
		const next = buildAttemptRow({ ...attempt, state: "cleared", error: encodeClearance(clearance), updated_at: nowIso });
		db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ? AND state = 'released'").run(next.state, next.error, next.updated_at, next.record_digest, next.attempt_id);
		const nextInput = buildInputRow({ ...inputRaw, disposition: "cleared" });
		db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(nextInput.disposition, nextInput.record_digest, nextInput.input_id);
		db.prepare("DELETE FROM factory_holds WHERE factory_id = ? AND attempt_id = ?").run(factoryId, attemptId);
		db.prepare("DELETE FROM coord.checkout_holds WHERE canonical_checkout = ? AND attempt_id = ?").run(attempt.canonical_checkout, attemptId);
		db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(taskId, attemptId);
		const keptDiagnostics = retireSupersededNonReleaseManagedRuns(db, {
			factoryId,
			factoryName: factoryRow.name,
			factoryDbPath: realpathSync(path),
			coordDbPath: realpathSync(coordPath),
			bootstrap,
			inputId,
		}).kept;
		// A cleared attempt can no longer act on any request: close what is still open so it is neither answered nor consumed later.
		if (hasRequestTables(db)) fenceAttempt(db, attemptId, "closed");
		request.assertAuthority?.();
		if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Clearance authority changed before commit");
		atLaunchCommit?.("clear_before_commit");
		db.exec("COMMIT");
		inTx = false;
		atLaunchCommit?.("clear_after_commit");
		if (bootstrap.releaseFactoryCheckoutHolds) {
			try {
				const retired = await bootstrap.releaseFactoryCheckoutHolds(taskId, attempt.canonical_checkout);
				for (const err of retired.errors) keptDiagnostics.push({ attempt_id: attemptId, task_id: taskId, reason: `checkout hold retirement failed: ${err}` });
				for (const hold of retired.kept) keptDiagnostics.push({ attempt_id: attemptId, task_id: taskId, reason: `checkout hold kept for ${hold.node_id} (${hold.instance_id}): ${hold.reason}` });
			} catch (error) {
				keptDiagnostics.push({ attempt_id: attemptId, task_id: taskId, reason: `checkout hold retirement failed: ${errorMessage(error)}` });
			}
		}
		return {
			cleared: true,
			target,
			clearance,
			...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
		};
	} catch (error) {
		if (inTx) { try { db.exec("ROLLBACK"); } catch { /* already finished */ } }
		throw error;
	} finally { db.close(); }
}

export async function advanceRun(ctx: SettlementContext, request: AdvanceRun): Promise<AdvanceRunResult> {
	const { path, coordPath, bootstrap } = ctx;
	if (!bootstrap.advanceFactoryRun) throw new Error("Factory run advancement runtime is unavailable");
	const factoryId = validateToken(request.factory_id, "factory_id");
	const verifyTarget = (expected?: { input_id: string; attempt_id: string; task_id: string; bound_version: string }, manifest?: { factory_managed?: FactoryManagedInfo; task_id: string; token: string }): StoredAttempt | undefined => {
		request.assertAuthority?.();
		const authority = requireAuthority(request.authority);
		const db = openWritableWithCoord(path, coordPath);
		try {
			db.exec("BEGIN");
			assertLaunchStorageSchema(db, "factory run advancement");
			verifyCoordSchemaForRelease(db, coordPath);
			const { manager } = requireVerifiedManager(db, factoryId, authority, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Factory run advancement requires the current managing session authority",
			});
			// A stopped factory rejects new admissions and launch starts, never an already-released run.
			const hold = selectFactoryHold(db, factoryId);
			if (!hold || hold.state !== "released") {
				if (expected) throw new Error("Advance target no longer holds released capacity");
				db.exec("COMMIT");
				return undefined;
			}
			const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(hold.attempt_id) as StoredAttempt | undefined;
			if (!raw) throw new Error("Advance target attempt is missing");
			const attempt = validateAttemptRow(raw);
			if (attempt.factory_id !== factoryId || attempt.state !== "released" || attempt.release_authorized !== 1) {
				throw new Error("Advance target identity or release eligibility changed");
			}
			if (expected && (
				attempt.input_id !== expected.input_id
				|| attempt.attempt_id !== expected.attempt_id
				|| attempt.task_id !== expected.task_id
				|| attempt.bound_version !== expected.bound_version
			)) {
				throw new Error("Advance target changed before step execution");
			}
			assertOwnsBothHolds(db, factoryId, attempt, path, "Advance target", { strictReleased: true });
			const checkoutIdentity = resolveCheckoutIdentity(attempt.canonical_checkout);
			if (checkoutIdentity.checkout_key !== attempt.checkout_key) {
				throw new Error("Advance target physical checkout identity changed");
			}
			if (manifest) {
				const meta = manifest.factory_managed;
				if (
					!meta
					|| meta.factory_id !== factoryId
					|| meta.input_id !== attempt.input_id
					|| meta.attempt_id !== attempt.attempt_id
					|| meta.bound_version !== attempt.bound_version
					|| manifest.task_id !== attempt.task_id
					|| meta.request_id !== attempt.request_id
					|| meta.state_db_path !== realpathSync(path)
					|| meta.coord_db_path !== realpathSync(coordPath)
					|| !attempt.release_token_digest
					|| digest(manifest.token) !== attempt.release_token_digest
					|| (meta.canonical_checkout !== undefined && meta.canonical_checkout !== attempt.canonical_checkout)
					|| (meta.checkout_key !== undefined && meta.checkout_key !== attempt.checkout_key)
				) {
					throw new Error("Advance target run/session binding changed before step execution");
				}
			}
			request.assertAuthority?.();
			if (!authorityMatches(manager, requireAuthority(request.authority))) {
				throw new Error("Factory run advancement authority changed before step execution");
			}
			db.exec("COMMIT");
			return attempt;
		} catch (error) {
			try { db.exec("ROLLBACK"); } catch { /* already finished */ }
			throw error;
		} finally {
			db.close();
		}
	};
	const attempt = verifyTarget();
	if (!attempt) {
		return { advanced: false, committed: 0, finalized: 0, reason: "No released run holds capacity" };
	}
	const expected = {
		input_id: attempt.input_id,
		attempt_id: attempt.attempt_id,
		task_id: attempt.task_id,
		bound_version: attempt.bound_version,
	};
	const result = await bootstrap.advanceFactoryRun(
		attempt.task_id,
		manifest => { verifyTarget(expected, manifest); },
		attempt.canonical_checkout,
		request.signal,
	);
	return { ...result, task_id: attempt.task_id };
}

export async function recoverNodeHold(ctx: SettlementContext, request: RecoverNodeHold): Promise<RecoverNodeHoldResult> {
	const { path, coordPath, bootstrap } = ctx;
	if (!bootstrap.recoverFactoryNodeHold) throw new Error("Factory node hold recovery runtime is unavailable");
	const factoryId = validateToken(request.factory_id, "factory_id");
	const inputId = validateToken(request.input_id, "input_id");
	const attemptId = validateToken(request.attempt_id, "attempt_id");
	const taskId = validateToken(request.task_id, "task_id");
	const nodeId = typeof request.node_id === "string" ? request.node_id.trim() : "";
	if (!nodeId) throw new Error("recover_node_hold requires a non-empty node_id");
	const verifyTarget = (expected?: { input_id: string; attempt_id: string; task_id: string; bound_version: string }, manifest?: { factory_managed?: FactoryManagedInfo; task_id: string; token: string }): StoredAttempt => {
		request.assertAuthority?.();
		const authority = requireAuthority(request.authority);
		const db = openWritableWithCoord(path, coordPath);
		try {
			db.exec("BEGIN");
			assertLaunchStorageSchema(db, "factory node hold recovery");
			verifyCoordSchemaForRelease(db, coordPath);
			const { manager } = requireVerifiedManager(db, factoryId, authority, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Factory node hold recovery requires the current managing session authority",
			});
			const hold = selectFactoryHold(db, factoryId);
			if (!hold || hold.state !== "released" || hold.attempt_id !== attemptId) {
				throw new Error("Node hold recovery target no longer holds released capacity");
			}
			const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(attemptId) as StoredAttempt | undefined;
			if (!raw) throw new Error("Node hold recovery target attempt is missing");
			const attempt = validateAttemptRow(raw);
			if (attempt.factory_id !== factoryId || attempt.input_id !== inputId || attempt.task_id !== taskId || attempt.state !== "released" || attempt.release_authorized !== 1) {
				throw new Error("Node hold recovery target identity or release eligibility changed");
			}
			if (expected && (
				attempt.input_id !== expected.input_id
				|| attempt.attempt_id !== expected.attempt_id
				|| attempt.task_id !== expected.task_id
				|| attempt.bound_version !== expected.bound_version
			)) {
				throw new Error("Node hold recovery target changed before step execution");
			}
			assertOwnsBothHolds(db, factoryId, attempt, path, "Node hold recovery target", { strictReleased: true });
			const checkoutIdentity = resolveCheckoutIdentity(attempt.canonical_checkout);
			if (checkoutIdentity.checkout_key !== attempt.checkout_key) {
				throw new Error("Node hold recovery target physical checkout identity changed");
			}
			if (manifest) {
				const meta = manifest.factory_managed;
				if (
					!meta
					|| meta.factory_id !== factoryId
					|| meta.input_id !== attempt.input_id
					|| meta.attempt_id !== attempt.attempt_id
					|| meta.bound_version !== attempt.bound_version
					|| manifest.task_id !== attempt.task_id
					|| meta.request_id !== attempt.request_id
					|| meta.state_db_path !== realpathSync(path)
					|| meta.coord_db_path !== realpathSync(coordPath)
					|| !attempt.release_token_digest
					|| digest(manifest.token) !== attempt.release_token_digest
					|| (meta.canonical_checkout !== undefined && meta.canonical_checkout !== attempt.canonical_checkout)
					|| (meta.checkout_key !== undefined && meta.checkout_key !== attempt.checkout_key)
				) {
					throw new Error("Node hold recovery target run/session binding changed before step execution");
				}
			}
			request.assertAuthority?.();
			if (!authorityMatches(manager, requireAuthority(request.authority))) {
				throw new Error("Factory node hold recovery authority changed before step execution");
			}
			db.exec("COMMIT");
			return attempt;
		} catch (error) {
			try { db.exec("ROLLBACK"); } catch { /* already finished */ }
			throw error;
		} finally {
			db.close();
		}
	};
	const attempt = verifyTarget();
	const expected = {
		input_id: attempt.input_id,
		attempt_id: attempt.attempt_id,
		task_id: attempt.task_id,
		bound_version: attempt.bound_version,
	};
	return bootstrap.recoverFactoryNodeHold(
		attempt.task_id,
		nodeId,
		manifest => { verifyTarget(expected, manifest); },
		attempt.canonical_checkout,
		request.signal,
	);
}

export async function cancelRun(ctx: SettlementContext, request: CancelRun): Promise<CancelRunResult> {
	const { path, coordPath, bootstrap } = ctx;
	if (typeof request.confirm !== "function") throw new Error("Factory cancellation requires direct human confirmation, not a confirmed flag");
	if (!bootstrap.cancelFactoryRun) throw new Error("Factory cancellation runtime is unavailable");
	const factoryId = validateToken(request.factory_id, "factory_id");
	const inputId = validateToken(request.input_id, "input_id");
	const attemptId = validateToken(request.attempt_id, "attempt_id");
	const taskId = validateToken(request.task_id, "task_id");
	let target: FactoryCancellationTarget | undefined;
	const authorized = (write?: (attempt: StoredAttempt, db: DatabaseSync) => void) => {
		request.assertAuthority?.();
		const authority = requireAuthority(request.authority);
		const db = openWritableWithCoord(path, coordPath);
		try {
			db.exec("BEGIN IMMEDIATE");
			assertLaunchStorageSchema(db, "factory cancellation");
			verifyCoordSchemaForRelease(db, coordPath);
			const { manager } = requireVerifiedManager(db, factoryId, authority, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Factory cancellation requires the current managing session authority",
			});
			const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(attemptId) as StoredAttempt | undefined;
			if (!raw) throw new Error("Cancellation target attempt is missing");
			const attempt = validateAttemptRow(raw);
			if (attempt.factory_id !== factoryId || attempt.input_id !== inputId || attempt.task_id !== taskId || attempt.state !== "released" || attempt.release_authorized !== 1) throw new Error("Cancellation target identity or release eligibility changed");
			assertOwnsBothHolds(db, factoryId, attempt, path, "Cancellation target", { strictReleased: true });
			const checkoutIdentity = resolveCheckoutIdentity(attempt.canonical_checkout);
			if (checkoutIdentity.checkout_key !== attempt.checkout_key) throw new Error("Cancellation target physical checkout identity changed");
			request.assertAuthority?.();
			if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Cancellation authority changed before intent commit");
			write?.(attempt, db);
			db.exec("COMMIT");
			return attempt;
		} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already committed */ } throw error; }
		finally { db.close(); }
	};
	const attempt = authorized();
	target = Object.freeze({ factory_id: factoryId, input_id: inputId, attempt_id: attemptId, task_id: taskId, bound_version: attempt.bound_version, consequences: "Cancel this exact run, including parked nodes and future revisions. In-flight tools may still act. This does not close tabs, prove settlement, undo effects, or release either capacity hold." });
	if (!(await request.confirm(target))) return { cancelled: false, target };
	authorized();
	await bootstrap.cancelFactoryRun(taskId, (manifest, writeIntent) => authorized((current, db) => {
		const meta = manifest.factory_managed;
		if (
			!meta
			|| meta.factory_id !== factoryId
			|| meta.input_id !== inputId
			|| meta.attempt_id !== attemptId
			|| meta.bound_version !== target!.bound_version
			|| manifest.task_id !== taskId
			|| meta.request_id !== current.request_id
			|| meta.state_db_path !== realpathSync(path)
			|| meta.coord_db_path !== realpathSync(coordPath)
			|| !current.release_token_digest
			|| digest(manifest.token) !== current.release_token_digest
			|| (meta.canonical_checkout !== undefined && meta.canonical_checkout !== current.canonical_checkout)
			|| (meta.checkout_key !== undefined && meta.checkout_key !== current.checkout_key)
		) throw new Error("Cancellation run/session binding changed before intent commit");
		// Cancellation and a racing response are ordered by this one transaction: the fence closes pending requests and voids unconsumed responses.
		if (hasRequestTables(db)) fenceAttempt(db, attemptId, "cancelled");
		writeIntent();
	}), attempt.canonical_checkout);
	return { cancelled: true, target };
}
