/**
 * Independent append-only workflow for human post-settlement **Outcome records** (`factory_input_outcomes`, SQLite v14).
 *
 * Hard boundaries:
 * - Strictly human-only (never registered as a dispatcher LLM tool or `factory_inspect` action).
 * - Accepts only `settled` or `cleared` inputs; in-flight and discarded inputs are rejected.
 * - Append-only INSERTs with monotonic `seq` per `(factory_id, input_id)`. Latest `seq` supersedes earlier
 *   records for display while all history rows are preserved.
 * - Never writes to `factory_inputs`, `factory_attempts`, `factory_holds`, `factory_state`, `factory_controls`,
 *   or coordination tables — recording an outcome can never change settlement, admission, or routing.
 */
import { randomUUID } from "node:crypto";
import {
	buildInputOutcomeRow,
	FACTORY_STORAGE_VERSION,
	INPUT_OUTCOME_KINDS,
	isInputOutcomeKind,
	isInputOutcomeEligible,
	MISSING_OUTCOME_TABLE_ERROR,
	validateInputOutcomeRow,
	validateInputRow,
	type InputDisposition,
	type InputOutcomeKind,
	type StoredFactory,
	type StoredInput,
	type StoredInputOutcome,
} from "../bootstrap/factory-records.ts";
import {
	deletionActorLabel,
	ensureCurrentSchema,
	formatDeletedFactoryError,
	hasTable,
	hasPendingRestartForInput,
	openWritableDb,
	schemaVersion,
	selectDeletion,
	validateToken,
	verifyStoredFactory,
} from "./storage.ts";

export const MAX_OUTCOME_NOTE_BYTES = 4096;
export const MAX_OUTCOME_RECORDED_BY_BYTES = 256;
const MAX_SEQ_RETRY_ATTEMPTS = 5;

export interface RecordOutcome {
	action: "record_outcome";
	factory_id: string;
	input_id: string;
	outcome: InputOutcomeKind;
	note?: string;
	/** Explicit human-caller gate; non-human callers are rejected. */
	caller: "human";
	/** Human actor label recorded with the row (e.g. `human:<session-id>`). */
	recorded_by?: string;
}

export interface RecordOutcomeResult {
	outcome: StoredInputOutcome;
	factory_id: string;
	factory_name: string;
	input_id: string;
	/** Settlement disposition of the input, kept strictly separate from the outcome record. */
	disposition: InputDisposition;
	/** Previous highest `seq` superseded by this record, or `null` for the first outcome on the input. */
	supersedes_seq: number | null;
	history_count: number;
}

export interface OutcomesContext {
	path: string;
}

function validateOutcomeNote(raw: unknown): string | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "string") {
		throw new Error("Outcome note must be a string");
	}
	if (!raw.isWellFormed() || raw.includes("\0")) {
		throw new Error("Outcome note contains invalid characters");
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0) return null;
	if (Buffer.byteLength(trimmed, "utf8") > MAX_OUTCOME_NOTE_BYTES) {
		throw new Error(`Outcome note exceeds maximum size of ${MAX_OUTCOME_NOTE_BYTES} bytes`);
	}
	return trimmed;
}

function validateRecordedBy(raw: unknown): string {
	if (raw === undefined || raw === null) return "human";
	if (typeof raw !== "string") {
		throw new Error("Outcome recorded_by must be a non-empty string");
	}
	const trimmed = raw.trim();
	if (trimmed.length === 0 || !trimmed.isWellFormed() || trimmed.includes("\0")) {
		throw new Error("Outcome recorded_by must be a non-empty string without NUL bytes");
	}
	if (Buffer.byteLength(trimmed, "utf8") > MAX_OUTCOME_RECORDED_BY_BYTES) {
		throw new Error(`Outcome recorded_by exceeds maximum size of ${MAX_OUTCOME_RECORDED_BY_BYTES} bytes`);
	}
	return trimmed;
}

function isUniqueSeqConflict(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as { errcode?: number }).errcode;
	const msg = error.message;
	return (code === 2067 || code === 19 || msg.includes("UNIQUE constraint failed"))
		&& msg.includes("factory_input_outcomes");
}

/**
 * Append a post-settlement human outcome record for a settled or cleared factory input.
 *
 * `BEGIN IMMEDIATE` + SQLite `busy_timeout` serialize concurrent writers before `MAX(seq)` is read;
 * the bounded retry on `UNIQUE` conflicts against `factory_input_outcomes` is kept strictly as
 * defence in depth (not exercised under normal SQLite serialization).
 */
