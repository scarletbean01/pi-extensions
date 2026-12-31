import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readFactoryRunIndex, readFactoryRunIndexFromDb } from "./factory-index.ts";
import {
	FACTORY_STORAGE_VERSION,
	MISSING_DELETION_TABLE_ERROR,
	MISSING_OUTCOME_TABLE_ERROR,
	MISSING_RESTART_TABLE_ERROR,
	sha256Hex,
	validateAttemptRow,
	validateCheckoutHoldRow,
	validateFactoryHoldRow,
	validateFactoryVersionRow,
	validateInputRow,
	validateManagedRunRow,
	validateRestartRow,
	type StoredAttempt,
	type StoredCheckoutHold,
	type StoredFactoryHold,
	type StoredFactoryVersion,
	type StoredInput,
	type StoredManagedRun,
	type StoredRestart,
} from "./factory-records.ts";
import {
	assertNoSymlinkPath,
	assertTaskId,
	coordAnchorPath,
	coordMetaRecordDigest,
	errorMessage,
	factoryRunPath,
	parseCoordAnchor,
	parseFactoryManagedInfo,
	parseFactoryReleaseMarker,
	parseManifest,
	pathEntryExists,
	readRegularJsonNoSymlink,
	type BootstrapManifest,
	type FactoryManagedInfo,
	type FactoryReleaseMarker,
} from "./session-store.ts";

export const FACTORY_TASK_ID_PREFIX = "factory_run_";
export const FACTORY_REQUEST_ID_PREFIX = "factory_run_req_";

const FACTORY_MANAGED_KEYS = [
	"factory_id",
	"factory_name",
	"input_id",
	"attempt_id",
	"request_id",
	"bound_version",
	"canonical_checkout",
	"checkout_key",
	"state_db_path",
	"coord_db_path",
] as const;

export function resolveCheckoutIdentity(checkoutPath: string): { canonical_checkout: string; checkout_key: string } {
	const canonical_checkout = realpathSync(checkoutPath);
	const st = statSync(canonical_checkout, { bigint: true });
	if (!st.isDirectory()) {
		throw new Error(`Canonical checkout is not a directory: ${canonical_checkout}`);
	}
	return {
		canonical_checkout,
		checkout_key: `dev:${st.dev.toString()}:ino:${st.ino.toString()}`,
	};
}

export function isFactoryTaskId(taskId: string): boolean {
	return taskId.startsWith(FACTORY_TASK_ID_PREFIX);
}

export function generateFactoryTaskId(task: string): string {
	const slug = task
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 28)
		.replace(/-+$/g, "") || "task";
	return `${FACTORY_TASK_ID_PREFIX}${slug}-${cryptoRandomUuid()}`;
}

function cryptoRandomUuid(): string {
	return globalThis.crypto.randomUUID();
}

export function generateFactoryRequestId(factoryId: string, attemptId: string): string {
	return `${FACTORY_REQUEST_ID_PREFIX}${factoryId}_${attemptId}`;
}

export function isFactoryRequestId(requestId: string): boolean {
	return requestId.startsWith(FACTORY_REQUEST_ID_PREFIX);
}

export interface FactoryReleaseCheckResult {
	kind: "released" | "held" | "historical_non_release" | "uncertain";
	reason?: string;
	release_authorized?: boolean;
	attempt_state?: string;
	release_marker_present: boolean;
	marker_publication_pending?: boolean;
	submitted_brief?: string;
	submitted_brief_digest?: string;
	db_errcode?: number;
	db_code?: string;
	/**
	 * The run's definitive version binding, present only once the run-local manifest, sidecar and run index agree with the claimed metadata and the
	 * durable attempt and input records at the claimed state database independently record the same identity and bound version. It can accompany
	 * `uncertain` (for example when the bound version's payload or the release marker is damaged); absent means the claimed binding is unverified.
	 */
	verified_binding?: { factory_id: string; bound_version: string; state_db_path: string };
}

export function metadataMismatch(a: FactoryManagedInfo, b: FactoryManagedInfo, sourceLabel: string): string | undefined {
	for (const key of FACTORY_MANAGED_KEYS) {
		if (a[key] !== b[key]) return `Factory metadata mismatch in ${sourceLabel} (${key})`;
	}
	return undefined;
}

function isNonEmptySecretFreeToken(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function isNormalizedAbsolutePath(value: string): boolean {
	return isAbsolute(value) && resolve(value) === value;
}

/**
 * Parse and validate normalized `factory_managed` identity metadata, ensuring absolute normalized
 * checkout and database paths alongside `checkout_key` and version invariants.
 */
export function parseNormalizedFactoryManagedInfo(raw: unknown, sourceLabel = "factory_managed"): FactoryManagedInfo {
	const info = parseFactoryManagedInfo(raw);
	for (const field of ["canonical_checkout", "state_db_path", "coord_db_path"] as const) {
		if (!isNormalizedAbsolutePath(info[field])) {
			throw new Error(`Invalid normalized path in ${sourceLabel} (${field})`);
		}
	}
	return info;
}

export class ManagedManifestContradictionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ManagedManifestContradictionError";
	}
}

/**
 * Validate a run-local `manifest.json` against concrete `task_id`, non-empty matching `token`,
 * canonical project/session directory identity, and normalized `factory_managed` identity.
 * Deliberately ignores mutable publication fields (`status`, `phase`, `pane_manifest` statuses).
 */
export function validateManagedManifestIdentity(params: {
	rawManifest: unknown;
	taskId: string;
	expectedToken?: string;
	expectedSessionDir: string;
	expectedMeta: FactoryManagedInfo;
	sourceLabel?: string;
}): BootstrapManifest {
	const label = params.sourceLabel ?? "run manifest.json";
	assertTaskId(params.taskId);
	const expectedMeta = parseNormalizedFactoryManagedInfo(params.expectedMeta, "expected factory_managed");
	const manifest = parseManifest(params.rawManifest, params.taskId);
	if (manifest.factory_managed === undefined) {
		throw new Error(`Missing factory_managed metadata in ${label}`);
	}
	if (!isNonEmptySecretFreeToken(manifest.token)) {
		throw new Error(`Missing or invalid token in ${label}`);
	}
	if (params.expectedToken !== undefined) {
		if (!isNonEmptySecretFreeToken(params.expectedToken)) {
			throw new Error("Missing or empty expected run token");
		}
		if (manifest.token !== params.expectedToken) {
			throw new Error(`${label} token mismatch`);
		}
	}
	if (manifest.session_dir_removed) {
		throw new Error(`Contradictory session_dir_removed flag in ${label}`);
	}
	const canonicalSessionDir = join(expectedMeta.canonical_checkout, ".pi", "agent-sessions", params.taskId);
	if (params.expectedSessionDir !== canonicalSessionDir) {
		throw new Error(`Session directory mismatch for run "${params.taskId}"`);
	}
	if (manifest.project_cwd !== expectedMeta.canonical_checkout) {
		throw new Error(`Project checkout mismatch in ${label}`);
	}
	if (manifest.session_dir !== canonicalSessionDir) {
		throw new Error(`Session directory mismatch in ${label}`);
	}
	const manifestMeta = parseNormalizedFactoryManagedInfo(manifest.factory_managed, label);
	const mismatch = metadataMismatch(expectedMeta, manifestMeta, label);
	if (mismatch) {
		throw new Error(mismatch);
	}
	return manifest;
}

/**
 * Read and validate a run-local `manifest.json` from a symlink-free regular file, throwing
 * `ManagedManifestContradictionError` on missing/non-regular/malformed/contradictory evidence
 * without leaking raw JSON document snippets on syntax errors.
 */
export function readAndValidateManagedManifest(params: {
	manifestPath: string;
	taskId: string;
	expectedToken?: string;
	expectedSessionDir: string;
	expectedMeta: FactoryManagedInfo;
	sourceLabel?: string;
}): BootstrapManifest {
	const label = params.sourceLabel ?? "run manifest.json";
	let exists = false;
	try {
		assertNoSymlinkPath(params.manifestPath);
		exists = pathEntryExists(params.manifestPath);
	} catch (error) {
		throw new ManagedManifestContradictionError(`Unable to inspect ${label}: ${errorMessage(error)}`);
	}
	if (!exists) {
		throw new ManagedManifestContradictionError(`Missing ${label}`);
	}
	let rawManifest: unknown;
	try {
		rawManifest = readRegularJsonNoSymlink<unknown>(params.manifestPath, label);
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new ManagedManifestContradictionError(`Malformed JSON in ${label}`);
		}
		throw new ManagedManifestContradictionError(errorMessage(error));
	}
	try {
		return validateManagedManifestIdentity({
			rawManifest,
			taskId: params.taskId,
			expectedToken: params.expectedToken,
			expectedSessionDir: params.expectedSessionDir,
			expectedMeta: params.expectedMeta,
			sourceLabel: label,
		});
	} catch (error) {
		throw new ManagedManifestContradictionError(errorMessage(error));
	}
}

