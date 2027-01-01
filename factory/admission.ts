import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
	buildInputRow,
	buildRestartRow,
	buildStateRow,
	inputRecordDigest,
	isInputQueued,
	type StoredAttempt,
	type StoredFactory,
	type StoredInput,
	type StoredRestart,
	type StoredState,
} from "../bootstrap/factory-records.ts";
import { inTransaction } from "../bootstrap/factory-requests.ts";
import { pathEntryExists, readRegularJsonNoSymlink } from "../bootstrap/session-store.ts";
import { authorityMatches, requireAuthority, type ManagerAuthority } from "./authority.ts";
import {
	hasConsistentUnreleasedHoldBinding,
	selectAttemptsWithTokens,
	verifyAttemptRow,
	verifyHistoricalNonReleaseRun,
} from "./settlement.ts";
import {
	assertFactoryMutable,
	assertFactoryNotDeleted,
	decodeStoredAttemptRow,
	decodeStoredInputRow,
	digest,
	ensureCurrentSchema,
	FACTORY_STORAGE_VERSION,
	hasAcceptedInputs,
	isFactoryStopped,
	loadFactoryVersionCatalog,
	isReplacedDiscardedRestart,
	openPreflightConnection,
	openWritableDb,
	openWritableWithCoord,
	requireVerifiedManager,
	restartTriggerLabel,
	schemaVersion,
	selectCheckoutHold,
	selectFactoryHold,
	selectManagedRunByTaskId,
	selectManager,
	selectManagerRelease,
	selectPendingRestartForInput,
	selectPendingRestartInputIds,
	selectRestartRowsForInput,
	selectState,
	toPendingRestartView,
	toRestartRecordView,
	unmanagedFactoryError,
	validateToken,
	verifyCoordSchemaForRelease,
	verifyEstablishedState,
	verifyInputRow,
	verifyStoredFactory,
	type AttemptSummary,
	type CommitBoundary,
	type Identity,
	type InputReceipt,
	type NonReleaseEvidenceReader,
	type PendingRestartView,
} from "./storage.ts";
import { sanitizeOperatorText } from "./viewer/sanitize.ts";

export const MAX_BRIEF_BYTES = 16 * 1024;
export const MAX_QUEUED_INPUTS = 32;
export const MAX_REFERENCE_BYTES = 256;

export type Submit = {
	action: "submit";
	factory_id: string;
	reference: string;
	brief: string;
	authority: ManagerAuthority;
	/** For a file run, admit only the version returned by publication. */
	expected_version?: string;
};

export type DiscardTarget = Readonly<{
	factory_id: string;
	input_id: string;
	reference: string;
	queue_position: number;
	queue_position_kind: "waiting" | "acceptance";
	/** Permanent acceptance queue number (never the waiting ordinal). */
	queue_number: number;
	bound_version: string;
	consequences: string;
	discard_kind?: "queued_input" | "pending_restart" | "failed_launch";
	pending_restart?: PendingRestartView;
	failed_attempt?: Readonly<{
		attempt_id: string;
		task_id: string;
		request_id: string;
		state: "proven_not_released";
		cause?: string;
	}>;
}>;

export type DiscardInput = {
	action: "discard";
	factory_id: string;
	input_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	confirm: (target: DiscardTarget) => Promise<boolean>;
};

export interface AdmissionContext {
	path: string;
	coordPath?: string;
	bootstrap?: NonReleaseEvidenceReader;
	atCommit?: CommitBoundary;
}