export function recordInputOutcome(ctx: OutcomesContext, request: RecordOutcome): RecordOutcomeResult {
	if (request.caller !== "human") {
		throw new Error("Recording an outcome is human-only; rejected for a non-human caller");
	}
	const factoryId = validateToken(request.factory_id, "factory_id");
	const inputId = validateToken(request.input_id, "input_id");
	if (!isInputOutcomeKind(request.outcome)) {
		throw new Error(`Invalid outcome ${JSON.stringify(request.outcome)}; expected one of: ${INPUT_OUTCOME_KINDS.join(", ")}`);
	}
	const note = validateOutcomeNote(request.note);
	const recordedBy = validateRecordedBy(request.recorded_by);

	const db = openWritableDb(ctx.path, false);
	if (!db) {
		throw new Error(`Factory not found: ${factoryId}`);
	}

	try {
		for (let attempt = 1; attempt <= MAX_SEQ_RETRY_ATTEMPTS; attempt += 1) {
			let inTx = false;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;

				const initialVersion = schemaVersion(db);
				if (initialVersion === 0) {
					throw new Error(`Factory not found: ${factoryId}`);
				}
				if (initialVersion < FACTORY_STORAGE_VERSION) {
					ensureCurrentSchema(db);
				}
				if (!hasTable(db, "factory_input_outcomes")) {
					throw new Error(MISSING_OUTCOME_TABLE_ERROR);
				}

				const factoryRow = db.prepare(
					"SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?",
				).get(factoryId) as StoredFactory | undefined;
				if (!factoryRow) {
					throw new Error(`Factory not found: ${factoryId}`);
				}
				verifyStoredFactory(factoryRow);

				// Defence-in-depth deletion check: `guardFactoryMutation` (`sync_mutate` in `factory/operations.ts`)
				// already rejects deleted factories before reaching this workflow; this check protects direct callers.
				const currentVersion = schemaVersion(db);
				const deletion = selectDeletion(db, factoryId, currentVersion);
				if (deletion) {
					throw formatDeletedFactoryError(factoryRow, deletion.deleted_at, deletionActorLabel(deletion));
				}

				const inputRow = db.prepare(
					"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? AND input_id = ?",
				).get(factoryId, inputId) as StoredInput | undefined;
				if (!inputRow) {
					throw new Error(`Factory input not found: ${inputId} (factory ${factoryId})`);
				}
				validateInputRow(inputRow);

				const disposition = inputRow.disposition as InputDisposition;
				const pendingRestart = hasPendingRestartForInput(db, factoryId, inputId, currentVersion);
				if (!isInputOutcomeEligible({ disposition, has_pending_restart: pendingRestart })) {
					const hasEarlierSettledAttempt = !pendingRestart
						&& (disposition === "running" || disposition === "launching")
						&& db.prepare(
							"SELECT 1 FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'settled' LIMIT 1",
						).get(factoryId, inputId) !== undefined;
					throw new Error(
						pendingRestart
							? `Cannot record outcome for input ${inputId} while a restart is pending`
							: hasEarlierSettledAttempt
								? `Cannot record outcome for input ${inputId} in disposition "${disposition}" (a restart is ${disposition}): only settled or cleared inputs accept outcome records`
								: `Cannot record outcome for input ${inputId} in disposition "${disposition}": only settled or cleared inputs accept outcome records`,
					);
				}

				const existingRows = db.prepare(
					"SELECT outcome_id, factory_id, input_id, outcome, note, recorded_at, recorded_by, seq, record_digest FROM factory_input_outcomes WHERE factory_id = ? AND input_id = ? ORDER BY seq ASC",
				).all(factoryId, inputId) as unknown as StoredInputOutcome[];
				for (let idx = 0; idx < existingRows.length; idx++) {
					const verified = validateInputOutcomeRow(existingRows[idx]!);
					if (verified.seq !== idx + 1) {
						throw new Error(`Factory outcome history corruption detected for input ${inputId}: expected seq ${idx + 1}, found ${verified.seq}`);
					}
				}
				const prevSeq = existingRows.length;
				const seq = prevSeq + 1;

				const row = buildInputOutcomeRow({
					outcome_id: randomUUID(),
					factory_id: factoryId,
					input_id: inputId,
					outcome: request.outcome,
					note,
					recorded_at: new Date().toISOString(),
					recorded_by: recordedBy,
					seq,
				});

				db.prepare(
					"INSERT INTO factory_input_outcomes (outcome_id, factory_id, input_id, outcome, note, recorded_at, recorded_by, seq, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				).run(
					row.outcome_id,
					row.factory_id,
					row.input_id,
					row.outcome,
					row.note,
					row.recorded_at,
					row.recorded_by,
					row.seq,
					row.record_digest,
				);

				db.exec("COMMIT");
				inTx = false;

				return {
					outcome: row,
					factory_id: factoryRow.factory_id,
					factory_name: factoryRow.name,
					input_id: inputRow.input_id,
					disposition,
					supersedes_seq: prevSeq > 0 ? prevSeq : null,
					history_count: seq,
				};
			} catch (error) {
				if (inTx) {
					try { db.exec("ROLLBACK"); } catch { /* Ignore rollback failure after error. */ }
				}
				if (attempt < MAX_SEQ_RETRY_ATTEMPTS && isUniqueSeqConflict(error)) {
					continue;
				}
				throw error;
			}
		}
		throw new Error(`Unable to assign outcome sequence for input ${inputId} after ${MAX_SEQ_RETRY_ATTEMPTS} concurrent retries`);
	} finally {
		db.close();
	}
}