export const PROVEN_NON_RELEASE_ERROR = "release permission was never committed";

/**
 * Authoritative read-only non-release file and index verification. Never mutates files or databases.
 */
export function verifyFactoryNonReleaseEvidence(
	taskId: string,
	expectedMeta: FactoryManagedInfo,
	options?: { db?: DatabaseSync; requireAbortWhenError?: boolean; rejectUncertainManifest?: boolean },
): { indexed: BootstrapManifest; local: BootstrapManifest } {
	const meta = parseNormalizedFactoryManagedInfo(expectedMeta, "expected factory non-release identity");
	assertTaskId(taskId);
	if (!isFactoryTaskId(taskId)) throw new Error("Invalid factory task identity");
	const sessionDir = join(meta.canonical_checkout, ".pi", "agent-sessions", taskId);
	if (pathEntryExists(join(sessionDir, "release.json"))) throw new Error("Contradictory release.json in non-release evidence");
	const indexRoot = options?.db ? readFactoryRunIndexFromDb(options.db, taskId, meta) : readFactoryRunIndex(taskId, meta);
	const requestPath = join(indexRoot, `request-${sha256Hex(meta.request_id)}.json`);
	const request = readRegularJsonNoSymlink<Record<string, unknown>>(requestPath, "factory request reservation");
	if (request.task_id !== taskId || typeof request.fingerprint !== "string" || !request.fingerprint.trim()) {
		throw new Error("Factory request reservation identity mismatch");
	}
	const requestMismatch = metadataMismatch(meta, parseNormalizedFactoryManagedInfo(request.factory_managed, "factory request reservation"), "factory request reservation");
	if (requestMismatch) throw new Error(requestMismatch);
	const indexed = readAndValidateManagedManifest({
		manifestPath: join(indexRoot, `${taskId}.json`),
		taskId,
		expectedSessionDir: sessionDir,
		expectedMeta: meta,
		sourceLabel: "indexed manifest",
	});
	const local = readAndValidateManagedManifest({
		manifestPath: join(sessionDir, "manifest.json"),
		taskId,
		expectedSessionDir: sessionDir,
		expectedMeta: meta,
		expectedToken: indexed.token,
		sourceLabel: "run manifest.json",
	});
	for (const [label, manifest] of [["indexed manifest", indexed], ["run manifest.json", local]] as const) {
		if (manifest.status === "applied" || manifest.phase === "released") {
			throw new Error(`${label} explicitly claims release; contradictory non-release evidence`);
		}
		if (options?.rejectUncertainManifest && (manifest.status === "cleaned" || manifest.phase === "uncertain")) {
			throw new Error(`${label} has invalid non-release state (${manifest.status}/${manifest.phase})`);
		}
	}
	const sidecar = readRegularJsonNoSymlink<unknown>(factoryRunPath(sessionDir), "factory-run.json");
	const mismatch = metadataMismatch(meta, parseNormalizedFactoryManagedInfo(sidecar, "factory-run.json"), "factory-run.json");
	if (mismatch) throw new Error(mismatch);
	if (options?.requireAbortWhenError) {
		const abortPath = join(sessionDir, "abort.json");
		const abortExists = pathEntryExists(abortPath);
		if (local.status === "error" || indexed.status === "error" || abortExists) {
			if (!abortExists) throw new Error("Missing abort.json marker for pre-release error run");
			const abort = readRegularJsonNoSymlink<{ task_id?: unknown; token?: unknown; error?: unknown }>(abortPath, "abort.json");
			if (abort.task_id !== taskId || abort.token !== local.token || typeof abort.error !== "string" || !abort.error.trim()) {
				throw new Error("Invalid abort.json marker identity or error");
			}
		}
	}
	return { indexed, local };
}

export type StoredAttemptWithRowId = StoredAttempt & { rowid: number };

export interface TerminallySupersededAttemptView {
	attempt_id: string;
	factory_id: string;
	input_id: string;
	bound_version: string;
	request_id: string;
	task_id: string;
	canonical_checkout: string;
	checkout_key: string;
	state: string;
	release_authorized: number | boolean;
	release_authorized_at: string | null;
	release_token_digest: string | null;
	release_nonce_digest: string | null;
	error: string | null;
}

export interface TerminallySupersededSiblingView {
	attempt_id: string;
	factory_id: string;
	input_id: string;
	bound_version: string;
	state: string;
	release_authorized: number | boolean;
	release_authorized_at: string | null;
	release_token_digest: string | null;
	release_nonce_digest: string | null;
	has_terminal_record: boolean;
}

function isZeroAuthorized(value: number | boolean): boolean {
	return value === 0 || value === false;
}

function isOneAuthorized(value: number | boolean): boolean {
	return value === 1 || value === true;
}

function loadValidatedRestartLinks(
	db: DatabaseSync,
	version: number,
	factoryId: string,
	inputId: string,
): { ok: true; links: Map<string, string> } | { ok: false; reason: string } {
	const links = new Map<string, string>();
	if (version < 15) return { ok: true, links };
	if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_restarts'").get()) {
		return { ok: false, reason: MISSING_RESTART_TABLE_ERROR };
	}
	try {
		const rows = db.prepare(
			`SELECT restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts, trigger, reason,
				state, launched_attempt_id, created_at, updated_at, record_digest
			FROM main.factory_restarts WHERE factory_id = ? AND input_id = ? ORDER BY restart_seq ASC`,
		).all(factoryId, inputId) as unknown as StoredRestart[];
		for (const raw of rows) {
			const row = validateRestartRow(raw);
			if (row.state === "launched" && row.launched_attempt_id) {
				links.set(row.from_attempt_id, row.launched_attempt_id);
			}
		}
		return { ok: true, links };
	} catch (error) {
		return { ok: false, reason: errorMessage(error) };
	}
}

function isValidRestartedSourceAttempt(
	db: DatabaseSync,
	version: number,
	attempt: Pick<StoredAttempt, "attempt_id" | "factory_id" | "input_id" | "state">,
	inputRow: Pick<StoredInput, "disposition">,
): boolean {
	if (attempt.state !== "settled" || version < 15) return false;
	if (!["settled", "launching", "running", "cleared", "discarded"].includes(inputRow.disposition)) return false;
	if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_restarts'").get()) {
		return false;
	}
	try {
		const raw = db.prepare(
			`SELECT restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts, trigger, reason,
				state, launched_attempt_id, created_at, updated_at, record_digest
			FROM main.factory_restarts WHERE from_attempt_id = ?`,
		).get(attempt.attempt_id) as StoredRestart | undefined;
		if (!raw) return false;
		const row = validateRestartRow(raw);
		if (row.factory_id !== attempt.factory_id || row.input_id !== attempt.input_id || row.state !== "launched" || !row.launched_attempt_id) {
			return false;
		}
		const launched = db.prepare(
			"SELECT factory_id, input_id FROM main.factory_attempts WHERE attempt_id = ?",
		).get(row.launched_attempt_id) as { factory_id: string; input_id: string } | undefined;
		return Boolean(launched && launched.factory_id === attempt.factory_id && launched.input_id === attempt.input_id);
	} catch {
		return false;
	}
}

function tailDispositionMatches(
	tailState: string,
	disposition: string,
	options?: { tailDiscarded?: boolean; terminalState?: string },
): boolean {
	if (tailState === "settled" || tailState === "cleared") return disposition === tailState;
	if (tailState === "released") return disposition === "running";
	if (tailState === "proven_not_released" && options?.tailDiscarded) {
		return disposition === "discarded" || (options.terminalState === "settled" && disposition === "settled");
	}
	if (tailState === "reserved" || tailState === "failed_before_release" || tailState === "proven_not_released") return disposition === "launching";
	return false;
}

function isValidSettledRestartSource(
	cur: TerminallySupersededSiblingView,
	next: TerminallySupersededSiblingView | undefined,
	expectedFactoryId: string,
	boundVersion: string,
	restartedLinks: ReadonlyMap<string, string> | undefined,
): boolean {
	if (!next || !restartedLinks || restartedLinks.size === 0) return false;
	return cur.state === "settled"
		&& cur.factory_id === expectedFactoryId
		&& cur.bound_version === boundVersion
		&& isOneAuthorized(cur.release_authorized)
		&& cur.release_authorized_at !== null
		&& Boolean(cur.release_token_digest && /^[a-f0-9]{64}$/.test(cur.release_token_digest))
		&& Boolean(cur.release_nonce_digest && /^[a-f0-9]{64}$/.test(cur.release_nonce_digest))
		&& cur.has_terminal_record
		&& restartedLinks.get(cur.attempt_id) === next.attempt_id;
}