export function validateSubmissionReference(value: unknown): string {
	return validateToken(value, "reference", MAX_REFERENCE_BYTES);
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

/** Active attempts are not waiting, except for a proven non-release that still needs explicit retry or a settled input with a pending Restart. */
export function waitingInputs<T extends Pick<StoredInput, "input_id" | "disposition">>(
	inputs: readonly T[],
	attempts: readonly Pick<AttemptSummary, "input_id" | "state">[],
	pendingRestartInputIds?: ReadonlySet<string>,
): T[] {
	const latestState = new Map(attempts.map(attempt => [attempt.input_id, attempt.state]));
	return inputs.filter(input =>
		isInputQueued({ disposition: input.disposition, has_pending_restart: pendingRestartInputIds?.has(input.input_id) })
		|| (input.disposition === "launching" && latestState.get(input.input_id) === "proven_not_released"),
	);
}

/** The earliest waiting input keeps its place even if blocked, awaiting retry, or pending a Restart. */
export function firstWaitingInput<T extends Pick<StoredInput, "input_id" | "disposition" | "queue_position">>(
	inputs: readonly T[],
	attempts: readonly Pick<AttemptSummary, "input_id" | "state">[],
	pendingRestartInputIds?: ReadonlySet<string>,
): T | undefined {
	return waitingInputs(inputs, attempts, pendingRestartInputIds).reduce<T | undefined>((head, input) => !head || input.queue_position < head.queue_position ? input : head, undefined);
}

export function queueOccupancy(
	inputs: readonly Pick<StoredInput, "input_id" | "disposition">[],
	attempts: readonly Pick<AttemptSummary, "input_id" | "state">[],
	pendingRestartInputIds?: ReadonlySet<string>,
): number {
	const latestState = new Map<string, string>();
	for (const attempt of attempts) latestState.set(attempt.input_id, attempt.state);
	return inputs.filter(input =>
		isInputQueued({ disposition: input.disposition, has_pending_restart: pendingRestartInputIds?.has(input.input_id) })
		|| (input.disposition === "launching" && ["reserved", "failed_before_release", "proven_not_released"].includes(latestState.get(input.input_id) ?? "")),
	).length;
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

/** Admit a new immutable input under the caller's already verified manager transaction. */
export function admitInput(db: DatabaseSync, factoryRow: StoredFactory, state: StoredState, reference: string, brief: ReturnType<typeof validateBrief>, expectedVersion?: string): InputReceipt {
	const { factory_id, name } = factoryRow;
	if (isFactoryStopped(db, factory_id)) throw new Error(`Factory "${name}" (${factory_id}) is stopped; explicitly resume it before admitting new work`);
	verifyStoredFactory(factoryRow);
	const version = schemaVersion(db);
	const currentVersion = loadFactoryVersionCatalog(db, version, factoryRow, { strictHistory: false }).currentVersion;
	if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
		throw new Error(`Factory "${name}" changed from ${expectedVersion} to ${currentVersion} before admission; re-run with the Factory file to review it again.`);
	}
	const rows = db.prepare("SELECT * FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC").all(factory_id).map(decodeStoredInputRow);
	const verified = verifyQueueCompleteness(factoryRow, rows, state.last_input_position, currentVersion);
	const pendingRestarts = selectPendingRestartInputIds(db, factory_id, version);
	if (queueOccupancy(verified, selectAttemptsWithTokens(db, factory_id).attempts, pendingRestarts) >= MAX_QUEUED_INPUTS) {
		throw new Error(`Factory "${name}" (${factory_id}) queue is full (${MAX_QUEUED_INPUTS}/${MAX_QUEUED_INPUTS} queued inputs); no inputs were evicted`);
	}
	const row: Omit<StoredInput, "record_digest"> = {
		input_id: randomUUID(), factory_id, reference, queue_position: state.last_input_position + 1,
		bound_version: currentVersion, disposition: "queued", ...brief, accepted_at: new Date().toISOString(),
	};
	db.prepare(`INSERT INTO factory_inputs (input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.input_id, factory_id, reference, row.queue_position, row.bound_version, row.disposition, row.brief, row.brief_bytes, row.brief_digest, row.accepted_at, inputRecordDigest(row));
	const next = buildStateRow(factory_id, 1, row.queue_position);
	db.prepare("UPDATE factory_state SET established = ?, last_input_position = ?, record_digest = ? WHERE factory_id = ?")
		.run(next.established, next.last_input_position, next.record_digest, factory_id);
	return verifyInputRow({ ...row, record_digest: inputRecordDigest(row) }, currentVersion);
}

export function submitInput(ctx: AdmissionContext, request: Submit): InputReceipt {
	const { path, atCommit } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const reference = validateSubmissionReference(request.reference);
	const { brief, brief_bytes, brief_digest } = validateBrief(request.brief);
	const authRecord = requireAuthority(request.authority);
	const db = openWritableDb(path, false);
	if (!db) throw new Error(`Factory not found: ${factoryId}`);
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const version = schemaVersion(db);
		if (version === 0) throw new Error(`Factory not found: ${factoryId}`);
		const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
		// Exact submit retry survives damaged legacy v1 factories.definition payload once v2+ state/pointers exist.
		if (version === 1) {
			verifyStoredFactory(factoryRow);
			throw unmanagedFactoryError(factoryRow);
		}
		assertFactoryNotDeleted(db, factoryRow, version);
		const { state, manager: existingManager } = verifyEstablishedState(
			factoryRow,
			selectState(db, factoryId),
			selectManager(db, factoryId),
			hasAcceptedInputs(db, factoryId),
		);
		if (!existingManager || selectManagerRelease(db, factoryId, existingManager, version)) {
			throw unmanagedFactoryError(factoryRow);
		}
		if (!authorityMatches(existingManager, authRecord)) {
			throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}); only the active managing session can submit`);
		}
		const existingRaw = db.prepare(
			"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? AND reference = ?",
		).get(factoryId, reference);
		const existingStored = existingRaw === undefined ? undefined : decodeStoredInputRow(existingRaw);
		if (existingStored) {
			// An exact retry is a point lookup of the receipt already accepted: it needs only that intact row and the owner's authority, never the
			// current version metadata that admitting new work must validate. Like the read-only receipt, it reports the current version only when it
			// verifies, never infers it from damaged evidence, and never rebinds, writes or mutates anything.
			let retryCurrentVersion: string | undefined;
			try { retryCurrentVersion = loadFactoryVersionCatalog(db, version, factoryRow, { strictHistory: false }).currentVersion; } catch { retryCurrentVersion = undefined; }
			const verified = verifyInputRow(existingStored, retryCurrentVersion);
			if (verified.queue_position > state.last_input_position) {
				throw new Error(
					`Factory storage corruption detected for "${factoryRow.name}" (${factoryRow.factory_id}): input ${verified.input_id} position ${verified.queue_position} exceeds durable high-water mark ${state.last_input_position}`,
				);
			}
			if (request.expected_version !== undefined && verified.bound_version !== request.expected_version) {
				throw new Error(`Submission conflict: reference "${reference}" is already bound to ${verified.bound_version}, not ${request.expected_version}. Use a fresh --reference, or run by factory name or ID to resume the old input.`);
			}
			if (verified.brief !== brief || existingStored.brief_digest !== brief_digest) {
				throw new Error(`Submission conflict for factory "${factoryRow.name}" (${factoryRow.factory_id}): reference "${reference}" already exists with a different brief`);
			}
			db.exec("COMMIT");
			inTx = false;
			return verified;
		}
		if (/^exhaust_[0-9a-f]{64}$/.test(reference)) throw new Error("That submission reference is reserved for a revision escalation response");
		ensureCurrentSchema(db);
		const accepted = admitInput(db, factoryRow, state, reference, { brief, brief_bytes, brief_digest }, request.expected_version);
		atCommit?.("before_commit");
		try {
			db.exec("COMMIT");
			inTx = false;
			atCommit?.("after_commit");
		} catch (error) {
			throw new Error(`Submission outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}, reference "${reference}"); inspect with /factory receipt ${factoryRow.factory_id} ${reference} or retry with the same reference: ${error}`);
		}
		return accepted;
	} finally {
		if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db.close();
	}
}