function validPrecedingSiblings(
	siblings: readonly TerminallySupersededSiblingView[],
	terminalIdx: number,
	expectedFactoryId: string,
	boundVersion: string,
	restartedLinks: ReadonlyMap<string, string> | undefined,
): boolean {
	for (let i = 0; i < terminalIdx; i++) {
		const cur = siblings[i]!;
		if (cur.state === "proven_not_released" && isZeroAuthorized(cur.release_authorized)) {
			continue;
		}
		if (isValidSettledRestartSource(cur, siblings[i + 1], expectedFactoryId, boundVersion, restartedLinks)) {
			continue;
		}
		return false;
	}
	return true;
}

/**
 * True when a proven non-release tail attempt was discarded — either by calling off
 * a pending `launch_not_released` restart or by directly discarding the failed launch.
 */
export function isDiscardedNonReleaseTail(
	tail: Pick<TerminallySupersededSiblingView, "attempt_id" | "state"> | undefined,
	inputDisposition: string,
	discardedNonReleaseAttemptIds?: ReadonlySet<string>,
): boolean {
	return Boolean(
		tail && (
			discardedNonReleaseAttemptIds?.has(tail.attempt_id)
			|| (inputDisposition === "discarded" && tail.state === "proven_not_released")
		),
	);
}

function validRestartedTail(
	siblings: readonly TerminallySupersededSiblingView[],
	terminalIdx: number,
	inputRow: { factory_id: string; bound_version: string; disposition: string },
	expectedFactoryId: string,
	boundVersion: string,
	restartedLinks: ReadonlyMap<string, string> | undefined,
	discardedNonReleaseAttemptIds?: ReadonlySet<string>,
): boolean {
	if (terminalIdx === siblings.length - 1) {
		return inputRow.disposition === siblings[terminalIdx]!.state;
	}
	if (!restartedLinks || restartedLinks.size === 0) return false;
	for (let i = terminalIdx; i < siblings.length - 1; i++) {
		const cur = siblings[i]!;
		if (cur.factory_id !== expectedFactoryId || cur.bound_version !== boundVersion) return false;
		if (cur.state === "proven_not_released" && isZeroAuthorized(cur.release_authorized)) {
			continue;
		}
		if (isValidSettledRestartSource(cur, siblings[i + 1], expectedFactoryId, boundVersion, restartedLinks)) {
			continue;
		}
		return false;
	}
	const tail = siblings[siblings.length - 1]!;
	return tail.factory_id === expectedFactoryId
		&& tail.bound_version === boundVersion
		&& tailDispositionMatches(tail.state, inputRow.disposition, {
			tailDiscarded: isDiscardedNonReleaseTail(tail, inputRow.disposition, discardedNonReleaseAttemptIds),
			terminalState: siblings[terminalIdx]!.state,
		});
}

/**
 * Shared pure structural/invariant evaluator for a "terminally superseded non-release" attempt.
 * Both read-only inspection (`inspectLaunchEvidence`) and SQLite/release-gate checks
 * (`verifyTerminallySupersededNonReleaseAttempt`) delegate to this single implementation.
 */
export function evaluateTerminallySupersededStructure(params: {
	attempt: TerminallySupersededAttemptView;
	inputRow: { factory_id: string; bound_version: string; disposition: string };
	siblings: readonly TerminallySupersededSiblingView[];
	hasActiveHold: boolean;
	matchingManagedRuns: readonly StoredManagedRun[];
	expectedFactoryId: string;
	expectedFactoryName: string;
	expectedStateDbPath: string;
	restartedLinks?: ReadonlyMap<string, string>;
	discardedNonReleaseAttemptIds?: ReadonlySet<string>;
}): { matched: false } | { matched: true; ok: true; managedRunPresent: boolean } | { matched: true; ok: false; reason: string } {
	const {
		attempt,
		inputRow,
		siblings,
		hasActiveHold,
		matchingManagedRuns,
		expectedFactoryId,
		expectedFactoryName,
		expectedStateDbPath,
		restartedLinks,
		discardedNonReleaseAttemptIds,
	} = params;
	if (attempt.state !== "proven_not_released") {
		return { matched: false };
	}
	const attemptIdx = siblings.findIndex(item => item.attempt_id === attempt.attempt_id);
	if (attemptIdx < 0) {
		return { matched: false };
	}
	const hasLaterTerminalCandidate = siblings.some(
		(candidate, idx) => idx > attemptIdx && (candidate.state === "settled" || candidate.state === "cleared"),
	);
	if (!hasLaterTerminalCandidate) {
		return { matched: false };
	}
	if (
		attempt.factory_id !== expectedFactoryId
		|| !isZeroAuthorized(attempt.release_authorized)
		|| attempt.release_authorized_at !== null
		|| attempt.release_token_digest !== null
		|| attempt.release_nonce_digest !== null
		|| attempt.error !== PROVEN_NON_RELEASE_ERROR
	) {
		return { matched: true, ok: false, reason: `Superseded proven_not_released attempt ${attempt.attempt_id} has invalid release or error metadata` };
	}
	const terminalIdx = siblings.findIndex(
		(item, idx) => idx > attemptIdx && (item.state === "settled" || item.state === "cleared"),
	);
	const later = terminalIdx >= 0 ? siblings[terminalIdx] : undefined;
	if (
		!later
		|| !validPrecedingSiblings(siblings, terminalIdx, expectedFactoryId, attempt.bound_version, restartedLinks)
		|| later.factory_id !== expectedFactoryId
		|| later.input_id !== attempt.input_id
		|| later.bound_version !== attempt.bound_version
		|| !isOneAuthorized(later.release_authorized)
		|| later.release_authorized_at === null
		|| !later.release_token_digest
		|| !/^[a-f0-9]{64}$/.test(later.release_token_digest)
		|| !later.release_nonce_digest
		|| !/^[a-f0-9]{64}$/.test(later.release_nonce_digest)
		|| !later.has_terminal_record
		|| inputRow.factory_id !== expectedFactoryId
		|| inputRow.bound_version !== attempt.bound_version
		|| !validRestartedTail(siblings, terminalIdx, inputRow, expectedFactoryId, attempt.bound_version, restartedLinks, discardedNonReleaseAttemptIds)
	) {
		return { matched: true, ok: false, reason: `Superseded attempt ${attempt.attempt_id} conflicts with sibling attempt or input disposition "${inputRow.disposition}"` };
	}
	const tailIsDiscarded = isDiscardedNonReleaseTail(siblings[siblings.length - 1], inputRow.disposition, discardedNonReleaseAttemptIds);
	if (hasActiveHold && (terminalIdx === siblings.length - 1 || tailIsDiscarded)) {
		return { matched: true, ok: false, reason: `Superseded attempt ${attempt.attempt_id} still has an active capacity hold` };
	}
	if (matchingManagedRuns.length > 1) {
		return { matched: true, ok: false, reason: `Superseded attempt ${attempt.attempt_id} has multiple coordination managed_run records` };
	}
	let managedRunPresent = false;
	if (matchingManagedRuns.length === 1) {
		let mr: StoredManagedRun;
		try {
			mr = validateManagedRunRow(matchingManagedRuns[0]!);
		} catch (error) {
			return { matched: true, ok: false, reason: errorMessage(error) };
		}
		if (
			mr.task_id !== attempt.task_id
			|| mr.request_id_digest !== sha256Hex(attempt.request_id)
			|| mr.factory_id !== expectedFactoryId
			|| mr.factory_name !== expectedFactoryName
			|| mr.factory_db_path !== expectedStateDbPath
			|| mr.input_id !== attempt.input_id
			|| mr.attempt_id !== attempt.attempt_id
			|| mr.canonical_checkout !== attempt.canonical_checkout
			|| mr.checkout_key !== attempt.checkout_key
		) {
			return { matched: true, ok: false, reason: "Managed run association is missing or mismatched" };
		}
		managedRunPresent = true;
	}
	return { matched: true, ok: true, managedRunPresent };
}

/**
 * Shared pure structural/invariant evaluator for a `proven_not_released` attempt belonging to an
 * input whose pending `launch_not_released` restart was called off via `/factory discard`.
 */