function readFailedLaunchCause(
	attempt: { task_id: string; canonical_checkout: string },
	canonicalDb: string,
	canonicalCoord: string,
): string | undefined {
	try {
		const abortPath = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id, "abort.json");
		if (!pathEntryExists(abortPath)) return undefined;
		const abort = readRegularJsonNoSymlink<{ error?: unknown }>(abortPath, "abort.json");
		if (typeof abort.error !== "string" || !abort.error.trim()) return undefined;
		const cleaned = sanitizeOperatorText(abort.error.trim(), 200, [canonicalDb, canonicalCoord, attempt.canonical_checkout, homedir(), tmpdir()]);
		return cleaned.length > 0 ? cleaned : undefined;
	} catch {
		return undefined;
	}
}

function verifyFailedLaunchDiscardEvidence(params: {
	db: DatabaseSync;
	factoryId: string;
	factoryName: string;
	inputId: string;
	row: StoredInput;
	priorRaw: StoredAttempt;
	prior: ReturnType<typeof verifyAttemptRow>;
	canonicalDb: string;
	canonicalCoord: string;
	bootstrap: NonReleaseEvidenceReader;
}): StoredAttempt[] {
	const { db, factoryId, factoryName, inputId, row, priorRaw, prior, canonicalDb, canonicalCoord, bootstrap } = params;
	const fHold = selectFactoryHold(db, factoryId);
	const cHold = selectCheckoutHold(db, prior.canonical_checkout);
	const mRun = selectManagedRunByTaskId(db, prior.task_id);
	if (
		prior.state !== "proven_not_released"
		|| prior.release_authorized
		|| !hasConsistentUnreleasedHoldBinding({
			attempt: priorRaw,
			input: row,
			fHold,
			cHold,
			mRun,
			factoryId,
			factoryName,
			canonicalDb,
			expectedHoldState: "failed_before_release",
		})
	) {
		throw new Error("Discard refused: exact durable holds for the proven non-release attempt are missing or contradictory");
	}
	const nonReleaseRows = db.prepare(
		`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
			release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
		FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'proven_not_released' ORDER BY created_at ASC, rowid ASC`,
	).all(factoryId, inputId).map(decodeStoredAttemptRow);
	for (const attRaw of nonReleaseRows) {
		verifyHistoricalNonReleaseRun(attRaw, factoryId, factoryName, canonicalDb, canonicalCoord, bootstrap);
	}
	if (!nonReleaseRows.some(attRaw => attRaw.attempt_id === prior.attempt_id)) {
		verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryName, canonicalDb, canonicalCoord, bootstrap);
	}
	return nonReleaseRows;
}