export function evaluateDiscardedNonReleaseStructure(params: {
	attempt: TerminallySupersededAttemptView;
	inputRow: { factory_id: string; bound_version: string; disposition: string };
	siblings: readonly TerminallySupersededSiblingView[];
	hasActiveHold: boolean;
	matchingManagedRuns: readonly StoredManagedRun[];
	expectedFactoryId: string;
	expectedFactoryName: string;
	expectedStateDbPath: string;
	restartedLinks?: ReadonlyMap<string, string>;
	discardedNonReleaseAttemptIds?: ReadonlySet<string>;
}): { matched: false } | { matched: true; ok: true; managedRunPresent: boolean } | { matched: true; ok: false; reason: string } {
	const {
		attempt,
		inputRow,
		siblings,
		hasActiveHold,
		matchingManagedRuns,
		expectedFactoryId,
		expectedFactoryName,
		expectedStateDbPath,
		restartedLinks,
		discardedNonReleaseAttemptIds,
	} = params;
	if (attempt.state !== "proven_not_released" || (inputRow.disposition !== "discarded" && inputRow.disposition !== "settled")) {
		return { matched: false };
	}
	const attemptIdx = siblings.findIndex(item => item.attempt_id === attempt.attempt_id);
	const tail = siblings[siblings.length - 1];
	if (attemptIdx < 0 || !tail || !isDiscardedNonReleaseTail(tail, inputRow.disposition, discardedNonReleaseAttemptIds)) {
		return { matched: false };
	}
	if (
		attempt.factory_id !== expectedFactoryId
		|| !isZeroAuthorized(attempt.release_authorized)
		|| attempt.release_authorized_at !== null
		|| attempt.release_token_digest !== null
		|| attempt.release_nonce_digest !== null
		|| attempt.error !== PROVEN_NON_RELEASE_ERROR
		|| inputRow.factory_id !== expectedFactoryId
		|| inputRow.bound_version !== attempt.bound_version
		|| tail.factory_id !== expectedFactoryId
		|| tail.bound_version !== attempt.bound_version
		|| tail.state !== "proven_not_released"
		|| !isZeroAuthorized(tail.release_authorized)
	) {
		return { matched: true, ok: false, reason: `Discarded proven_not_released attempt ${attempt.attempt_id} has invalid release or input metadata` };
	}
	if (inputRow.disposition === "settled") {
		let lastSettledIdx = -1;
		for (let i = 0; i < siblings.length; i++) {
			if (siblings[i]!.state === "settled") lastSettledIdx = i;
		}
		if (
			lastSettledIdx < 0
			|| lastSettledIdx >= attemptIdx
			|| !validPrecedingSiblings(siblings, lastSettledIdx, expectedFactoryId, attempt.bound_version, restartedLinks)
			|| !isValidSettledRestartSource(siblings[lastSettledIdx]!, siblings[lastSettledIdx + 1], expectedFactoryId, attempt.bound_version, restartedLinks)
		) {
			return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} conflicts with input disposition "settled" without a valid earlier settled run` };
		}
		for (let i = lastSettledIdx + 1; i < siblings.length - 1; i++) {
			const cur = siblings[i]!;
			if (cur.factory_id !== expectedFactoryId || cur.bound_version !== attempt.bound_version) {
				return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} conflicts with sibling attempt identity` };
			}
			if (cur.state !== "proven_not_released" || !isZeroAuthorized(cur.release_authorized)) {
				return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} conflicts with sibling attempt state "${cur.state}"` };
			}
		}
	}
	for (let i = attemptIdx; i < siblings.length - 1; i++) {
		const cur = siblings[i]!;
		if (cur.factory_id !== expectedFactoryId || cur.bound_version !== attempt.bound_version) {
			return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} conflicts with sibling attempt identity` };
		}
		if (cur.state === "proven_not_released" && isZeroAuthorized(cur.release_authorized)) continue;
		if (isValidSettledRestartSource(cur, siblings[i + 1], expectedFactoryId, attempt.bound_version, restartedLinks)) continue;
		return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} conflicts with sibling attempt state "${cur.state}"` };
	}
	if (hasActiveHold) {
		return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} still has an active capacity hold` };
	}
	if (matchingManagedRuns.length > 1) {
		return { matched: true, ok: false, reason: `Discarded attempt ${attempt.attempt_id} has multiple coordination managed_run records` };
	}
	let managedRunPresent = false;
	if (matchingManagedRuns.length === 1) {
		let mr: StoredManagedRun;
		try {
			mr = validateManagedRunRow(matchingManagedRuns[0]!);
		} catch (error) {
			return { matched: true, ok: false, reason: errorMessage(error) };
		}
		if (
			mr.task_id !== attempt.task_id
			|| mr.request_id_digest !== sha256Hex(attempt.request_id)
			|| mr.factory_id !== expectedFactoryId
			|| mr.factory_name !== expectedFactoryName
			|| mr.factory_db_path !== expectedStateDbPath
			|| mr.input_id !== attempt.input_id
			|| mr.attempt_id !== attempt.attempt_id
			|| mr.canonical_checkout !== attempt.canonical_checkout
			|| mr.checkout_key !== attempt.checkout_key
		) {
			return { matched: true, ok: false, reason: "Managed run association is missing or mismatched" };
		}
		managedRunPresent = true;
	}
	return { matched: true, ok: true, managedRunPresent };
}

/**
 * Load validated `from_attempt_id`s for `launch_not_released` restarts that were discarded on an input.
 */
function loadDiscardedNonReleaseAttemptIds(
	db: DatabaseSync,
	version: number,
	factoryId: string,
	inputId: string,
): { ok: true; ids: Set<string> } | { ok: false; reason: string } {
	const ids = new Set<string>();
	if (version < 15) return { ok: true, ids };
	if (!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_restarts'").get()) {
		return { ok: false, reason: MISSING_RESTART_TABLE_ERROR };
	}
	try {
		const rows = db.prepare(
			`SELECT restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts, trigger, reason,
				state, launched_attempt_id, created_at, updated_at, record_digest
			FROM main.factory_restarts WHERE factory_id = ? AND input_id = ? AND trigger = 'launch_not_released' AND state = 'discarded'`,
		).all(factoryId, inputId) as unknown as StoredRestart[];
		for (const raw of rows) {
			const row = validateRestartRow(raw);
			ids.add(row.from_attempt_id);
		}
		return { ok: true, ids };
	} catch (error) {
		return { ok: false, reason: errorMessage(error) };
	}
}

/**
 * Verify whether a `proven_not_released` attempt belongs to an input whose pending
 * `launch_not_released` restart was discarded via `/factory discard` (with holds released
 * and non-release evidence verified).
 */