export async function discardInput(ctx: AdmissionContext, request: DiscardInput): Promise<InputReceipt | undefined> {
	const { path } = ctx;
	if (typeof request.confirm !== "function") throw new Error("Discard requires direct human confirmation, not a confirmed flag");
	const factoryId = validateToken(request.factory_id, "factory_id");
	const inputId = validateToken(request.input_id, "input_id");
	request.assertAuthority?.();
	const auth = requireAuthority(request.authority);
	const readTargetRow = (db: DatabaseSync): {
		row: StoredInput;
		receipt: InputReceipt;
		pendingRestart?: StoredRestart;
		failedAttempt?: { raw: StoredAttempt; attempt: ReturnType<typeof verifyAttemptRow> };
	} => {
		const raw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ? AND factory_id = ?").get(inputId, factoryId);
		if (!raw) throw new Error("Discard input not found");
		const row = decodeStoredInputRow(raw);
		const receipt = verifyInputRow(row);
		if (receipt.disposition === "queued") return { row, receipt };
		if (receipt.disposition === "settled") {
			const dbVersion = schemaVersion(db);
			const pendingRestart = selectPendingRestartForInput(db, factoryId, inputId, dbVersion);
			if (pendingRestart) return { row, receipt, pendingRestart };
		}
		if (receipt.disposition === "launching") {
			const dbVersion = schemaVersion(db);
			const pendingRestart = selectPendingRestartForInput(db, factoryId, inputId, dbVersion);
			if (pendingRestart) {
				if (pendingRestart.trigger === "launch_not_released") {
					const priorRaw = db.prepare(
						`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
							release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
						FROM factory_attempts WHERE attempt_id = ?`,
					).get(pendingRestart.from_attempt_id) as StoredAttempt | undefined;
					if (priorRaw) {
						const prior = verifyAttemptRow(priorRaw);
						if (prior.state === "proven_not_released" && !prior.release_authorized && prior.factory_id === factoryId && prior.input_id === inputId) {
							return { row, receipt, pendingRestart };
						}
					}
				}
			} else if (dbVersion >= 4) {
				const priorRaw = db.prepare(
					`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
						release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
					FROM factory_attempts WHERE factory_id = ? AND input_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
				).get(factoryId, inputId) as StoredAttempt | undefined;
				if (priorRaw) {
					const prior = verifyAttemptRow(priorRaw);
					if (
						prior.state === "proven_not_released"
						&& !prior.release_authorized
						&& prior.factory_id === factoryId
						&& prior.input_id === inputId
						&& prior.bound_version === receipt.bound_version
					) {
						return { row, receipt, failedAttempt: { raw: priorRaw, attempt: prior } };
					}
				}
			}
		}
		throw new Error(`Discard refused: input is ${receipt.disposition}; launch may have started`);
	};
	let targetReceipt: InputReceipt;
	let initialPendingRestart: StoredRestart | undefined;
	let initialFailedAttempt: { raw: StoredAttempt; attempt: ReturnType<typeof verifyAttemptRow> } | undefined;
	let initialHasEarlierSettled = false;
	let target: DiscardTarget;
	{
		const db = openWritableDb(path, false);
		if (!db) throw new Error(`Factory not found: ${factoryId}`);
		let inReadTx = false;
		let factoryName = "";
		let targetRow!: StoredInput;
		try {
			db.exec("BEGIN");
			inReadTx = true;
			const { factoryRow } = requireVerifiedManager(db, factoryId, auth, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Discard requires the current managing session authority",
			});
			factoryName = factoryRow.name;
			const loaded = readTargetRow(db);
			targetRow = loaded.row;
			targetReceipt = loaded.receipt;
			initialPendingRestart = loaded.pendingRestart;
			initialFailedAttempt = loaded.failedAttempt;
			let queuePosition = targetReceipt.queue_position;
			let positionKind: "waiting" | "acceptance" = "acceptance";
			let taskIdByAttempt: Map<string, string> | undefined;
			try {
				const earlier = db.prepare("SELECT input_id, disposition FROM factory_inputs WHERE factory_id = ? AND queue_position < ?").all(factoryId, targetReceipt.queue_position) as Pick<StoredInput, "input_id" | "disposition">[];
				const dbVersion = schemaVersion(db);
				const attempts = dbVersion >= 4 ? selectAttemptsWithTokens(db, factoryId).attempts : [];
				if (initialPendingRestart) {
					taskIdByAttempt = new Map(attempts.map(a => [a.attempt_id, a.task_id]));
				}
				const pendingRestarts = selectPendingRestartInputIds(db, factoryId, dbVersion);
				queuePosition = waitingInputs(earlier, attempts, pendingRestarts).length + 1;
				positionKind = "waiting";
			} catch { /* Display only: unrelated attempt evidence must not prevent discard of an intact queued input. */ }
			if (initialPendingRestart) {
				const pendingView = toPendingRestartView(initialPendingRestart, taskIdByAttempt);
				let consequences: string;
				if (initialPendingRestart.trigger === "launch_not_released") {
					initialHasEarlierSettled = Boolean(db.prepare(
						"SELECT 1 AS x FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'settled' LIMIT 1",
					).get(factoryId, inputId));
					consequences = initialHasEarlierSettled
						? `Call off pending restart ${pendingView.restart_seq} of ${pendingView.max_restarts} (${pendingView.remaining_restarts} remaining; trigger: ${restartTriggerLabel(pendingView.trigger)}). Both capacity holds are released, the input returns to "settled" (so post-settlement outcome recording stays available), earlier runs' records stay intact, nothing will relaunch this input, and the queue moves on.`
						: `Call off pending restart ${pendingView.restart_seq} of ${pendingView.max_restarts} (${pendingView.remaining_restarts} remaining; trigger: ${restartTriggerLabel(pendingView.trigger)}). Both capacity holds are released, the input becomes "discarded", earlier runs' records stay intact, nothing will relaunch this input, and the queue moves on.`;
				} else {
					consequences = `Call off pending restart ${pendingView.restart_seq} of ${pendingView.max_restarts} (${pendingView.remaining_restarts} remaining; trigger: ${restartTriggerLabel(pendingView.trigger)}). The input stays "settled", earlier runs' records stay intact, nothing will relaunch this input, and the queue moves on.`;
				}
				target = Object.freeze({
					factory_id: factoryId,
					input_id: inputId,
					reference: targetReceipt.reference,
					queue_position: queuePosition,
					queue_position_kind: positionKind,
					queue_number: targetReceipt.queue_position,
					bound_version: targetReceipt.bound_version,
					discard_kind: "pending_restart" as const,
					pending_restart: pendingView,
					consequences,
				});
			} else if (initialFailedAttempt) {
				initialHasEarlierSettled = Boolean(db.prepare(
					"SELECT 1 AS x FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'settled' LIMIT 1",
				).get(factoryId, inputId));
				const att = initialFailedAttempt.attempt;
				target = Object.freeze({
					factory_id: factoryId,
					input_id: inputId,
					reference: targetReceipt.reference,
					queue_position: queuePosition,
					queue_position_kind: positionKind,
					queue_number: targetReceipt.queue_position,
					bound_version: targetReceipt.bound_version,
					discard_kind: "failed_launch" as const,
					failed_attempt: Object.freeze({
						attempt_id: att.attempt_id,
						task_id: att.task_id,
						request_id: att.request_id,
						state: "proven_not_released" as const,
					}),
					consequences: "",
				});
			} else {
				target = Object.freeze({
					factory_id: factoryId,
					input_id: inputId,
					reference: targetReceipt.reference,
					queue_position: queuePosition,
					queue_position_kind: positionKind,
					queue_number: targetReceipt.queue_position,
					bound_version: targetReceipt.bound_version,
					consequences: "Retain this receipt permanently and remove this unstarted input from launch eligibility; this cannot cancel a started run.",
				});
			}
		} finally {
			if (inReadTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
			db.close();
		}
		if (initialFailedAttempt) {
			if (!ctx.coordPath || !ctx.bootstrap) {
				throw new Error("Discarding a failed launch requires coordination storage and non-release evidence verification");
			}
			const { db: preflightDb, hasCoord } = openPreflightConnection(path, ctx.coordPath);
			try {
				if (!hasCoord) throw new Error("Factory coordination database is missing");
				verifyCoordSchemaForRelease(preflightDb, ctx.coordPath);
				const canonicalDb = realpathSync(path);
				const canonicalCoord = realpathSync(ctx.coordPath);
				verifyFailedLaunchDiscardEvidence({
					db: preflightDb,
					factoryId,
					factoryName,
					inputId,
					row: targetRow,
					priorRaw: initialFailedAttempt.raw,
					prior: initialFailedAttempt.attempt,
					canonicalDb,
					canonicalCoord,
					bootstrap: ctx.bootstrap,
				});
				const att = initialFailedAttempt.attempt;
				const cause = readFailedLaunchCause(att, canonicalDb, canonicalCoord);
				const causeSuffix = cause ? ` (${cause})` : "";
				const earlierOutcomeClause = initialHasEarlierSettled
					? "earlier records stay intact (the earlier settled run's outcome can no longer be recorded)"
					: "earlier records stay intact";
				target = Object.freeze({
					...target,
					failed_attempt: Object.freeze({
						attempt_id: att.attempt_id,
						task_id: att.task_id,
						request_id: att.request_id,
						state: "proven_not_released" as const,
						...(cause ? { cause } : {}),
					}),
					consequences: `Discard failed launch ${att.task_id} (attempt ${att.attempt_id})${causeSuffix}, proven never to have released. Both capacity holds are released, this input will not run and is retained as discarded, ${earlierOutcomeClause}, and the queue moves on.`,
				});
			} finally {
				try { preflightDb.exec("ROLLBACK"); } catch { /* ignore */ }
				preflightDb.close();
			}
		}
	}
	if (!(await request.confirm(target))) return undefined;
	request.assertAuthority?.();
	if (initialFailedAttempt) {
		if (!ctx.coordPath || !ctx.bootstrap) {
			throw new Error("Discarding a failed launch requires coordination storage and non-release evidence verification");
		}
		const db = openWritableWithCoord(path, ctx.coordPath);
		try {
			return inTransaction(db, () => {
				verifyCoordSchemaForRelease(db, ctx.coordPath!);
				const { factoryRow } = requireVerifiedManager(db, factoryId, auth, {
					assertAuthority: request.assertAuthority,
					errorMessage: "Discard requires the current managing session authority",
				});
				const { row, receipt: current, pendingRestart, failedAttempt } = readTargetRow(db);
				if (
					current.input_id !== target.input_id
					|| current.queue_position !== targetReceipt.queue_position
					|| current.bound_version !== target.bound_version
					|| current.disposition !== targetReceipt.disposition
					|| pendingRestart !== undefined
					|| !failedAttempt
					|| failedAttempt.attempt.attempt_id !== initialFailedAttempt.attempt.attempt_id
					|| failedAttempt.attempt.task_id !== initialFailedAttempt.attempt.task_id
					|| failedAttempt.attempt.request_id !== initialFailedAttempt.attempt.request_id
					|| failedAttempt.attempt.bound_version !== initialFailedAttempt.attempt.bound_version
				) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const hasEarlierSettled = Boolean(db.prepare(
					"SELECT 1 AS x FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'settled' LIMIT 1",
				).get(factoryId, inputId));
				if (hasEarlierSettled !== initialHasEarlierSettled) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const nonReleaseRows = verifyFailedLaunchDiscardEvidence({
					db,
					factoryId,
					factoryName: factoryRow.name,
					inputId,
					row,
					priorRaw: failedAttempt.raw,
					prior: failedAttempt.attempt,
					canonicalDb: realpathSync(path),
					canonicalCoord: realpathSync(ctx.coordPath!),
					bootstrap: ctx.bootstrap!,
				});
				const nextInput = buildInputRow({ ...row, disposition: "discarded" });
				const updated = db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ? AND disposition = ?")
					.run(nextInput.disposition, nextInput.record_digest, inputId, row.disposition);
				if (Number(updated.changes) !== 1) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				db.prepare("DELETE FROM factory_holds WHERE factory_id = ? AND attempt_id = ?").run(factoryId, failedAttempt.attempt.attempt_id);
				db.prepare("DELETE FROM coord.checkout_holds WHERE canonical_checkout = ? AND attempt_id = ?").run(failedAttempt.attempt.canonical_checkout, failedAttempt.attempt.attempt_id);
				db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(failedAttempt.attempt.task_id, failedAttempt.attempt.attempt_id);
				for (const attRaw of nonReleaseRows) {
					db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(attRaw.task_id, attRaw.attempt_id);
				}
				return { ...current, disposition: "discarded" as const };
			});
		} finally { db.close(); }
	}
	if (initialPendingRestart?.trigger === "launch_not_released") {
		if (!ctx.coordPath || !ctx.bootstrap) {
			throw new Error("Discarding a pending non-release restart requires coordination storage and non-release evidence verification");
		}
		const db = openWritableWithCoord(path, ctx.coordPath);
		try {
			return inTransaction(db, () => {
				verifyCoordSchemaForRelease(db, ctx.coordPath!);
				const { factoryRow } = requireVerifiedManager(db, factoryId, auth, {
					assertAuthority: request.assertAuthority,
					errorMessage: "Discard requires the current managing session authority",
				});
				const { row, receipt: current, pendingRestart } = readTargetRow(db);
				if (
					current.input_id !== target.input_id
					|| current.queue_position !== targetReceipt.queue_position
					|| current.bound_version !== target.bound_version
					|| current.disposition !== targetReceipt.disposition
					|| !pendingRestart
					|| pendingRestart.trigger !== "launch_not_released"
					|| pendingRestart.restart_id !== initialPendingRestart.restart_id
					|| pendingRestart.from_attempt_id !== initialPendingRestart.from_attempt_id
					|| pendingRestart.restart_seq !== initialPendingRestart.restart_seq
					|| pendingRestart.max_restarts !== initialPendingRestart.max_restarts
					|| pendingRestart.state !== "pending"
					|| pendingRestart.launched_attempt_id !== null
				) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const priorRaw = db.prepare(
					`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
						release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
					FROM factory_attempts WHERE attempt_id = ?`,
				).get(pendingRestart.from_attempt_id) as StoredAttempt | undefined;
				if (!priorRaw) throw new Error("Discard target changed during confirmation; inspect again");
				const prior = verifyAttemptRow(priorRaw);
				const fHold = selectFactoryHold(db, factoryId);
				const cHold = selectCheckoutHold(db, prior.canonical_checkout);
				const mRun = selectManagedRunByTaskId(db, prior.task_id);
				const canonicalDb = realpathSync(path);
				const canonicalCoord = realpathSync(ctx.coordPath!);
				if (
					prior.state !== "proven_not_released"
					|| prior.release_authorized
					|| !hasConsistentUnreleasedHoldBinding({
						attempt: priorRaw,
						input: row,
						fHold,
						cHold,
						mRun,
						factoryId,
						factoryName: factoryRow.name,
						canonicalDb,
						expectedHoldState: "failed_before_release",
					})
				) {
					throw new Error("Discard refused: exact durable holds for the proven non-release attempt are missing or contradictory");
				}
				const hasEarlierSettled = Boolean(db.prepare(
					"SELECT 1 AS x FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'settled' LIMIT 1",
				).get(factoryId, inputId));
				if (hasEarlierSettled !== initialHasEarlierSettled) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const nonReleaseRows = db.prepare(
					`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
						release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
					FROM factory_attempts WHERE factory_id = ? AND input_id = ? AND state = 'proven_not_released' ORDER BY created_at ASC, rowid ASC`,
				).all(factoryId, inputId).map(decodeStoredAttemptRow);
				for (const attRaw of nonReleaseRows) {
					verifyHistoricalNonReleaseRun(attRaw, factoryId, factoryRow.name, canonicalDb, canonicalCoord, ctx.bootstrap!);
				}
				if (!nonReleaseRows.some(attRaw => attRaw.attempt_id === prior.attempt_id)) {
					verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryRow.name, canonicalDb, canonicalCoord, ctx.bootstrap!);
				}
				const dbVersion = schemaVersion(db);
				if (dbVersion < FACTORY_STORAGE_VERSION) {
					ensureCurrentSchema(db);
				}
				const nowIso = new Date().toISOString();
				const discarded = buildRestartRow({
					...pendingRestart,
					state: "discarded",
					launched_attempt_id: null,
					updated_at: nowIso,
				});
				const updated = db.prepare(
					`UPDATE factory_restarts SET state = ?, updated_at = ?, record_digest = ?
					WHERE restart_id = ? AND state = 'pending' AND launched_attempt_id IS NULL`,
				).run(discarded.state, discarded.updated_at, discarded.record_digest, pendingRestart.restart_id);
				if (Number(updated.changes) !== 1) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const nextDisposition: "settled" | "discarded" = hasEarlierSettled ? "settled" : "discarded";
				const nextInput = buildInputRow({ ...row, disposition: nextDisposition });
				db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ? AND disposition = ?")
					.run(nextInput.disposition, nextInput.record_digest, inputId, row.disposition);
				db.prepare("DELETE FROM factory_holds WHERE factory_id = ? AND attempt_id = ?").run(factoryId, prior.attempt_id);
				db.prepare("DELETE FROM coord.checkout_holds WHERE canonical_checkout = ? AND attempt_id = ?").run(prior.canonical_checkout, prior.attempt_id);
				db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(prior.task_id, prior.attempt_id);
				for (const attRaw of nonReleaseRows) {
					db.prepare("DELETE FROM coord.managed_runs WHERE task_id = ? AND attempt_id = ?").run(attRaw.task_id, attRaw.attempt_id);
				}
				const attemptRows = db.prepare(
					`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
						release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
					FROM factory_attempts WHERE input_id = ? ORDER BY created_at ASC, rowid ASC`,
				).all(inputId).map(decodeStoredAttemptRow);
				const taskIdByAttempt = new Map(attemptRows.map(a => [a.attempt_id, a.task_id]));
				const latestAttemptId = attemptRows.length > 0 ? attemptRows[attemptRows.length - 1]!.attempt_id : undefined;
				const inputRestarts = selectRestartRowsForInput(db, factoryId, inputId, FACTORY_STORAGE_VERSION);
				const restarts = inputRestarts.map(r => toRestartRecordView(
					r,
					taskIdByAttempt,
					isReplacedDiscardedRestart(r, inputRestarts, latestAttemptId) ? { replaced: true } : undefined,
				));
				return { ...current, disposition: nextDisposition, restart_called_off: true, restarts };
			});
		} finally { db.close(); }
	}
	const db = openWritableDb(path, false);
	if (!db) throw new Error(`Factory not found: ${factoryId}`);
	try {
		return inTransaction(db, () => {
			requireVerifiedManager(db, factoryId, auth, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Discard requires the current managing session authority",
			});
			const { row, receipt: current, pendingRestart } = readTargetRow(db);
			if (current.input_id !== target.input_id || current.queue_position !== targetReceipt.queue_position || current.bound_version !== target.bound_version || current.disposition !== targetReceipt.disposition) {
				throw new Error("Discard target changed during confirmation; inspect again");
			}
			if (initialPendingRestart) {
				if (
					!pendingRestart
					|| pendingRestart.restart_id !== initialPendingRestart.restart_id
					|| pendingRestart.from_attempt_id !== initialPendingRestart.from_attempt_id
					|| pendingRestart.restart_seq !== initialPendingRestart.restart_seq
					|| pendingRestart.max_restarts !== initialPendingRestart.max_restarts
					|| pendingRestart.state !== "pending"
					|| pendingRestart.launched_attempt_id !== null
				) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const dbVersion = schemaVersion(db);
				if (dbVersion < FACTORY_STORAGE_VERSION) {
					ensureCurrentSchema(db);
				}
				const nowIso = new Date().toISOString();
				const discarded = buildRestartRow({
					...pendingRestart,
					state: "discarded",
					launched_attempt_id: null,
					updated_at: nowIso,
				});
				const updated = db.prepare(
					`UPDATE factory_restarts SET state = ?, updated_at = ?, record_digest = ?
					WHERE restart_id = ? AND state = 'pending' AND launched_attempt_id IS NULL`,
				).run(discarded.state, discarded.updated_at, discarded.record_digest, pendingRestart.restart_id);
				if (Number(updated.changes) !== 1) {
					throw new Error("Discard target changed during confirmation; inspect again");
				}
				const attemptRows = db.prepare(
					`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
						release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
					FROM factory_attempts WHERE input_id = ? ORDER BY created_at ASC, rowid ASC`,
				).all(inputId).map(decodeStoredAttemptRow);
				const taskIdByAttempt = new Map(attemptRows.map(a => [a.attempt_id, a.task_id]));
				const latestAttemptId = attemptRows.length > 0 ? attemptRows[attemptRows.length - 1]!.attempt_id : undefined;
				const inputRestarts = selectRestartRowsForInput(db, factoryId, inputId, FACTORY_STORAGE_VERSION);
				const restarts = inputRestarts.map(r => toRestartRecordView(
					r,
					taskIdByAttempt,
					isReplacedDiscardedRestart(r, inputRestarts, latestAttemptId) ? { replaced: true } : undefined,
				));
				return { ...current, restarts };
			}
			if (pendingRestart) {
				throw new Error("Discard target changed during confirmation; inspect again");
			}
			const next = buildInputRow({ ...row, disposition: "discarded" });
			db.prepare("UPDATE factory_inputs SET disposition=?, record_digest=? WHERE input_id=? AND disposition=?").run(next.disposition, next.record_digest, inputId, row.disposition);
			return { ...current, disposition: "discarded" as const };
		});
	} finally { db.close(); }
}