export function verifyDiscardedNonReleaseAttempt(params: {
	db: DatabaseSync;
	attempt: StoredAttemptWithRowId;
	inputRow: StoredInput;
	meta: FactoryManagedInfo;
	releaseMarkerPresent?: boolean;
	sessionDirRemoved?: boolean;
}): { matched: false } | { matched: true; ok: true; managedRunPresent: boolean } | { matched: true; ok: false; reason: string } {
	const { db, attempt, inputRow, meta } = params;
	if (attempt.state !== "proven_not_released" || (inputRow.disposition !== "discarded" && inputRow.disposition !== "settled")) {
		return { matched: false };
	}
	const mainVersion = Number(db.prepare("PRAGMA main.user_version").get()?.user_version ?? 0);
	const discardedIdsRes = loadDiscardedNonReleaseAttemptIds(db, mainVersion, meta.factory_id, meta.input_id);
	if (!discardedIdsRes.ok) {
		return { matched: true, ok: false, reason: discardedIdsRes.reason };
	}
	if (discardedIdsRes.ids.size === 0 && inputRow.disposition !== "discarded") {
		return { matched: false };
	}
	let siblingsRaw: StoredAttemptWithRowId[];
	try {
		siblingsRaw = db.prepare(
			`SELECT rowid, attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
				release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
			FROM main.factory_attempts WHERE factory_id = ? AND input_id = ? ORDER BY created_at ASC, rowid ASC`,
		).all(meta.factory_id, meta.input_id) as unknown as StoredAttemptWithRowId[];
	} catch (error) {
		return { matched: true, ok: false, reason: errorMessage(error) };
	}
	const siblings: TerminallySupersededSiblingView[] = [];
	for (const raw of siblingsRaw) {
		try {
			const validated = validateAttemptRow(raw);
			siblings.push({
				attempt_id: validated.attempt_id,
				factory_id: validated.factory_id,
				input_id: validated.input_id,
				bound_version: validated.bound_version,
				state: validated.state,
				release_authorized: validated.release_authorized,
				release_authorized_at: validated.release_authorized_at,
				release_token_digest: validated.release_token_digest,
				release_nonce_digest: validated.release_nonce_digest,
				has_terminal_record: typeof validated.error === "string" && validated.error.length > 0,
			});
		} catch (error) {
			return { matched: true, ok: false, reason: errorMessage(error) };
		}
	}
	const restartLinksResult = loadValidatedRestartLinks(db, mainVersion, meta.factory_id, meta.input_id);
	if (!restartLinksResult.ok) {
		return { matched: true, ok: false, reason: restartLinksResult.reason };
	}
	const hasActiveHold = Boolean(
		db.prepare("SELECT 1 AS x FROM main.factory_holds WHERE attempt_id = ? OR input_id = ?").get(attempt.attempt_id, attempt.input_id)
		|| db.prepare("SELECT 1 AS x FROM coord.checkout_holds WHERE attempt_id = ? OR (factory_id = ? AND input_id = ?)").get(attempt.attempt_id, meta.factory_id, attempt.input_id),
	);
	const matchingManagedRuns = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE task_id = ? OR attempt_id = ?`,
	).all(attempt.task_id, attempt.attempt_id) as unknown as StoredManagedRun[];
	const structural = evaluateDiscardedNonReleaseStructure({
		attempt,
		inputRow,
		siblings,
		hasActiveHold,
		matchingManagedRuns,
		expectedFactoryId: meta.factory_id,
		expectedFactoryName: meta.factory_name,
		expectedStateDbPath: meta.state_db_path,
		restartedLinks: restartLinksResult.links,
		discardedNonReleaseAttemptIds: discardedIdsRes.ids,
	});
	if (!structural.matched || !structural.ok) {
		return structural;
	}
	if (params.releaseMarkerPresent) {
		return { matched: true, ok: false, reason: "Contradictory release marker exists for discarded proven non-release" };
	}
	if (params.sessionDirRemoved) {
		return { matched: true, ok: false, reason: "Session directory is unavailable to verify discarded non-release evidence" };
	}
	try {
		verifyFactoryNonReleaseEvidence(attempt.task_id, meta, { db, requireAbortWhenError: true, rejectUncertainManifest: true });
	} catch (error) {
		return { matched: true, ok: false, reason: errorMessage(error) };
	}
	return structural;
}

/**
 * Verify whether an attempt is a "terminally superseded non-release" attempt:
 * `proven_not_released`, `release_authorized = 0`, all release digests/timestamps null,
 * exact error `"release permission was never committed"`, a strictly later sibling attempt of the
 * same factory+input in `settled` or `cleared` with `release_authorized = 1` matching `input.disposition`,
 * no hold referencing the attempt (or settled/cleared input), exact `coord.managed_runs` match if present,
 * and full non-release evidence (manifests error/pre-release, `release.json` absent, abort and index intact).
 */
export function verifyTerminallySupersededNonReleaseAttempt(params: {
	db: DatabaseSync;
	attempt: StoredAttemptWithRowId;
	inputRow: StoredInput;
	meta: FactoryManagedInfo;
	releaseMarkerPresent?: boolean;
	sessionDirRemoved?: boolean;
}): { matched: false } | { matched: true; ok: true; managedRunPresent: boolean } | { matched: true; ok: false; reason: string } {
	const { db, attempt, inputRow, meta } = params;
	if (attempt.state !== "proven_not_released") {
		return { matched: false };
	}
	let siblingsRaw: StoredAttemptWithRowId[];
	try {
		siblingsRaw = db.prepare(
			`SELECT rowid, attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
				release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
			FROM main.factory_attempts WHERE factory_id = ? AND input_id = ? ORDER BY created_at ASC, rowid ASC`,
		).all(meta.factory_id, meta.input_id) as unknown as StoredAttemptWithRowId[];
	} catch (error) {
		return { matched: true, ok: false, reason: errorMessage(error) };
	}
	const siblings: TerminallySupersededSiblingView[] = [];
	for (const raw of siblingsRaw) {
		try {
			const validated = validateAttemptRow(raw);
			siblings.push({
				attempt_id: validated.attempt_id,
				factory_id: validated.factory_id,
				input_id: validated.input_id,
				bound_version: validated.bound_version,
				state: validated.state,
				release_authorized: validated.release_authorized,
				release_authorized_at: validated.release_authorized_at,
				release_token_digest: validated.release_token_digest,
				release_nonce_digest: validated.release_nonce_digest,
				has_terminal_record: typeof validated.error === "string" && validated.error.length > 0,
			});
		} catch (error) {
			return { matched: true, ok: false, reason: errorMessage(error) };
		}
	}
	const mainVersion = Number(db.prepare("PRAGMA main.user_version").get()?.user_version ?? 0);
	const restartLinksResult = loadValidatedRestartLinks(db, mainVersion, meta.factory_id, meta.input_id);
	if (!restartLinksResult.ok) {
		return { matched: true, ok: false, reason: restartLinksResult.reason };
	}
	const discardedIdsRes = loadDiscardedNonReleaseAttemptIds(db, mainVersion, meta.factory_id, meta.input_id);
	if (!discardedIdsRes.ok) {
		return { matched: true, ok: false, reason: discardedIdsRes.reason };
	}
	const hasDiscardedTail = isDiscardedNonReleaseTail(siblings[siblings.length - 1], inputRow.disposition, discardedIdsRes.ids);
	const hasSettledRestartLink = siblings.some(s => s.state === "settled" && restartLinksResult.links.has(s.attempt_id));
	const hasActiveHold = Boolean(
		db.prepare("SELECT 1 AS x FROM main.factory_holds WHERE attempt_id = ?").get(attempt.attempt_id)
		|| db.prepare("SELECT 1 AS x FROM coord.checkout_holds WHERE attempt_id = ?").get(attempt.attempt_id)
		|| ((!hasSettledRestartLink || hasDiscardedTail) && (
			db.prepare("SELECT 1 AS x FROM main.factory_holds WHERE input_id = ?").get(attempt.input_id)
			|| db.prepare("SELECT 1 AS x FROM coord.checkout_holds WHERE factory_id = ? AND input_id = ?").get(meta.factory_id, attempt.input_id)
		)),
	);
	const matchingManagedRuns = db.prepare(
		`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
		FROM coord.managed_runs WHERE task_id = ? OR attempt_id = ?`,
	).all(attempt.task_id, attempt.attempt_id) as unknown as StoredManagedRun[];
	const structural = evaluateTerminallySupersededStructure({
		attempt,
		inputRow,
		siblings,
		hasActiveHold,
		matchingManagedRuns,
		expectedFactoryId: meta.factory_id,
		expectedFactoryName: meta.factory_name,
		expectedStateDbPath: meta.state_db_path,
		restartedLinks: restartLinksResult.links,
		discardedNonReleaseAttemptIds: discardedIdsRes.ids,
	});
	if (!structural.matched || !structural.ok) {
		return structural;
	}
	if (params.releaseMarkerPresent) {
		return { matched: true, ok: false, reason: "Contradictory release marker exists for historical proven non-release" };
	}
	if (params.sessionDirRemoved) {
		return { matched: true, ok: false, reason: "Session directory is unavailable to verify superseded non-release evidence" };
	}
	try {
		verifyFactoryNonReleaseEvidence(attempt.task_id, meta, { db, requireAbortWhenError: true, rejectUncertainManifest: true });
	} catch (error) {
		return { matched: true, ok: false, reason: errorMessage(error) };
	}
	return structural;
}

/**
 * Read-only validation of factory release proof across run-local manifest.json, sidecar metadata,
 * release.json, and durable SQLite factory + coordination databases. Never mutates files or databases.
 */
export function inspectFactoryReleaseState(params: {
	taskId: string;
	token: string;
	sessionDir: string;
	sessionDirRemoved?: boolean;
	primaryMeta: unknown;
	indexRunPath?: string;
	releaseMarker?: unknown;
}): FactoryReleaseCheckResult {
	const { taskId, token, sessionDir, sessionDirRemoved, primaryMeta, indexRunPath, releaseMarker } = params;
	try {
		assertTaskId(taskId);
	} catch (error) {
		return {
			kind: "uncertain",
			reason: errorMessage(error),
			release_marker_present: releaseMarker !== undefined,
		};
	}
	const releasePath = join(sessionDir, "release.json");
	let releaseMarkerPresent = releaseMarker !== undefined;
	let sessionExists = false;
	try {
		assertNoSymlinkPath(sessionDir);
		sessionExists = pathEntryExists(sessionDir);
		if (sessionExists && !lstatSync(sessionDir).isDirectory()) {
			return {
				kind: "uncertain",
				reason: "Session directory path is not a directory",
				release_marker_present: releaseMarkerPresent || releaseMarker !== undefined,
			};
		}
		if (!releaseMarkerPresent) {
			releaseMarkerPresent = pathEntryExists(releasePath);
		}
	} catch (error) {
		return {
			kind: "uncertain",
			reason: `Unable to inspect release.json marker: ${errorMessage(error)}`,
			release_marker_present: releaseMarkerPresent || releaseMarker !== undefined,
		};
	}
	const fail = (
		reason: string,
		extra?: { release_authorized?: boolean; attempt_state?: string; marker_publication_pending?: boolean; verified_binding?: FactoryReleaseCheckResult["verified_binding"]; db_errcode?: number; db_code?: string },
	): FactoryReleaseCheckResult => ({
		kind: "uncertain",
		reason,
		release_marker_present: releaseMarkerPresent,
		...extra,
	});

	if (primaryMeta === undefined) {
		return fail("Missing factory_managed metadata on run");
	}
	let meta: FactoryManagedInfo;
	try {
		meta = parseNormalizedFactoryManagedInfo(primaryMeta, "factory_managed");
	} catch (error) {
		const errcode = (error as { errcode?: unknown } | undefined)?.errcode;
		const code = (error as { code?: unknown } | undefined)?.code;
		return fail(errorMessage(error), {
			...(typeof errcode === "number" ? { db_errcode: errcode } : {}),
			...(typeof code === "string" ? { db_code: code } : {}),
		});
	}
	const expectedSessionDir = join(meta.canonical_checkout, ".pi", "agent-sessions", taskId);
	if (sessionDir !== expectedSessionDir) {
		return fail("Session directory does not match factory_managed canonical_checkout");
	}

	const requireLocalEvidence = sessionExists || !sessionDirRemoved;
	if (requireLocalEvidence) {
		const localManifestPath = join(sessionDir, "manifest.json");
		try {
			readAndValidateManagedManifest({
				manifestPath: localManifestPath,
				taskId,
				expectedToken: token,
				expectedSessionDir: sessionDir,
				expectedMeta: meta,
				sourceLabel: "run manifest.json",
			});
		} catch (error) {
			const msg = errorMessage(error);
			return fail(msg.startsWith("Missing ") ? msg : `Invalid run manifest.json: ${msg}`);
		}
		if (sessionDirRemoved) {
			return fail("Contradictory session_dir_removed flag while session directory exists");
		}

		const sidecarPath = factoryRunPath(sessionDir);
		try {
			if (!pathEntryExists(sidecarPath)) {
				return fail("Missing factory-run.json sidecar");
			}
			const rawSidecar = readRegularJsonNoSymlink<Record<string, unknown>>(sidecarPath, "factory-run.json");
			const sidecarMeta = parseNormalizedFactoryManagedInfo(rawSidecar, "factory-run.json");
			if (rawSidecar.task_id !== undefined && rawSidecar.task_id !== taskId) {
				return fail("factory-run.json task_id mismatch");
			}
			const mismatch = metadataMismatch(meta, sidecarMeta, "factory-run.json");
			if (mismatch) return fail(mismatch);
		} catch (error) {
			return fail(`Invalid factory-run.json sidecar: ${errorMessage(error)}`);
		}
	}

	if (indexRunPath) {
		try {
			if (pathEntryExists(indexRunPath)) {
				const rawIndexRun = readRegularJsonNoSymlink<Record<string, unknown>>(indexRunPath, "factory run index");
				const indexMeta = parseNormalizedFactoryManagedInfo(rawIndexRun, "factory run index");
				if (rawIndexRun.task_id !== undefined && rawIndexRun.task_id !== taskId) {
					return fail("Factory run index task_id mismatch");
				}
				const mismatch = metadataMismatch(meta, indexMeta, "factory run index");
				if (mismatch) return fail(mismatch);
			}
		} catch (error) {
			return fail(`Invalid factory run index metadata: ${errorMessage(error)}`);
		}
	}

	let parsedMarker: FactoryReleaseMarker | undefined;
	let markerValid = false;
	let markerError: string | undefined;
	if (releaseMarkerPresent) {
		try {
			const rawRelease = releaseMarker !== undefined
				? releaseMarker
				: readRegularJsonNoSymlink<unknown>(releasePath, "release.json");
			parsedMarker = parseFactoryReleaseMarker(rawRelease, {
				task_id: taskId,
				token,
				factory_managed: { ...meta, bound_version: meta.bound_version },
			});
			markerValid = true;
		} catch (error) {
			markerError = `Invalid release.json marker: ${errorMessage(error)}`;
		}
	}

	try {
		assertNoSymlinkPath(meta.state_db_path);
		assertNoSymlinkPath(meta.coord_db_path);
		const anchorPath = coordAnchorPath(meta.coord_db_path);
		if (!pathEntryExists(meta.state_db_path) || !lstatSync(meta.state_db_path).isFile()) {
			return fail("Factory state database is missing");
		}
		if (!pathEntryExists(meta.coord_db_path) || !lstatSync(meta.coord_db_path).isFile()) {
			return fail("Factory coordination database is missing");
		}
		if (!pathEntryExists(anchorPath) || !lstatSync(anchorPath).isFile()) {
			return fail("Factory coordination continuity anchor is missing");
		}
		const anchor = parseCoordAnchor(readRegularJsonNoSymlink<unknown>(anchorPath, "coordination continuity anchor"));
		if (anchor.state !== "committed") {
			return fail(`Factory coordination continuity anchor is not committed (${anchor.state})`);
		}

		const tokenDigest = sha256Hex(token);
		const requestIdDigest = sha256Hex(meta.request_id);
		const db = new DatabaseSync(meta.state_db_path, { readOnly: true });
		try {
			db.exec("PRAGMA busy_timeout = 5000;");
			db.prepare("ATTACH DATABASE ? AS coord").run(meta.coord_db_path);
			db.exec("PRAGMA query_only = ON; BEGIN");
			const version = db.prepare("PRAGMA main.user_version").get()?.user_version;
			const coordVersion = db.prepare("PRAGMA coord.user_version").get()?.user_version;
			if ((version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13 && version !== 14 && version !== 15 && version !== 16 && version !== 17 && version !== 18 && version !== 19 && version !== FACTORY_STORAGE_VERSION) || coordVersion !== 2) {
				return fail(`Unsupported factory storage version (main=${version}, coord=${coordVersion})`);
			}
			if (version >= 12 && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_constraint_proposals'").get()) {
				return fail("Factory constraint proposal table is missing; restore the original evidence");
			}
			if (version >= 13 && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_deletions'").get()) {
				return fail(MISSING_DELETION_TABLE_ERROR);
			}
			if (version >= 14 && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_input_outcomes'").get()) {
				return fail(MISSING_OUTCOME_TABLE_ERROR);
			}
			if (version >= 15 && !db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'factory_restarts'").get()) {
				return fail(MISSING_RESTART_TABLE_ERROR);
			}
			const coordMeta = db.prepare("SELECT id, anchor_id, created_at, record_digest FROM coord.coord_meta WHERE id = 1").get() as
				| { id: number; anchor_id: string; created_at: string; record_digest: string }
				| undefined;
			if (!coordMeta || coordMetaRecordDigest(coordMeta.id, coordMeta.anchor_id, coordMeta.created_at) !== coordMeta.record_digest || coordMeta.anchor_id !== anchor.anchor_id) {
				return fail("Factory coordination continuity anchor mismatch");
			}

			const rawAttempt = db.prepare(
				`SELECT rowid, attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
					release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
				FROM main.factory_attempts WHERE attempt_id = ?`,
			).get(meta.attempt_id) as StoredAttemptWithRowId | undefined;
			if (!rawAttempt) {
				return fail("Factory attempt record is missing or mismatched");
			}
			const attempt = validateAttemptRow(rawAttempt);
			if (
				attempt.factory_id !== meta.factory_id
				|| attempt.input_id !== meta.input_id
				|| attempt.bound_version !== meta.bound_version
				|| attempt.request_id !== meta.request_id
				|| attempt.task_id !== taskId
				|| attempt.canonical_checkout !== meta.canonical_checkout
				|| attempt.checkout_key !== meta.checkout_key
			) {
				return fail("Factory attempt record is missing or mismatched");
			}

			// The durable input must record the same bound version as the attempt: together they independently verify the claimed binding.
			let verified_binding: FactoryReleaseCheckResult["verified_binding"];
			try {
				const boundInput = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM main.factory_inputs WHERE input_id = ?").get(meta.input_id) as StoredInput | undefined;
				const verifiedInput = boundInput ? validateInputRow(boundInput) : undefined;
				if (verifiedInput && verifiedInput.factory_id === meta.factory_id && verifiedInput.bound_version === meta.bound_version) {
					verified_binding = { factory_id: meta.factory_id, bound_version: meta.bound_version, state_db_path: meta.state_db_path };
				}
			} catch { /* an unverifiable input record leaves the binding unverified */ }
			const attemptFailExtra = {
				release_authorized: attempt.release_authorized === 1,
				attempt_state: attempt.state,
				...(verified_binding ? { verified_binding } : {}),
			};
			if (version === 4) {
				if (meta.bound_version !== "v1") {
					return fail(`Factory bound_version ${meta.bound_version} is incompatible with schema version 4`, attemptFailExtra);
				}
				const rawFactory = db.prepare(
					"SELECT factory_id, name, definition, digest FROM main.factories WHERE factory_id = ?",
				).get(meta.factory_id) as { factory_id: string; name: string; definition: string; digest: string } | undefined;
				if (!rawFactory || sha256Hex(rawFactory.definition) !== rawFactory.digest) {
					return fail(`Factory definition evidence is missing or corrupt for ${meta.factory_id} (v1)`, attemptFailExtra);
				}
				let parsedDef: unknown;
				try { parsedDef = JSON.parse(rawFactory.definition); } catch {
					return fail(`Factory definition JSON is corrupt for ${meta.factory_id} (v1)`, attemptFailExtra);
				}
				if (!parsedDef || typeof parsedDef !== "object" || (parsedDef as { project_cwd?: unknown }).project_cwd !== meta.canonical_checkout) {
					return fail(`Factory bound definition v1 checkout contradicts attempt metadata`, attemptFailExtra);
				}
			} else {
				const rawVer = db.prepare(
					"SELECT factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest FROM main.factory_versions WHERE factory_id = ? AND version = ?",
				).get(meta.factory_id, meta.bound_version) as StoredFactoryVersion | undefined;
				if (!rawVer) {
					return fail(`Factory bound version ${meta.bound_version} is missing for ${meta.factory_id}`, attemptFailExtra);
				}
				let verifiedVer: StoredFactoryVersion;
				try {
					verifiedVer = validateFactoryVersionRow(rawVer);
				} catch (error) {
					return fail(errorMessage(error), attemptFailExtra);
				}
				let parsedDef: unknown;
				try { parsedDef = JSON.parse(verifiedVer.definition); } catch {
					return fail(`Factory definition JSON is corrupt for ${meta.factory_id} (${meta.bound_version})`, attemptFailExtra);
				}
				if (!parsedDef || typeof parsedDef !== "object" || (parsedDef as { project_cwd?: unknown }).project_cwd !== meta.canonical_checkout) {
					return fail(`Factory bound definition ${meta.bound_version} checkout contradicts attempt metadata`, attemptFailExtra);
				}
			}
			const rawInputRow = db.prepare(
				`SELECT input_id, factory_id, reference, queue_position, bound_version, disposition,
					brief, brief_bytes, brief_digest, accepted_at, record_digest
				FROM main.factory_inputs WHERE input_id = ?`,
			).get(meta.input_id) as StoredInput | undefined;
			if (!rawInputRow) {
				return fail("Factory input record is missing or mismatched", attemptFailExtra);
			}
			let inputRow: StoredInput;
			try {
				inputRow = validateInputRow(rawInputRow);
			} catch (error) {
				return fail(errorMessage(error), attemptFailExtra);
			}
			if (inputRow.factory_id !== meta.factory_id || inputRow.bound_version !== meta.bound_version) {
				return fail("Factory input record is missing or mismatched", attemptFailExtra);
			}

			// A settled or operator-cleared attempt no longer owns either hold: its release proof is the attempt, input and run association plus the release marker.
			if (attempt.state === "settled" || attempt.state === "cleared") {
				const dispositionOk = inputRow.disposition === attempt.state
					|| isValidRestartedSourceAttempt(db, Number(version), attempt, inputRow);
				if (
					attempt.release_authorized !== 1 || !dispositionOk
					|| attempt.release_token_digest !== tokenDigest
					|| !attempt.release_nonce_digest || !/^[a-f0-9]{64}$/.test(attempt.release_nonce_digest)
				) return fail(`Contradictory settled or cleared state (attempt=${attempt.state}, input=${inputRow.disposition})`, attemptFailExtra);
				const settledHolds = [
					db.prepare("SELECT 1 AS x FROM main.factory_holds WHERE attempt_id = ?").get(meta.attempt_id),
					db.prepare("SELECT 1 AS x FROM coord.checkout_holds WHERE attempt_id = ?").get(meta.attempt_id),
				];
				if (settledHolds.some(Boolean)) return fail("A settled or cleared attempt still owns a capacity hold", attemptFailExtra);
				const settledRunRaw = db.prepare(
					`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
					FROM coord.managed_runs WHERE task_id = ?`,
				).get(taskId) as StoredManagedRun | undefined;
				let settledRun: StoredManagedRun | undefined;
				try { settledRun = settledRunRaw ? validateManagedRunRow(settledRunRaw) : undefined; } catch (error) { return fail(errorMessage(error), attemptFailExtra); }
				if (settledRun && (settledRun.request_id_digest !== requestIdDigest || settledRun.factory_id !== meta.factory_id || settledRun.attempt_id !== meta.attempt_id || settledRun.input_id !== meta.input_id || settledRun.canonical_checkout !== meta.canonical_checkout || settledRun.checkout_key !== meta.checkout_key)) {
					return fail("Settled run association is mismatched", attemptFailExtra);
				}
				if (sessionDirRemoved) return fail("Session directory is unavailable to verify release.json", { release_authorized: true, attempt_state: attempt.state });
				if (!releaseMarkerPresent || !markerValid || !parsedMarker) return fail(markerError ?? "Release marker is missing or invalid for a settled attempt", { release_authorized: true, attempt_state: attempt.state });
				if (sha256Hex(parsedMarker.factory_managed.release_nonce) !== attempt.release_nonce_digest) return fail("Invalid release.json marker: Release marker nonce digest mismatch", { release_authorized: true, attempt_state: attempt.state });
				return { kind: "released", release_authorized: true, attempt_state: attempt.state, release_marker_present: true, submitted_brief: inputRow.brief, submitted_brief_digest: inputRow.brief_digest, ...(verified_binding ? { verified_binding } : {}) };
			}

			if (attempt.state === "proven_not_released") {
				const superseded = verifyTerminallySupersededNonReleaseAttempt({
					db,
					attempt: { ...attempt, rowid: rawAttempt.rowid },
					inputRow,
					meta,
					releaseMarkerPresent,
					sessionDirRemoved: Boolean(sessionDirRemoved) || !sessionExists,
				});
				if (superseded.matched) {
					if (!superseded.ok) {
						return fail(superseded.reason, attemptFailExtra);
					}
					return {
						kind: "historical_non_release",
						release_authorized: false,
						attempt_state: attempt.state,
						release_marker_present: false,
						submitted_brief: inputRow.brief,
						submitted_brief_digest: inputRow.brief_digest,
						...(verified_binding ? { verified_binding } : {}),
					};
				}
				const discarded = verifyDiscardedNonReleaseAttempt({
					db,
					attempt: { ...attempt, rowid: rawAttempt.rowid },
					inputRow,
					meta,
					releaseMarkerPresent,
					sessionDirRemoved: Boolean(sessionDirRemoved) || !sessionExists,
				});
				if (discarded.matched) {
					if (!discarded.ok) {
						return fail(discarded.reason, attemptFailExtra);
					}
					return {
						kind: "historical_non_release",
						release_authorized: false,
						attempt_state: attempt.state,
						release_marker_present: false,
						submitted_brief: inputRow.brief,
						submitted_brief_digest: inputRow.brief_digest,
						...(verified_binding ? { verified_binding } : {}),
					};
				}
			}

			const rawFHold = db.prepare(
				"SELECT factory_id, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest FROM main.factory_holds WHERE factory_id = ?",
			).get(meta.factory_id) as StoredFactoryHold | undefined;
			if (!rawFHold) {
				return fail("Factory slot hold is missing or mismatched", attemptFailExtra);
			}
			let fHold: StoredFactoryHold;
			try {
				fHold = validateFactoryHoldRow(rawFHold);
			} catch (error) {
				return fail(errorMessage(error), attemptFailExtra);
			}
			const historicalProof = attempt.state === "proven_not_released" && attempt.release_authorized === 0 && attempt.release_authorized_at === null && attempt.error === PROVEN_NON_RELEASE_ERROR && attempt.release_token_digest === null && attempt.release_nonce_digest === null;
			const historicalAttempt = historicalProof && (fHold.attempt_id !== meta.attempt_id || fHold.input_id !== meta.input_id || fHold.request_id !== meta.request_id || fHold.task_id !== taskId);
			if (!historicalAttempt && (fHold.attempt_id !== meta.attempt_id || fHold.input_id !== meta.input_id || fHold.request_id !== meta.request_id || fHold.task_id !== taskId)) {
				return fail("Factory slot hold is missing or mismatched", attemptFailExtra);
			}

			const rawCHold = db.prepare(
				`SELECT canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest
				FROM coord.checkout_holds WHERE canonical_checkout = ?`,
			).get(meta.canonical_checkout) as StoredCheckoutHold | undefined;
			if (!rawCHold) {
				return fail("Checkout hold is missing or mismatched", attemptFailExtra);
			}
			let cHold: StoredCheckoutHold;
			try {
				cHold = validateCheckoutHoldRow(rawCHold);
			} catch (error) {
				return fail(errorMessage(error), attemptFailExtra);
			}
			if (
				cHold.checkout_key !== meta.checkout_key
				|| cHold.factory_id !== meta.factory_id
				|| cHold.factory_name !== meta.factory_name
				|| cHold.factory_db_path !== meta.state_db_path
				|| (!historicalAttempt && (cHold.attempt_id !== meta.attempt_id || cHold.input_id !== meta.input_id || cHold.request_id !== meta.request_id || cHold.task_id !== taskId))
			) {
				return fail("Checkout hold is missing or mismatched", attemptFailExtra);
			}

			const rawManagedRun = db.prepare(
				`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest
				FROM coord.managed_runs WHERE task_id = ?`,
			).get(taskId) as StoredManagedRun | undefined;
			if (!rawManagedRun) {
				return fail("Managed run association is missing or mismatched", attemptFailExtra);
			}
			let managedRun: StoredManagedRun;
			try {
				managedRun = validateManagedRunRow(rawManagedRun);
			} catch (error) {
				return fail(errorMessage(error), attemptFailExtra);
			}
			if (
				managedRun.request_id_digest !== requestIdDigest
				|| managedRun.factory_id !== meta.factory_id
				|| managedRun.factory_name !== meta.factory_name
				|| managedRun.factory_db_path !== meta.state_db_path
				|| managedRun.input_id !== meta.input_id
				|| managedRun.attempt_id !== meta.attempt_id
				|| managedRun.canonical_checkout !== meta.canonical_checkout
				|| managedRun.checkout_key !== meta.checkout_key
			) {
				return fail("Managed run association is missing or mismatched", attemptFailExtra);
			}

			if (historicalAttempt) {
				if (fHold.attempt_id !== cHold.attempt_id || fHold.input_id !== cHold.input_id || fHold.request_id !== cHold.request_id || fHold.task_id !== cHold.task_id || fHold.state !== cHold.state) return fail("Historical non-release proof has no matching current holds", attemptFailExtra);
				const currentRaw = db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM main.factory_attempts WHERE attempt_id = ?`).get(fHold.attempt_id) as StoredAttempt | undefined;
				if (!currentRaw) return fail("Historical non-release proof has no current attempt", attemptFailExtra);
				let current: StoredAttempt;
				try { current = validateAttemptRow(currentRaw); } catch (error) { return fail(errorMessage(error), attemptFailExtra); }
				const currentIsUnreleased = currentRaw && current.release_authorized === 0 && (current.state === fHold.state || (current.state === "proven_not_released" && fHold.state === "failed_before_release")) && ["reserved", "failed_before_release", "proven_not_released"].includes(current.state);
				const currentIsReleased = currentRaw && current.release_authorized === 1 && current.state === "released" && fHold.state === "released" && cHold.state === "released" && inputRow.disposition === "running";
				if (current.input_id !== meta.input_id || current.factory_id !== meta.factory_id || current.bound_version !== meta.bound_version || current.canonical_checkout !== meta.canonical_checkout || current.checkout_key !== meta.checkout_key || current.request_id !== fHold.request_id || current.task_id !== fHold.task_id || (!currentIsUnreleased && !currentIsReleased) || (!currentIsReleased && inputRow.disposition !== "launching")) return fail("Historical non-release proof conflicts with the current attempt", attemptFailExtra);
				const currentManagedRaw = db.prepare(`SELECT task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest FROM coord.managed_runs WHERE task_id = ?`).get(current.task_id) as StoredManagedRun | undefined;
				if (!currentManagedRaw) return fail("Historical non-release proof has no current managed-run association", attemptFailExtra);
				let currentManaged: StoredManagedRun;
				try { currentManaged = validateManagedRunRow(currentManagedRaw); } catch (error) { return fail(errorMessage(error), attemptFailExtra); }
				if (currentManaged.factory_id !== meta.factory_id || currentManaged.factory_name !== meta.factory_name || currentManaged.factory_db_path !== meta.state_db_path || currentManaged.input_id !== meta.input_id || currentManaged.attempt_id !== current.attempt_id || currentManaged.request_id_digest !== sha256Hex(current.request_id) || currentManaged.canonical_checkout !== meta.canonical_checkout || currentManaged.checkout_key !== meta.checkout_key) return fail("Historical non-release proof has a mismatched current managed-run association", attemptFailExtra);
				if (!releaseMarkerPresent) return { kind: "historical_non_release", release_authorized: false, attempt_state: attempt.state, release_marker_present: false, submitted_brief: inputRow.brief, submitted_brief_digest: inputRow.brief_digest, ...(verified_binding ? { verified_binding } : {}) };
				return fail("Contradictory release marker exists for historical proven non-release", attemptFailExtra);
			}

			if (attempt.release_authorized === 1) {
				if (
					attempt.state !== "released"
					|| attempt.release_token_digest !== tokenDigest
					|| !attempt.release_nonce_digest
					|| !/^[a-f0-9]{64}$/.test(attempt.release_nonce_digest)
					|| inputRow.disposition !== "running"
					|| fHold.state !== "released"
					|| cHold.state !== "released"
				) {
					return fail(
						`Contradictory SQLite release state (attempt=${attempt.state}, input=${inputRow.disposition}, factory_hold=${fHold.state}, checkout_hold=${cHold.state})`,
						{ release_authorized: true, attempt_state: attempt.state },
					);
				}
				if (sessionDirRemoved) {
					return fail("Session directory is unavailable to verify release.json", {
						release_authorized: true,
						attempt_state: attempt.state,
					});
				}
				if (!releaseMarkerPresent) {
					return fail("Release authorization was committed in SQLite without release.json marker", {
						release_authorized: true,
						attempt_state: attempt.state,
						marker_publication_pending: true,
					});
				}
				if (!markerValid || !parsedMarker) {
					return fail(markerError ?? "Invalid release.json marker", {
						release_authorized: true,
						attempt_state: attempt.state,
					});
				}
				if (sha256Hex(parsedMarker.factory_managed.release_nonce) !== attempt.release_nonce_digest) {
					return fail("Invalid release.json marker: Release marker nonce digest mismatch", {
						release_authorized: true,
						attempt_state: attempt.state,
					});
				}
				return {
					kind: "released",
					release_authorized: true,
					attempt_state: attempt.state,
					release_marker_present: true,
					submitted_brief: inputRow.brief,
					submitted_brief_digest: inputRow.brief_digest,
					...(verified_binding ? { verified_binding } : {}),
				};
			}

			if (attempt.release_authorized === 0) {
				if (releaseMarkerPresent) {
					return fail(
						markerValid
							? "Contradictory release state: release.json exists without SQLite release authorization"
							: `Invalid release.json exists without SQLite release authorization (${markerError})`,
						{ release_authorized: false, attempt_state: attempt.state },
					);
				}
				if (
					(attempt.state !== "reserved" && attempt.state !== "failed_before_release" && attempt.state !== "proven_not_released")
					|| attempt.release_token_digest !== null
					|| attempt.release_nonce_digest !== null
					|| inputRow.disposition !== "launching"
					|| fHold.state !== (attempt.state === "proven_not_released" ? "failed_before_release" : attempt.state)
					|| cHold.state !== (attempt.state === "proven_not_released" ? "failed_before_release" : attempt.state)
				) {
					return fail(
						`Contradictory pre-release SQLite state (attempt=${attempt.state}, input=${inputRow.disposition}, factory_hold=${fHold.state}, checkout_hold=${cHold.state})`,
						{ release_authorized: false, attempt_state: attempt.state },
					);
				}
				return {
					kind: "held",
					release_authorized: false,
					attempt_state: attempt.state,
					release_marker_present: false,
					...(verified_binding ? { verified_binding } : {}),
				};
			}

			return fail(`Invalid SQLite release_authorized value (${attempt.release_authorized})`, {
				attempt_state: attempt.state,
				...(verified_binding ? { verified_binding } : {}),
			});
		} finally {
			db.close();
		}
	} catch (error) {
		const errcode = (error as { errcode?: unknown } | undefined)?.errcode;
		const code = (error as { code?: unknown } | undefined)?.code;
		return fail(errorMessage(error), {
			...(typeof errcode === "number" ? { db_errcode: errcode } : {}),
			...(typeof code === "string" ? { db_code: code } : {}),
		});
	}
}
