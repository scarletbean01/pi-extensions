import {
	DIRECTION_APPROVAL_TABLE_SQL,
	DIRECTION_DELIVERY_TABLE_SQL,
	REQUEST_TABLE_SQL,
	REVISION_ESCALATION_TABLE_SQL,
	boundDirectionDefinition,
	directionDeliveryRecorded,
	fenceAttempt,
	hasRequestTables,
	inTransaction,
	isEscalationRequest,
	listRequests,
	migrateRequestMailboxes,
	originalReceiver,
	readRequest,
	recordResponse,
	requestDecisionEvidence,
	requestFence,
	requestVersion,
	requestView,
	saveEscalationResponse,
	wakeResponse,
	type DirectionRequestView,
	type StoredRequest,
} from "../bootstrap/factory-requests.ts";
import {
	assertSafeConstraintText,
	CONSTRAINT_ID_PATTERN,
	CONSTRAINTS_MAX_TEXT_BYTES,
	constraintsFileSnapshotState,
	normalizeConstraintText,
	readProjectConstraints,
	validateConstraintsFile,
	writeProjectConstraintsDurable,
	type ConstraintProvenance,
	type LearnedConstraintEntry,
} from "../bootstrap/constraints.ts";
import {
	buildProposalRow,
	CONSTRAINT_PROPOSALS_TABLE_SQL,
	hasProposalTable,
	insertProposalRow,
	listProposalRows,
	proposalPayloadDigest,
	proposalView,
	readProposalRow,
	updateProposalRow,
	validateProposalRow,
	type ConstraintProposalView,
	type ProposalEligibilityRecord,
	type StoredConstraintProposal,
} from "../bootstrap/constraint-proposals.ts";
import { attemptKey, finalizePath, reviewLoopFor, reviewVerdict, revisionReserved } from "../bootstrap/review-loop.ts";
import { attemptNumber } from "../bootstrap/review-plan.ts";
import { currentAttempt } from "../bootstrap/handoff.ts";
import { cancelPath, readRunCancelRecordSafe } from "../bootstrap/cancellation.ts";
import type { InterventionPolicy } from "../bootstrap/intervention.ts";
import type { RecoveryDeps, RecoveryReport } from "../bootstrap/recovery.ts";
import type { SettlementObservations } from "../bootstrap/factory-settlement.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { BootstrapService } from "../bootstrap/lifecycle.ts";
import { readSteeringRecords } from "../bootstrap/steering.ts";
import { reserveFactoryRunIndex } from "../bootstrap/factory-index.ts";
import {
	generateFactoryRequestId,
	ManagedManifestContradictionError,
	metadataMismatch,
	parseNormalizedFactoryManagedInfo,
	PROVEN_NON_RELEASE_ERROR,
	readAndValidateManagedManifest,
	resolveCheckoutIdentity,
} from "../bootstrap/factory-evidence.ts";
import {
	buildAttemptRow,
	buildCheckoutHoldRow,
	buildFactoryDeletionRow,
	buildFactoryHoldRow,
	buildInputRow,
	buildManagedRunRow,
	buildStateRow,
	inputRecordDigest,
	managerRecordDigest,
	QUEUED_DISPOSITIONS,
	sha256Hex,
	validateAttemptRow,
	validateCheckoutHoldRow,
	validateFactoryHoldRow,
	validateInputRow,
	validateManagedRunRow,
	type InputDisposition,
	type StoredAttempt,
	type StoredCheckoutHold,
	type StoredFactory,
	type StoredFactoryDeletion,
	type StoredFactoryHold,
	type StoredInput,
	type StoredManagedRun,
	type StoredManager,
	type StoredState,
} from "../bootstrap/factory-records.ts";
import {
	atomicJson,
	errorMessage,
	factoryRunPath,
	parseCompletion,
	pathEntryExists,
	readRegularJsonNoSymlink,
	resultPath,
	withSyncRunLock,
	type BootstrapManifest,
	type FactoryManagedInfo,
} from "../bootstrap/session-store.ts";
import {
	attemptCheckoutKeysFor,
	canProposeConstraintPassive,
	collectCheckoutEvidence,
	inspectLaunchEvidence,
	inspectLaunchEvidenceDetail,
	runPassiveReadOperation,
	verifyCrossRootTerminallySupersededRun,
	type PassiveInspectionContext,
	type PassiveReadRequest,
} from "./inspection.ts";
import { publishFactory, updateOrRestoreFactory } from "./publication.ts";
import {
	alreadyDeletedResult,
	assertFactoryMutable,
	assertFactoryNotDeleted,
	assertFactoryStoreNotDeleted,
	assertFactoryStoreNotDeletedIgnoringHotJournal,
	assertLaunchStorageSchema,
	assertNoSymlinkComponents,
	assertOwnsBothHolds,
	authorityMatches,
	checkSelfSessionPreReleaseNonRelease,
	createManagerAuthority,
	databaseExists,
	decodeClearance,
	decodeSettlement,
	defaultFactoryStorePath,
	deleteTargetChangedError,
	digest,
	encodeClearance,
	encodeSettlement,
	ensureCoordSchema,
	ensureCurrentSchema,
	ensureV6Schema,
	firstWaitingInput,
	formatDeletedFactoryError,
	hasAcceptedInputs,
	hasConsistentUnreleasedHoldBinding,
	hasUnretiredSupersededManagedRun,
	heldReleasedAttempt,
	inspectCoordContinuityReadOnly,
	isFactoryStopped,
	loadFactoryVersionCatalog,
	loadReadCatalog,
	MAX_BRIEF_BYTES,
	MAX_QUEUED_INPUTS,
	MAX_REFERENCE_BYTES,
	missingManagerCorruptionError,
	openPassiveReadTransaction,
	openPreflightConnection,
	openWritableDb,
	openWritableWithCoord,
	openWritableWithOptionalCoord,
	priorManagerCanStillRun,
	queueOccupancy,
	readFactoryDeletion,
	readFailure,
	reconcileProvenNonRelease,
	requireAuthority,
	resolveBoundVersion,
	retireSupersededNonReleaseManagedRuns,
	revokeManagerAuthority,
	schemaVersion,
	selectAttemptsWithTokens,
	selectCheckoutHold,
	selectDeletion,
	selectFactoryHold,
	selectManagedRunByTaskId,
	selectManagedRunsForCheckout,
	selectManager,
	selectState,
	setFactoryStopped,
	summarizeNodePolicies,
	summary,
	toDeletionInfo,
	unmanagedFactoryError,
	validateBrief,
	validateSubmissionReference,
	validateToken,
	verifyAttemptRow,
	verifyBoundVersionAtGate,
	verifyCoordSchemaForRelease,
	verifyEstablishedState,
	verifyHistoricalNonReleaseRun,
	verifyInputRow,
	verifyQueueCompleteness,
	verifyStateRow,
	verifyStoredFactory,
	verifyTerminallySupersededRunRowInDb,
	waitingInputs,
	withDeletionMetadata,
	writeAnchorFile,
	type AttemptSettlement,
	type AttemptSummary,
	type AttentionItem,
	type Binding,
	type BindingView,
	type CapacityView,
	type ClearanceDecision,
	type ClearanceEligibility,
	type ClearanceRecord,
	type ClearanceTarget,
	type CommitBoundary,
	type ConstraintConfirmationBinding,
	type ConstraintConfirmationTarget,
	type ConstraintConflictDecision,
	type ConstraintConflictTarget,
	type Definition,
	type DeleteFactoryResult,
	type DeleteFactoryTarget,
	type ExhaustionConfirmation,
	type Factory,
	type FactoryBootstrapService,
	type FactoryCancellationTarget,
	type FactoryDeletionInfo,
	type FactoryNodePolicySummary,
	type FactoryOperationsOptions,
	type FactoryRead,
	type FactoryVersionSummary,
	type HeadStatus,
	type Identities,
	type Identity,
	type InputReceipt,
	type Inspect,
	type Inspection,
	type LaunchCommitBoundary,
	type LaunchResult,
	type List,
	type ListProposals,
	type ManagementState,
	type ManagerAuthority,
	type NonReleaseEvidenceReader,
	type ProposalsListResult,
	type PublicationAuthority,
	type PublicationTarget,
	type Publish,
	type ReceiptLookup,
	type ReleasedFactoryRun,
	type RequestsListResult,
	type Restore,
	type ResumeResult,
	type RetirementDiagnostic,
	type RuntimeAssumptions,
	type SchemaVer,
	type SessionBinding,
	type SessionModel,
	type Update,
	type UpdateResult,
	type VerifyManager,
} from "./storage.ts";

export {
	assertFactoryStoreNotDeleted,
	assertFactoryStoreNotDeletedIgnoringHotJournal,
	createManagerAuthority,
	defaultFactoryStorePath,
	formatDeletedFactoryError,
	heldReleasedAttempt,
	inspectLaunchEvidence,
	MAX_BRIEF_BYTES,
	MAX_QUEUED_INPUTS,
	MAX_REFERENCE_BYTES,
	readFactoryDeletion,
	revokeManagerAuthority,
	summarizeNodePolicies,
	validateSubmissionReference,
	validateToken as validateFactoryToken,
};

export type {
	AttemptSettlement,
	AttemptSummary,
	AttentionItem,
	BindingView,
	CapacityView,
	ClearanceDecision,
	ClearanceEligibility,
	ClearanceRecord,
	ClearanceTarget,
	ConstraintConfirmationBinding,
	ConstraintConfirmationTarget,
	ConstraintConflictDecision,
	ConstraintConflictTarget,
	DeleteFactoryResult,
	DeleteFactoryTarget,
	ExhaustionConfirmation,
	Factory,
	FactoryCancellationTarget,
	FactoryDeletionInfo,
	FactoryNodePolicySummary,
	FactoryOperationsOptions,
	FactoryRead,
	FactoryVersionSummary,
	HeadStatus,
	Identity as FactoryIdentity,
	InputDisposition,
	InputReceipt,
	Inspection,
	LaunchCommitBoundary,
	LaunchResult,
	ManagementState,
	ManagerAuthority,
	ProposalsListResult,
	ReleasedFactoryRun,
	RequestsListResult,
	RetirementDiagnostic,
	RuntimeAssumptions,
	SessionBinding,
	UpdateResult,
};

type Resume = { action: "resume"; factory_id: string; authority: ManagerAuthority };
type StopFactory = { action: "stop"; factory_id: string; authority: ManagerAuthority };
type DiscardInput = { action: "discard"; factory_id: string; input_id: string; authority: ManagerAuthority; assertAuthority?: () => void; confirm: (target: Readonly<{ factory_id: string; input_id: string; reference: string; queue_position: number; queue_position_kind: "waiting" | "acceptance"; bound_version: string; consequences: string }>) => Promise<boolean> };
type DeleteFactory = {
	action: "delete";
	factory_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	confirm: (target: Readonly<DeleteFactoryTarget>) => Promise<boolean>;
};
type Takeover = { action: "takeover"; factory_id: string; authority: ManagerAuthority; confirmed_manager_incarnation_id: string };
type Submit = { action: "submit"; factory_id: string; reference: string; brief: string; authority: ManagerAuthority };
type Launch = {
	action: "launch";
	factory_id: string;
	/** If supplied by the scheduler, never substitute another head. */
	input_id?: string;
	authority: ManagerAuthority;
	signal?: AbortSignal;
	assertAuthorityAndTrust?: (projectCwd?: string) => void;
};
type RetryLaunch = {
	action: "retry_launch";
	factory_id: string;
	authority: ManagerAuthority;
	input_id: string;
	previous_attempt_id: string;
	confirmed: true;
	signal?: AbortSignal;
	assertAuthorityAndTrust?: (projectCwd?: string) => void;
};
type CancelRun = {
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
type SettleRun = {
	action: "settle_run";
	factory_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
};
type ClearHold = {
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
type ClearHoldResult = { cleared: boolean; target: ClearanceTarget; clearance?: ClearanceRecord; retirement_diagnostics?: RetirementDiagnostic[] };
type SettleRunResult = { settled: boolean; proven_not_released?: boolean; reason: string; settlement?: AttemptSettlement; retirement_diagnostics?: RetirementDiagnostic[] };
type RedeliverHandoff = {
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
type RespondRequest = {
	action: "respond_request";
	factory_id: string;
	request_id: string;
	/** A presented choice or an explicit decline, each with optional guidance; text alone is not a response. */
	response: unknown;
	newBrief?: string;
	confirmExhaustion?: (target: ExhaustionConfirmation) => boolean;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
};
type RedeliverResponse = Omit<RespondRequest, "action" | "response"> & { action: "redeliver_response" };
type ListRequests = { action: "requests"; factory_id: string };
type RespondRequestResult = { request: DirectionRequestView; replayed: boolean; retry_receipt?: InputReceipt };
type CancelRunResult = { cancelled: boolean; target: FactoryCancellationTarget };
type ProposeConstraint = {
	action: "propose_constraint";
	factory_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	proposal_action?: "add" | "retire";
	target_constraint_id?: string;
	constraint_id?: string;
	text?: string;
	run_id: string;
	attempt_id: string;
	evidence_ref: string;
	conflicting_ids?: string[];
	reference?: string;
};
type ConfirmConstraint = {
	action: "confirm_constraint";
	factory_id: string;
	proposal_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	expected_binding?: ConstraintConfirmationBinding;
	confirm: (target: Readonly<ConstraintConfirmationTarget>) => Promise<boolean>;
};
type RejectConstraint = {
	action: "reject_constraint";
	factory_id: string;
	proposal_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	expected_binding?: Pick<ConstraintConfirmationBinding, "proposal_id" | "normalized_text_digest" | "factory_id" | "canonical_checkout" | "action">;
	confirm: (target: Readonly<ConstraintConfirmationTarget>) => Promise<{ confirmed: boolean; reason?: string } | boolean | undefined>;
};
type RetireConstraint = {
	action: "retire_constraint";
	factory_id: string;
	constraint_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	confirm: (target: Readonly<ConstraintConfirmationTarget>) => Promise<{ reason: string } | boolean | undefined>;
};
type ResolveConstraintConflict = {
	action: "resolve_constraint_conflict";
	factory_id: string;
	proposal_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	expected_binding?: Pick<ConstraintConfirmationBinding, "proposal_id" | "normalized_text_digest" | "factory_id" | "canonical_checkout" | "action"> & { current_constraints_digest?: string };
	confirm: (target: Readonly<ConstraintConflictTarget>) => Promise<ConstraintConflictDecision>;
};

/** Admit a new immutable input under the caller's already verified manager transaction. */
function admitInput(db: DatabaseSync, factoryRow: StoredFactory, state: StoredState, reference: string, brief: ReturnType<typeof validateBrief>): InputReceipt {
	const { factory_id, name } = factoryRow;
	if (isFactoryStopped(db, factory_id)) throw new Error(`Factory "${name}" (${factory_id}) is stopped; explicitly resume it before admitting new work`);
	verifyStoredFactory(factoryRow);
	const currentVersion = loadFactoryVersionCatalog(db, schemaVersion(db), factoryRow, { strictHistory: false }).currentVersion;
	const rows = db.prepare("SELECT * FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC").all(factory_id) as unknown as StoredInput[];
	const verified = verifyQueueCompleteness(factoryRow, rows, state.last_input_position, currentVersion);
	if (queueOccupancy(verified, selectAttemptsWithTokens(db, factory_id).attempts) >= MAX_QUEUED_INPUTS) {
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

type FactoryActionKind = "read" | "create" | "delete" | "sync_mutate" | "async_mutate";
type AnyFactoryRequest = FactoryRead | VerifyManager | Publish | Update | Restore | Resume | StopFactory | DiscardInput | DeleteFactory | Takeover | Submit | Launch | RetryLaunch | CancelRun | SettleRun | ClearHold | RespondRequest | ListRequests | RedeliverHandoff | RedeliverResponse | ProposeConstraint | ListProposals | ConfirmConstraint | RejectConstraint | RetireConstraint | ResolveConstraintConflict;

const FACTORY_ACTION_KINDS: Record<AnyFactoryRequest["action"], FactoryActionKind> = {
	list: "read",
	identities: "read",
	inspect: "read",
	publication_target: "read",
	receipt: "read",
	binding: "read",
	requests: "read",
	proposals: "read",
	verify_manager: "read",
	publish: "create",
	delete: "delete",
	update: "sync_mutate",
	restore: "sync_mutate",
	resume: "sync_mutate",
	takeover: "sync_mutate",
	stop: "sync_mutate",
	submit: "sync_mutate",
	respond_request: "sync_mutate",
	redeliver_response: "sync_mutate",
	propose_constraint: "sync_mutate",
	discard: "async_mutate",
	launch: "async_mutate",
	retry_launch: "async_mutate",
	cancel_run: "async_mutate",
	settle_run: "async_mutate",
	clear_hold: "async_mutate",
	redeliver_handoff: "async_mutate",
	confirm_constraint: "async_mutate",
	reject_constraint: "async_mutate",
	retire_constraint: "async_mutate",
	resolve_constraint_conflict: "async_mutate",
};

/** Shared operation boundary for factory publication, explicit resume, brief submission, launch, and read-only inspection/receipts. */
export function factoryOperations(
	path: string,
	bootstrap: NonReleaseEvidenceReader & Pick<BootstrapService, "prepareDefinition"> & Partial<Pick<BootstrapService, "prepareFromDefinition" | "launchFromDefinition" | "status" | "defaultCoordinationPath" | "store" | "cancelFactoryRun" | "settlementObservations" | "retryFactoryDelivery" | "directionObservation" | "directionRouting" | "directionExhaustions">>,
	commitOrOptions?: CommitBoundary | FactoryOperationsOptions,
) {
	const options: FactoryOperationsOptions = typeof commitOrOptions === "function" ? { atCommit: commitOrOptions } : (commitOrOptions ?? {});
	const atCommit = options.atCommit;
	const atLaunchCommit = options.atLaunchCommit;
	const presettled = new WeakSet<object>();
	const coordPath = options.coordinationPath ?? bootstrap.defaultCoordinationPath?.() ?? join(dirname(resolve(path)), "factory-coordination.sqlite");

	function guardFactoryMutation(rawFactoryId: unknown): void {
		assertFactoryStoreNotDeletedIgnoringHotJournal(path, validateToken(rawFactoryId, "factory_id"));
	}

	function reconcileRequest(db: DatabaseSync, row: StoredRequest): DirectionRequestView {
		const view: DirectionRequestView = { ...requestView(row), can_respond: false, can_redeliver: false, verdict: { state: "unknown" }, admissions: "unknown" };
		const uncertain = (reason: string): DirectionRequestView => ({ ...view, reconciliation: "uncertain", recovery_reason: reason });
		const ended = (reason: "cancelled" | "failed" | "closed"): DirectionRequestView => ({ ...view, reconciliation: reason === "closed" ? "resolved" : reason,
			...(view.consumption === "awaiting_consumption" ? { consumption: "never_consumed" } : {}), recovery_reason: `Original attempt ${reason === "closed" ? "ended" : reason}; no continuation can be authorized` });
		try {
			const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(row.attempt_id) as StoredAttempt | undefined;
			if (!raw) return uncertain("Original factory attempt is missing");
			const attempt = validateAttemptRow(raw);
			if (attempt.factory_id !== row.factory_id || attempt.input_id !== row.input_id || attempt.task_id !== row.task_id || attempt.release_authorized !== 1) return uncertain("Original factory attempt binding is contradictory");
			const routing = requestDecisionEvidence(db, row);
			if (routing.approval) {
				view.route_binding = routing.approval;
				if (routing.approval.verdict === routing.decision?.approve) view.approval = routing.approval;
			}
			if (routing.decision) {
				try {
					if (!bootstrap.directionRouting) throw new Error("Verdict and admission inspection is unavailable");
					Object.assign(view, bootstrap.directionRouting(row, attempt.canonical_checkout, realpathSync(path), { ...routing, decision: routing.decision }));
				} catch (error) { view.routing_error = errorMessage(error); }
			} else {
				view.verdict = { state: "not_applicable" };
				view.admissions = null;
			}
			const fence = requestFence(db, row.attempt_id);
			if (row.terminated_reason) return ended(row.terminated_reason);
			if (fence === "cancelled" || fence === "failed" || (fence === "closed" && attempt.state === "settled" && row.consumed_at)) return ended(fence);
			if (view.routing_error) return uncertain(view.routing_error);
			if (!bootstrap.directionObservation) return uncertain("Original requester verification is unavailable");
			let receiver: ReturnType<typeof originalReceiver> | undefined;
			let receiverError: string | undefined;
			try { receiver = originalReceiver(db, row, !row.consumed_at); }
			catch (error) { receiverError = errorMessage(error); }
			const observed = bootstrap.directionObservation(row, attempt.canonical_checkout, realpathSync(path), receiver);
			if (observed === "result") return row.consumed_at ? { ...view, reconciliation: "resolved" } : uncertain("Original attempt has a result without consuming this open request");
			if (observed === "cancelled" || observed === "failed") return ended(observed);
			if (fence || attempt.state !== "released") return uncertain(`Original factory attempt is no longer released and its result is missing`);
			if (observed !== "receiver_verified") return uncertain(receiverError ?? "Original requester could not be verified");
			if (row.consumed_at) return directionDeliveryRecorded(db, row)
				? { ...view, reconciliation: "continuing" }
				: uncertain("Response claimed, but answer delivery was not recorded and there is no recorded result yet. Never wake again.");
			return { ...view, reconciliation: row.response ? "resolved" : "pending", can_respond: !row.response, can_redeliver: Boolean(row.response) };
		} catch (error) { return uncertain(errorMessage(error)); }
	}

	function uncertainEscalation(factoryId: string, scope: Partial<StoredRequest>, error: unknown): DirectionRequestView {
		const reason = errorMessage(error);
		return { factory_id: factoryId, input_id: scope.input_id ?? "", attempt_id: scope.attempt_id ?? "", task_id: scope.task_id ?? "",
			node_id: scope.node_id ?? "", node_attempt_id: scope.node_attempt_id ?? "", request_id: scope.request_id ?? `exhaust_evidence_${scope.attempt_id}`,
			question: "Revision escalation evidence unavailable", reason, created_at: "", evidence: [], choices: [], state: "unknown",
			response_recorded: null, consumption: "unknown", reconciliation: "uncertain", recovery_reason: reason, can_respond: false, can_redeliver: false,
			verdict: { state: "unknown" }, admissions: "unknown" };
	}

	function exhaustionRequests(db: DatabaseSync, factoryId: string): DirectionRequestView[] {
		if (requestVersion(db) < 11 || !bootstrap.directionExhaustions) return [];
		const attempts = db.prepare("SELECT * FROM factory_attempts WHERE factory_id = ? AND release_authorized = 1").all(factoryId) as unknown as StoredAttempt[];
		// Use identities here only to locate evidence. Validate the request and mailbox within its own attempt's boundary.
		type SavedScope = Pick<StoredRequest, "request_id" | "attempt_id" | "task_id" | "input_id" | "node_id" | "node_attempt_id">;
		const rows = db.prepare("SELECT request_id, attempt_id, task_id, input_id, node_id, node_attempt_id FROM factory_requests WHERE factory_id = ? AND substr(request_id, 1, 8) = 'exhaust_'").all(factoryId) as SavedScope[];
		const answers = db.prepare("SELECT * FROM factory_revision_escalation_answers WHERE factory_id = ?").all(factoryId) as Array<{ request_id: string; answer: string; record_digest: string }>;
		const orphanMailboxes = db.prepare("SELECT m.request_id FROM factory_direction_mailboxes m LEFT JOIN factory_requests r USING (request_id) WHERE m.factory_id = ? AND r.request_id IS NULL AND substr(m.request_id, 1, 8) = 'exhaust_'").all(factoryId) as Array<{ request_id: string }>;
		const rowsByAttempt = new Map<string, SavedScope[]>();
		for (const row of rows) {
			const group = rowsByAttempt.get(row.attempt_id);
			if (group) group.push(row);
			else rowsByAttempt.set(row.attempt_id, [row]);
		}
		const persistedIds = new Map<string, Partial<StoredRequest>>([...orphanMailboxes, ...answers, ...rows].map(row => [row.request_id, row]));
		const answerById = new Map(answers.map(answer => [answer.request_id, answer]));
		const definitions = new Map<string, ReturnType<typeof boundDirectionDefinition>>();
		const dbPath = realpathSync(path);
		const results: DirectionRequestView[] = [];
		for (const raw of attempts) {
			const saved = rowsByAttempt.get(raw.attempt_id) ?? [];
			try {
				const attempt = validateAttemptRow(raw);
				const { factory_id, input_id, attempt_id, task_id, canonical_checkout, bound_version } = attempt;
				// A proven all-success settlement cannot have exhausted a loop. Retained answers still require their original evidence.
				if (!saved.length && attempt.state === "settled" && decodeSettlement(attempt.error)?.outcome === "succeeded") continue;
				let definition = definitions.get(bound_version);
				if (!definition) {
					definition = boundDirectionDefinition(db, attempt);
					definitions.set(bound_version, definition);
				}
				if (!definition.agents.some(entry => entry.decision) && !saved.length) continue;
				const ids = { factory_id, input_id, attempt_id, task_id };
				const views = bootstrap.directionExhaustions(ids, canonical_checkout, dbPath, definition,
					(node_id, node_attempt_id) => requestDecisionEvidence(db, { ...ids, node_id, node_attempt_id }), saved.length > 0);
				for (const view of views) {
					persistedIds.delete(view.request_id);
					try {
						const row = readRequest(db, view.request_id);
						const answer = answerById.get(view.request_id);
						const receipt = retryReceipt(db, view);
						if (!row && !answer && !receipt) { results.push(view); continue; }
						if (!row || !answer || typeof answer.answer !== "string" ||
							answer.record_digest !== escalationDigest(view, row, answer.answer)) throw new Error(`Missing or damaged answer evidence for escalation ${view.request_id}`);
						const saved = requestView(row);
						const choice = saved.response?.kind === "choice" ? saved.response.choice_id : undefined;
						if (!choice || !view.choices.some(item => item.choice_id === choice) || (choice === "retry") !== Boolean(receipt) || JSON.stringify(receipt?.input_id ?? null) !== answer.answer) {
							throw new Error(`Contradictory response or retry receipt for escalation ${view.request_id}`);
						}
						results.push({ ...view, state: "responded", response_recorded: true, response: saved.response, can_respond: false, reconciliation: "resolved" });
					} catch (error) { results.push(uncertainEscalation(factoryId, view, error)); }
				}
			} catch (error) {
				if (!saved.length) results.push(uncertainEscalation(factoryId, {
					attempt_id: raw.attempt_id, task_id: raw.task_id, input_id: raw.input_id,
				}, error));
				for (const row of saved) {
					persistedIds.delete(row.request_id);
					results.push(uncertainEscalation(factoryId, row, error));
				}
			}
		}
		for (const scope of persistedIds.values()) results.push(uncertainEscalation(factoryId, scope, "Saved escalation answer has missing or contradictory finalization evidence"));
		return results;
	}

	function escalationDigest(view: DirectionRequestView, row: StoredRequest, answer: string): string {
		return sha256Hex(JSON.stringify([view.request_id, view.factory_id, view.input_id, view.attempt_id, view.task_id, view.node_attempt_id, view.exhaustion, view.verdict, row.record_digest, answer]));
	}

	function retryReceipt(db: DatabaseSync, view: DirectionRequestView): InputReceipt | undefined {
		const row = db.prepare("SELECT * FROM factory_inputs WHERE factory_id = ? AND reference = ?").get(view.factory_id, view.request_id) as StoredInput | undefined;
		return row && verifyInputRow(row);
	}

	function collectDeleteBlockers(
		db: DatabaseSync,
		hasCoord: boolean,
		version: SchemaVer,
		factoryRow: StoredFactory,
		state: StoredState,
	): { blockers: string[]; currentVersion: string } {
		const factoryId = factoryRow.factory_id;
		const catalog = loadReadCatalog(db, version, factoryRow);
		const inputs = db.prepare(
			"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
		).all(factoryId) as StoredInput[];
		const verifiedInputs = verifyQueueCompleteness(factoryRow, inputs, state.last_input_position, catalog.currentVersion);
		const { attempts, tokenDigests, nonceDigests, checkoutKeys } = version >= 4
			? selectAttemptsWithTokens(db, factoryId, catalog.currentVersion)
			: { attempts: [] as AttemptSummary[], tokenDigests: new Map<string, string | null>(), nonceDigests: new Map<string, string | null>(), checkoutKeys: new Map<string, string>() };
		const factoryHold = version >= 4 ? selectFactoryHold(db, factoryId) : undefined;
		let controlError: string | undefined;
		try { isFactoryStopped(db, factoryId, version); }
		catch (error) { controlError = errorMessage(error); }

		let requests: DirectionRequestView[] | undefined;
		let requestEvidenceError: string | undefined;
		try { requests = reconciledRequests(db, factoryId); }
		catch (error) { requestEvidenceError = errorMessage(error); }

		let proposals: StoredConstraintProposal[] | undefined;
		let proposalEvidenceError: string | undefined;
		try { proposals = listProposalRows(db, factoryId); }
		catch (error) { proposalEvidenceError = errorMessage(error); }

		const head = firstWaitingInput(verifiedInputs, attempts);
		const headBound = head ? resolveBoundVersion(catalog, factoryRow, head.bound_version) : undefined;
		const newestEntry = [...catalog.definitionsByVersion.entries()].sort((a, b) => Number(b[0].slice(1)) - Number(a[0].slice(1)))[0];
		const launchTarget = headBound?.definition ?? catalog.currentDefinition ?? newestEntry?.[1] ?? verifyStoredFactory(factoryRow);
		const coordCheck = inspectCoordContinuityReadOnly(coordPath, hasCoord ? db : undefined);
		const canonicalFactoryDb = realpathSync(path);
		const canonicalCoordDb = existsSync(coordPath) ? realpathSync(coordPath) : coordPath;
		let liveCheckout = launchTarget.project_cwd;
		let liveCheckoutKey: string | undefined;
		try {
			const liveIdentity = resolveCheckoutIdentity(launchTarget.project_cwd);
			liveCheckout = liveIdentity.canonical_checkout;
			liveCheckoutKey = liveIdentity.checkout_key;
		} catch { /* handled in inspectLaunchEvidenceDetail */ }
		const coordEv = collectCheckoutEvidence(db, {
			coordVersion: coordCheck.coordVersion,
			retainedCheckout: launchTarget.project_cwd,
			liveCheckout,
			liveCheckoutKey,
			attemptCheckoutKeys: attemptCheckoutKeysFor(attempts, checkoutKeys, launchTarget.project_cwd),
			factoryId,
			factoryDbPath: canonicalFactoryDb,
		});
		const ev = inspectLaunchEvidenceDetail({
			factory: factoryRow,
			factoryDbPath: canonicalFactoryDb,
			coordDbPath: canonicalCoordDb,
			currentVersion: catalog.currentVersion,
			definitionsByVersion: catalog.definitionsByVersion,
			versionErrors: catalog.versionErrors,
			definition: launchTarget,
			headVersionError: headBound?.error,
			currentVersionError: catalog.currentError,
			managed: true,
			inputs: verifiedInputs,
			attempts,
			attemptTokenDigests: tokenDigests,
			attemptNonceDigests: nonceDigests,
			attemptCheckoutKeys: checkoutKeys,
			factoryHold,
			checkoutHold: coordEv.checkoutHold,
			checkoutHoldConflictError: coordEv.checkoutHoldConflictError,
			checkoutManagedRuns: coordEv.checkoutManagedRuns,
			factoryCheckoutHolds: coordEv.factoryCheckoutHolds,
			managedRuns: coordEv.managedRuns,
			coordContinuityError: coordCheck.error,
			pendingRequests: requests?.filter(item => item.can_respond || item.can_redeliver || item.reconciliation === "uncertain"),
			bootstrap,
		});

		const blockers: string[] = [];
		if (factoryHold) {
			blockers.push(`capacity hold active for ${factoryHold.state === "released" ? "run" : "launch attempt"} ${factoryHold.task_id} (input ${factoryHold.input_id}, state ${factoryHold.state})`);
		} else if (coordEv.factoryCheckoutHolds.length > 0) {
			blockers.push(`capacity hold active on checkout for ${coordEv.factoryCheckoutHolds.map(h => `${h.task_id} (input ${h.input_id}, state ${h.state})`).join(", ")}`);
		}

		const unsettledRuns = ev.attempts.filter(a => ev.unsettledAttemptIds.has(a.attempt_id) && a.state !== "proven_not_released");
		if (unsettledRuns.length > 0) {
			blockers.push(
				...unsettledRuns.map(a =>
					a.state === "released"
						? `unsettled run ${a.task_id} (input ${a.input_id}, execution ${a.settlement?.execution_settlement.state ?? "unsettled"})`
						: `unsettled launch attempt ${a.task_id} (input ${a.input_id}, state ${a.state})`,
				),
			);
		}

		const uncertainReasons: string[] = [
			...(catalog.currentError ? [catalog.currentError] : []),
			...[...catalog.versionErrors.values()],
			...(controlError ? [controlError] : []),
			...(requestEvidenceError ? [requestEvidenceError] : []),
			...(proposalEvidenceError ? [proposalEvidenceError] : []),
			...ev.uncertainty.filter(item => !ev.foreignProblems.has(item)),
		];
		for (const att of ev.attempts) {
			if (att.state !== "settled" && att.state !== "cleared" && (att.settlement?.evidence_unreadable || att.settlement?.execution_settlement.state === "unknown")) {
				uncertainReasons.push(att.settlement.execution_settlement.reason || `Run ${att.task_id} settlement evidence is unknown`);
			}
		}
		for (const inp of verifiedInputs) {
			if (inp.disposition === "running" && !attempts.some(a => a.input_id === inp.input_id && a.state === "released")) {
				uncertainReasons.push(`Input ${inp.input_id} (${inp.reference}) has disposition "running" without an active released attempt`);
			} else if (
				inp.disposition === "launching"
				&& !attempts.some(a => a.input_id === inp.input_id && (a.state === "reserved" || a.state === "failed_before_release" || a.state === "proven_not_released"))
			) {
				uncertainReasons.push(`Input ${inp.input_id} (${inp.reference}) has disposition "launching" without a matching unreleased attempt`);
			}
		}
		for (const req of requests ?? []) {
			const admissionsUnknown = req.admissions === "unknown"
				|| (Array.isArray(req.admissions) && req.admissions.some(a => a.state === "unknown"));
			const terminal = req.reconciliation === "cancelled" || req.reconciliation === "failed" || req.reconciliation === "resolved";
			if (req.reconciliation === "uncertain" || req.routing_error || (!terminal && (req.verdict?.state === "unknown" || admissionsUnknown))) {
				uncertainReasons.push(req.recovery_reason ?? req.routing_error ?? `Direction request ${req.request_id} evidence is uncertain`);
			}
		}
		for (const prop of proposals ?? []) {
			if (prop.outcome === "confirmed" && (prop.file_sync_state === "pending_write" || prop.file_sync_state === "conflict")) {
				uncertainReasons.push(prop.sync_error ?? `Confirmed constraint ${prop.proposal_id} has pending durable write (${prop.file_sync_state})`);
			}
		}
		if (uncertainReasons.length > 0) {
			blockers.push(`uncertain evidence: ${[...new Set(uncertainReasons)].join("; ")}`);
		}

		const pendingRequests = (requests ?? []).filter(
			item => item.can_respond || item.can_redeliver || item.state === "pending" || item.reconciliation === "pending",
		);
		if (pendingRequests.length > 0) {
			blockers.push(
				...pendingRequests.map(item =>
					`pending ${item.exhaustion ? "revision escalation" : "direction request"} ${item.request_id} (${item.can_redeliver ? "response awaiting delivery" : "awaiting human response"})`,
				),
			);
		}

		const pendingProposals = (proposals ?? []).filter(p => p.outcome === "pending");
		if (pendingProposals.length > 0) {
			blockers.push(
				...pendingProposals.map(p =>
					`pending constraint proposal ${p.proposal_id} (${p.proposal_action}: ${p.reference})`,
				),
			);
		}

		const queuedInputs = waitingInputs(verifiedInputs, attempts);
		if (queuedInputs.length > 0) {
			blockers.push(`queued input(s) eligible to launch: ${queuedInputs.map(i => `${i.reference} (${i.input_id}, ${i.disposition})`).join(", ")}`);
		}
		return { blockers, currentVersion: catalog.currentVersion ?? "v1" };
	}

	function reconciledRequests(db: DatabaseSync, factoryId: string): DirectionRequestView[] {
		const requests = listRequests(db, factoryId).map(row => reconcileRequest(db, row));
		return [...requests, ...exhaustionRequests(db, factoryId)];
	}

	function constraintLockPath(canonicalCheckout: string): string {
		return join(dirname(resolve(path)), `constraints-${digest(canonicalCheckout).slice(0, 16)}`);
	}

	function deriveConstraintId(
		proposalId: string,
		requestedId: string | undefined,
		existingEntries: ReadonlyArray<LearnedConstraintEntry>,
		pendingRows: ReadonlyArray<StoredConstraintProposal>,
	): string {
		const taken = new Set<string>([
			...existingEntries.map(e => e.id.toLowerCase()),
			...pendingRows.flatMap(r => [r.assigned_constraint_id?.toLowerCase(), r.target_constraint_id?.toLowerCase()]).filter((x): x is string => Boolean(x)),
		]);
		if (requestedId !== undefined) {
			if (!CONSTRAINT_ID_PATTERN.test(requestedId)) {
				throw new Error(`constraint_id must be 1–80 characters matching ${CONSTRAINT_ID_PATTERN}`);
			}
			if (taken.has(requestedId.toLowerCase())) {
				throw new Error(`Constraint id ${JSON.stringify(requestedId)} already exists or is reserved by a pending proposal`);
			}
			return requestedId;
		}
		const suffix = proposalId.replace(/^cprop_/, "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 12) || randomUUID().slice(0, 12);
		let candidate = `lc-${suffix}`;
		let counter = 1;
		while (taken.has(candidate.toLowerCase())) {
			candidate = `lc-${suffix}-${counter++}`;
		}
		return candidate;
	}

	function consumedSteeringNoteIds(
		status: ReturnType<NonNullable<NonReleaseEvidenceReader["status"]>>,
		runId: string,
	): string[] {
		const sessionDir = status.manifest.session_dir;
		const records = readSteeringRecords(sessionDir, { task_id: runId, run_token: status.manifest.token });
		const consumed: string[] = [];
		for (const note of records.notes) {
			const claim = records.claims.get(note.note_id);
			if (!claim || records.cancels.has(note.note_id)) continue;
			const pane = status.manifest.pane_manifest.find(entry =>
				entry.instance_id === note.instance_id && entry.node_id === note.node_id && entry.kind !== "command",
			);
			if (!pane || note.task_id !== runId || claim.task_id !== runId || claim.node_id !== pane.node_id || claim.instance_id !== pane.instance_id) continue;
			if (pane.attempt_id === claim.attempt_id) {
				consumed.push(note.note_id);
				continue;
			}
			const plan = status.manifest.review_plan;
			const loop = plan?.loops.find(item => item.members.includes(pane.instance_id));
			if (!plan || !loop || !claim.attempt_id.startsWith(`${pane.instance_id}.`)) continue;
			const suffix = claim.attempt_id.slice(pane.instance_id.length + 1);
			if (!/^[1-9]\d*$/.test(suffix)) continue;
			const attempt = Number(suffix);
			if (attempt === 1 || (attempt <= loop.max_revisions + 1 && revisionReserved(sessionDir, runId, loop, attempt))) {
				consumed.push(note.note_id);
			}
		}
		return consumed;
	}

	function resolveEvidenceRefInRun(
		db: DatabaseSync,
		factoryId: string,
		factoryAttempt: StoredAttempt,
		status: ReturnType<NonNullable<NonReleaseEvidenceReader["status"]>>,
		runId: string,
		evidenceRef: string,
		runRequests: DirectionRequestView[],
		consumedSteering: ReadonlySet<string>,
	): boolean {
		const sessionDir = status.manifest.session_dir;
		const colon = evidenceRef.indexOf(":");
		if (colon <= 0 || colon === evidenceRef.length - 1) return false;
		const prefix = evidenceRef.slice(0, colon);
		const target = evidenceRef.slice(colon + 1);
		const isSafeEvidenceToken = (val: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,200}$/.test(val) && !val.includes("..");
		const matchesPaneTarget = (entry: BootstrapManifest["pane_manifest"][number], val: string) =>
			entry.instance_id === val
			|| entry.attempt_id === val
			|| (val.startsWith(`${entry.instance_id}.`) && /^[1-9]\d*$/.test(val.slice(entry.instance_id.length + 1)));
		if (prefix === "result") {
			if (!isSafeEvidenceToken(target)) return false;
			const matchingPane = status.manifest.pane_manifest.find(e => matchesPaneTarget(e, target));
			if (!matchingPane) return false;
			const resFile = resultPath(sessionDir, target);
			if (!existsSync(resFile)) return false;
			const parsed = readRegularJsonNoSymlink<unknown>(resFile, "proposal result evidence");
			const expectedAttemptId = target.startsWith(`${matchingPane.instance_id}.`) ? target : matchingPane.attempt_id;
			parseCompletion(parsed, {
				run_id: runId,
				instance_id: matchingPane.instance_id,
				node_id: matchingPane.node_id,
				persona_name: matchingPane.persona_name,
				attempt_id: expectedAttemptId,
			});
			return true;
		}
		if (prefix === "attempt") {
			if (!isSafeEvidenceToken(target)) return false;
			if (target === factoryAttempt.attempt_id) return true;
			const matchingPane = status.manifest.pane_manifest.find(e => matchesPaneTarget(e, target));
			if (!matchingPane) return false;
			const attFile = resultPath(sessionDir, target);
			let attExists = false;
			try { lstatSync(attFile); attExists = true; } catch { attExists = false; }
			if (attExists) {
				readRegularJsonNoSymlink<unknown>(attFile, "proposal attempt evidence");
				return true;
			}
			return status.agents.some(a => a.instance_id === matchingPane.instance_id && (a.attempt_id === target || a.unreviewed_attempts?.some(u => u.attempt_id === target)));
		}
		if (prefix === "request") {
			if (!isSafeEvidenceToken(target)) return false;
			return runRequests.some(r => r.request_id === target);
		}
		if (prefix === "steering") {
			if (!isSafeEvidenceToken(target)) return false;
			return consumedSteering.has(target);
		}
		if (prefix === "artifact") {
			const recordedArtifacts = new Set<string>();
			for (const entry of status.manifest.pane_manifest) {
				const candidates = [resultPath(sessionDir, entry.instance_id)];
				if (status.manifest.review_plan) {
					const maxAttempt = status.agents.find(a => a.instance_id === entry.instance_id)?.attempt_id;
					const maxN = maxAttempt ? attemptNumber(maxAttempt) : 1;
					for (let n = 1; n <= maxN; n++) candidates.push(resultPath(sessionDir, `${entry.instance_id}.${n}`));
				}
				for (const path of candidates) {
					if (!existsSync(path)) continue;
					try {
						const raw = readRegularJsonNoSymlink<{ result?: { artifacts?: string[] } }>(path, "proposal artifact evidence");
						for (const art of raw.result?.artifacts ?? []) recordedArtifacts.add(art);
					} catch { /* ignore */ }
				}
			}
			return recordedArtifacts.has(target);
		}
		return false;
	}

	function verifyConstraintProposalEligibility(
		db: DatabaseSync,
		factoryId: string,
		runId: string,
		attemptId: string,
		evidenceRef: string,
		storedEligibilityJson?: string | null,
	): { canonicalCheckout: string; factoryAttempt: StoredAttempt; eligibility: ProposalEligibilityRecord } {
		if (!bootstrap.status) {
			throw new Error("Bootstrap status service is unavailable to verify constraint proposal eligibility");
		}
		const attemptRows = db.prepare("SELECT * FROM factory_attempts WHERE factory_id = ? AND task_id = ? AND release_authorized = 1").all(factoryId, runId) as unknown as StoredAttempt[];
		if (attemptRows.length !== 1) {
			throw new Error(`Run ${runId} is not a single released run of factory ${factoryId}`);
		}
		const factoryAttempt = validateAttemptRow(attemptRows[0]!);
		let status: ReturnType<NonNullable<NonReleaseEvidenceReader["status"]>> | undefined;
		try {
			status = bootstrap.status(runId, factoryAttempt.canonical_checkout);
		} catch (error) {
			const sessionDirGuess = join(factoryAttempt.canonical_checkout, ".pi", "agent-sessions", runId);
			const isMissingSessionDir = (error as NodeJS.ErrnoException)?.code === "ENOENT" || !existsSync(sessionDirGuess);
			if (isMissingSessionDir) {
				if (storedEligibilityJson) {
					const stored = JSON.parse(storedEligibilityJson) as ProposalEligibilityRecord;
					if (
						stored.factory_attempt_id === factoryAttempt.attempt_id
						&& stored.attempt_id === attemptId
						&& stored.evidence_ref === evidenceRef
					) {
						return { canonicalCheckout: factoryAttempt.canonical_checkout, factoryAttempt, eligibility: stored };
					}
				}
				throw new Error(`Run ${runId} session evidence is unavailable; cannot verify constraint proposal eligibility (${errorMessage(error)})`);
			}
			throw error;
		}
		const meta = status.manifest.factory_managed;
		if (
			!meta
			|| meta.factory_id !== factoryId
			|| meta.attempt_id !== factoryAttempt.attempt_id
			|| meta.input_id !== factoryAttempt.input_id
			|| meta.canonical_checkout !== factoryAttempt.canonical_checkout
		) {
			throw new Error(`Run ${runId} factory binding does not match factory ${factoryId}`);
		}
		if (status.manifest.session_dir_removed || !existsSync(status.manifest.session_dir)) {
			if (storedEligibilityJson) {
				const stored = JSON.parse(storedEligibilityJson) as ProposalEligibilityRecord;
				if (
					stored.factory_attempt_id === factoryAttempt.attempt_id
					&& stored.attempt_id === attemptId
					&& stored.evidence_ref === evidenceRef
				) {
					return { canonicalCheckout: factoryAttempt.canonical_checkout, factoryAttempt, eligibility: stored };
				}
			}
			throw new Error(`Run ${runId} session evidence is unavailable; cannot verify constraint proposal eligibility`);
		}
		if (!status.outcome.terminal) {
			throw new Error(`Constraint proposals are only allowed after run ${runId} finishes (current outcome: ${status.outcome.state})`);
		}

		// Verify attempt_id belongs to run_id.
		const sessionDir = status.manifest.session_dir;
		let attemptValid = attemptId === factoryAttempt.attempt_id
			|| status.manifest.pane_manifest.some(entry => entry.attempt_id === attemptId);
		if (!attemptValid && status.manifest.review_plan) {
			attemptValid = status.manifest.pane_manifest.some(entry => {
				if (!attemptId.startsWith(`${entry.instance_id}.`)) return false;
				const suffix = attemptId.slice(entry.instance_id.length + 1);
				if (!/^[1-9]\d*$/.test(suffix)) return false;
				const n = Number(suffix);
				if (n === 1) return true;
				return existsSync(resultPath(sessionDir, attemptId))
					|| status.agents.some(a => a.instance_id === entry.instance_id && (a.attempt_id === attemptId || a.unreviewed_attempts?.some(u => u.attempt_id === attemptId)));
			});
		}
		if (!attemptValid) {
			throw new Error(`Attempt ${attemptId} does not belong to run ${runId}`);
		}

		// Check durable human intervention (must have a recorded human response, never just an unanswered open/closed ask) or loop revision evidence.
		const runRequests = listRequests(db, factoryId).map(requestView).filter(r => r.task_id === runId && r.attempt_id === factoryAttempt.attempt_id);
		const hadDirectionIntervention = runRequests.some(
			r => Boolean(r.response_recorded && r.response !== undefined && (r.state === "responded" || r.consumption === "consumed")),
		);
		let consumedSteering = new Set<string>();
		let consumedSteeringReadError: unknown;
		try {
			consumedSteering = new Set(consumedSteeringNoteIds(status, runId));
		} catch (error) {
			consumedSteeringReadError = error;
		}
		if (consumedSteeringReadError && evidenceRef.startsWith("steering:")) {
			throw new Error(`Constraint proposal Steering evidence is unavailable: ${errorMessage(consumedSteeringReadError)}`);
		}
		if (!resolveEvidenceRefInRun(db, factoryId, factoryAttempt, status, runId, evidenceRef, runRequests, consumedSteering)) {
			throw new Error(`Constraint proposal evidence_ref ${JSON.stringify(evidenceRef)} does not resolve to a recorded result, attempt, direction request, or consumed Steering note for run ${runId}`);
		}
		let hadRevision = false;
		if (status.manifest.review_plan) {
			for (const loop of status.manifest.review_plan.loops) {
				if (revisionReserved(sessionDir, runId, loop, 2)) {
					hadRevision = true;
					break;
				}
				const r1Path = resultPath(sessionDir, `${loop.reviewer}.1`);
				if (existsSync(r1Path)) {
					const r1Entry = status.manifest.pane_manifest.find(e => e.instance_id === loop.reviewer);
					if (r1Entry) {
						const comp = parseCompletion(readRegularJsonNoSymlink<unknown>(r1Path, "reviewer attempt 1 result"), {
							run_id: runId,
							instance_id: loop.reviewer,
							node_id: r1Entry.node_id,
							persona_name: r1Entry.persona_name,
							attempt_id: `${loop.reviewer}.1`,
						});
						if (reviewVerdict(loop, comp.result) === "reject") {
							hadRevision = true;
							break;
						}
					}
				}
			}
			if (!hadRevision) {
				hadRevision = status.agents.some(a => attemptNumber(a.attempt_id) >= 2);
			}
		}
		if (consumedSteeringReadError && !hadRevision && !hadDirectionIntervention) {
			throw new Error(`Constraint proposal Steering evidence is unavailable: ${errorMessage(consumedSteeringReadError)}`);
		}
		const hadIntervention = hadDirectionIntervention || consumedSteering.size > 0;
		if (!hadRevision && !hadIntervention) {
			throw new Error(`Constraint proposal rejected: run ${runId} had neither a loop revision nor a human intervention (human-responded Direction request or durably consumed Steering note; first-pass runs are not eligible)`);
		}
		return {
			canonicalCheckout: factoryAttempt.canonical_checkout,
			factoryAttempt,
			eligibility: {
				kind: hadRevision ? "revision" : "intervention",
				factory_attempt_id: factoryAttempt.attempt_id,
				attempt_id: attemptId,
				evidence_ref: evidenceRef,
				verified_at: new Date().toISOString(),
			},
		};
	}

	function buildConfirmationTarget(
		row: StoredConstraintProposal,
		factoryRow: StoredFactory,
	): { target: ConstraintConfirmationTarget; fileState: ReturnType<typeof constraintsFileSnapshotState> } {
		const fileState = constraintsFileSnapshotState(row.canonical_checkout);
		const entries = fileState.snapshot?.entries ?? [];
		const conflictingIds = JSON.parse(row.conflicting_ids) as string[];
		const conflictSet = new Set(conflictingIds.map(id => id.toLowerCase()));
		const namedConflicts = entries
			.filter(entry => conflictSet.has(entry.id.toLowerCase()))
			.map(entry => ({ id: entry.id, text: entry.text, provenance: entry.provenance, status: entry.status }));
		const activeConstraints = entries
			.filter(entry => entry.status === "active")
			.map(entry => ({
				id: entry.id,
				text: entry.text,
				provenance: entry.provenance,
				is_named_conflict: conflictSet.has(entry.id.toLowerCase()),
			}));
		const provenance: ConstraintProvenance = row.source === "agent"
			? { run_id: row.run_id, attempt_id: row.attempt_id, evidence_ref: row.evidence_ref, ...(row.note ? { note: row.note } : {}) }
			: { ...(row.note ? { note: row.note } : {}) };
		const target = Object.freeze({
			proposal_id: row.proposal_id,
			...(row.target_constraint_id ? { constraint_id: row.target_constraint_id } : {}),
			action: row.proposal_action,
			factory_id: row.factory_id,
			factory_name: factoryRow.name,
			canonical_checkout: row.canonical_checkout,
			text: row.text,
			normalized_text_digest: row.normalized_text_digest,
			constraints_file_digest: fileState.digest,
			provenance,
			conflicting_ids: conflictingIds,
			named_conflicts: namedConflicts,
			active_constraints: activeConstraints,
			...(row.assigned_constraint_id ? { assigned_constraint_id: row.assigned_constraint_id } : {}),
		});
		return { target, fileState };
	}

	function hasExactCommittedEntry(
		snapshot: ReturnType<typeof constraintsFileSnapshotState>["snapshot"],
		row: StoredConstraintProposal,
	): boolean {
		if (!snapshot || !row.committed_entry_json) return false;
		const committedEntry = JSON.parse(row.committed_entry_json) as LearnedConstraintEntry;
		const found = snapshot.entries.find(e => e.id === committedEntry.id);
		if (!found || found.status !== committedEntry.status || found.text !== committedEntry.text) return false;
		if (row.proposal_action === "add") {
			return (
				found.provenance.run_id === committedEntry.provenance.run_id
				&& found.provenance.attempt_id === committedEntry.provenance.attempt_id
				&& found.provenance.evidence_ref === committedEntry.provenance.evidence_ref
			);
		}
		return found.retirement?.action_ref === committedEntry.retirement?.action_ref;
	}

	function syncProposalToConstraintsFile(
		db: DatabaseSync,
		row: StoredConstraintProposal,
		fireHook = true,
		allowConflictAutoResolve = false,
		resolvedMeta?: { resolved_at: string; resolved_by: string },
	): StoredConstraintProposal {
		if (row.outcome !== "confirmed" || !row.file_sync_state) {
			throw new Error(`Proposal ${row.proposal_id} is not confirmed for constraints file write`);
		}
		if (row.file_sync_state === "synced" || row.file_sync_state === "abandoned") return row;
		const current = constraintsFileSnapshotState(row.canonical_checkout);
		if (row.file_sync_state === "conflict") {
			if (allowConflictAutoResolve && (current.digest === row.expected_after_digest || hasExactCommittedEntry(current.snapshot, row))) {
				const synced = buildProposalRow({ ...row, file_sync_state: "synced", sync_error: null, ...(resolvedMeta ?? {}) });
				inTransaction(db, () => { updateProposalRow(db, synced); });
				return synced;
			}
			if (!allowConflictAutoResolve || current.digest !== row.expected_before_digest) {
				throw new Error(row.sync_error ?? `Proposal ${row.proposal_id} has a constraints file write conflict`);
			}
		}
		if (current.digest === row.expected_after_digest || hasExactCommittedEntry(current.snapshot, row)) {
			const synced = buildProposalRow({ ...row, file_sync_state: "synced", sync_error: null, ...(resolvedMeta ?? {}) });
			inTransaction(db, () => { updateProposalRow(db, synced); });
			return synced;
		}
		if (current.digest !== row.expected_before_digest) {
			const conflictMsg = `Constraints file changed before durable write for proposal ${row.proposal_id} (expected ${row.expected_before_digest}, found ${current.digest}); refusing to overwrite concurrent edits`;
			const conflicted = buildProposalRow({ ...row, file_sync_state: "conflict", sync_error: conflictMsg });
			inTransaction(db, () => { updateProposalRow(db, conflicted); });
			throw new Error(conflictMsg);
		}
		const committedEntry = JSON.parse(row.committed_entry_json!) as LearnedConstraintEntry;
		const existingEntries = current.snapshot?.entries ?? [];
		const nextEntries = row.proposal_action === "add"
			? [...existingEntries, committedEntry]
			: existingEntries.map(entry => entry.id === committedEntry.id ? committedEntry : entry);
		const written = writeProjectConstraintsDurable(
			row.canonical_checkout,
			{ version: 1, constraints: nextEntries },
			{ expectedBeforeDigest: row.expected_before_digest ?? undefined },
		);
		if (written.digest !== row.expected_after_digest) {
			throw new Error(`Constraints file post-write digest mismatch for proposal ${row.proposal_id}`);
		}
		if (fireHook) atCommit?.("constraints_after_file_write");
		const synced = buildProposalRow({ ...row, file_sync_state: "synced", sync_error: null, ...(resolvedMeta ?? {}) });
		inTransaction(db, () => { updateProposalRow(db, synced); });
		return synced;
	}

	function reconcilePendingConstraintWrites(db: DatabaseSync, factoryId: string): string[] {
		if (schemaVersion(db) < 12) return [];
		const rows = listProposalRows(db, factoryId).filter(
			row => row.outcome === "confirmed" && (row.file_sync_state === "pending_write" || row.file_sync_state === "conflict"),
		);
		const errors: string[] = [];
		for (const row of rows) {
			try {
				withSyncRunLock(constraintLockPath(row.canonical_checkout), () => {
					const fresh = readProposalRow(db, row.proposal_id);
					if (fresh && fresh.outcome === "confirmed" && (fresh.file_sync_state === "pending_write" || fresh.file_sync_state === "conflict")) {
						syncProposalToConstraintsFile(db, fresh, false, true);
					}
				});
			} catch (error) {
				errors.push(errorMessage(error));
			}
		}
		return errors;
	}

	function operate(request: List): Factory[];
	function operate(request: Identities): Identity[];
	function operate(request: Inspect): Inspection;
	function operate(request: PublicationTarget): Factory;
	function operate(request: ReceiptLookup): InputReceipt;
	function operate(request: VerifyManager): Omit<Factory, "current_version"> & { current_version?: string };
	function operate(request: Publish): Factory;
	function operate(request: Update): UpdateResult;
	function operate(request: Restore): UpdateResult;
	function operate(request: Binding): BindingView;
	function operate(request: Resume): ResumeResult;
	function operate(request: StopFactory): { stopped: boolean };
	function operate(request: DiscardInput): Promise<InputReceipt | undefined>;
	function operate(request: DeleteFactory): Promise<DeleteFactoryResult>;
	function operate(request: Takeover): ResumeResult;
	function operate(request: Submit): InputReceipt;
	function operate(request: Launch): Promise<LaunchResult>;
	function operate(request: RetryLaunch): Promise<LaunchResult>;
	function operate(request: CancelRun): Promise<CancelRunResult>;
	function operate(request: SettleRun): Promise<SettleRunResult>;
	function operate(request: ClearHold): Promise<ClearHoldResult>;
	function operate(request: RespondRequest): RespondRequestResult;
	function operate(request: ListRequests): RequestsListResult;
	function operate(request: RedeliverResponse): DirectionRequestView;
	function operate(request: RedeliverHandoff): Promise<RecoveryReport>;
	function operate(request: ProposeConstraint): { proposal: ConstraintProposalView; replayed: boolean };
	function operate(request: ListProposals): ProposalsListResult;
	function operate(request: ConfirmConstraint): Promise<{ confirmed: boolean; replayed: boolean; target: ConstraintConfirmationTarget; proposal: ConstraintProposalView; constraints_digest?: string }>;
	function operate(request: RejectConstraint): Promise<{ rejected: boolean; replayed: boolean; target: ConstraintConfirmationTarget; proposal: ConstraintProposalView }>;
	function operate(request: RetireConstraint): Promise<{ retired: boolean; target: ConstraintConfirmationTarget; proposal?: ConstraintProposalView; constraints_digest?: string }>;
	function operate(request: ResolveConstraintConflict): Promise<{ resolved: boolean; replayed: boolean; resolution?: "reconfirm" | "abandon"; auto_resolved?: boolean; target: ConstraintConflictTarget; proposal: ConstraintProposalView; constraints_digest?: string }>;
	function operate(request: FactoryRead): Factory[] | Identity[] | Inspection | InputReceipt | Factory;
	function operate(request: FactoryRead | VerifyManager | Publish | Update | Restore | Resume | StopFactory | DiscardInput | DeleteFactory | Takeover | Submit | Launch | RetryLaunch | CancelRun | SettleRun | ClearHold | RespondRequest | ListRequests | RedeliverHandoff | RedeliverResponse | ProposeConstraint | ListProposals | ConfirmConstraint | RejectConstraint | RetireConstraint | ResolveConstraintConflict): Factory[] | Identity[] | Inspection | InputReceipt | Factory | (Omit<Factory, "current_version"> & { current_version?: string }) | UpdateResult | BindingView | ResumeResult | Promise<LaunchResult> | Promise<InputReceipt | undefined> | Promise<DeleteFactoryResult> | Promise<CancelRunResult> | Promise<SettleRunResult> | Promise<ClearHoldResult> | RespondRequestResult | RequestsListResult | DirectionRequestView | Promise<RecoveryReport> | { proposal: ConstraintProposalView; replayed: boolean } | ProposalsListResult | Promise<{ confirmed: boolean; replayed: boolean; target: ConstraintConfirmationTarget; proposal: ConstraintProposalView; constraints_digest?: string }> | Promise<{ rejected: boolean; replayed: boolean; target: ConstraintConfirmationTarget; proposal: ConstraintProposalView }> | Promise<{ retired: boolean; target: ConstraintConfirmationTarget; proposal?: ConstraintProposalView; constraints_digest?: string }> | Promise<{ resolved: boolean; replayed: boolean; resolution?: "reconfirm" | "abandon"; auto_resolved?: boolean; target: ConstraintConflictTarget; proposal: ConstraintProposalView; constraints_digest?: string }> {
		const actionKind = FACTORY_ACTION_KINDS[request.action];
		if (!actionKind) throw new Error("Unknown factory operation");
		if (actionKind === "sync_mutate" && "factory_id" in request) {
			guardFactoryMutation(request.factory_id);
			return dispatchOperate(request);
		}
		if (actionKind === "async_mutate" && "factory_id" in request) {
			return (async () => {
				guardFactoryMutation(request.factory_id);
				return await dispatchOperate(request);
			})() as ReturnType<typeof operate>;
		}
		return dispatchOperate(request);
	}

	function dispatchOperate(request: AnyFactoryRequest): any {
		if (request.action === "launch" && bootstrap.settlementObservations && !presettled.has(request)) {
			// Release capacity held by a run that has reliably settled before judging whether the head may launch; failure to settle never blocks the normal path.
			presettled.add(request);
			return (async () => {
				let settleNote: string | undefined;
				try {
					const settled = await operate({ action: "settle_run", factory_id: request.factory_id, authority: request.authority, ...(request.assertAuthorityAndTrust ? { assertAuthority: () => request.assertAuthorityAndTrust!() } : {}) });
					if (!settled.settled && settled.settlement) settleNote = `the held run was not released: ${settled.reason}`;
				} catch (error) { settleNote = `pre-launch settlement failed: ${errorMessage(error)}`; }
				try { return await operate(request); } catch (error) {
					// Launch reports the real blocker; why the pre-launch settlement did not free capacity is kept as diagnostic context, never dropped.
					if (settleNote && error instanceof Error) error.message += ` (${settleNote})`;
					throw error;
				}
			})();
		}
		if (request.action === "redeliver_handoff") return (async (): Promise<RecoveryReport> => {
			if (!bootstrap.retryFactoryDelivery) throw new Error("Factory redelivery runtime is unavailable");
			const factoryId = validateToken(request.factory_id, "factory_id");
			const view = operate({ action: "inspect", factory_id: factoryId }) as Inspection;
			const held = heldReleasedAttempt(view);
			if (!held) throw new Error("No released run holds this factory's capacity");
			const check = () => {
				request.assertAuthority?.();
				const db = openWritableWithCoord(path, coordPath);
				try {
					assertFactoryMutable(db, factoryId);
					const manager = selectManager(db, factoryId);
					if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Factory redelivery requires the current managing session authority");
					const fh = selectFactoryHold(db, factoryId);
					if (!fh || fh.attempt_id !== held.attempt_id) throw new Error("Redelivery target no longer owns the factory hold");
				} finally { db.close(); }
			};
			check();
			return bootstrap.retryFactoryDelivery(held.task_id, { agent: request.agent, ...(request.source !== undefined ? { source: request.source } : {}) }, { cwd: held.canonical_checkout, ...(request.wake ? { wake: request.wake } : {}), ...(request.senderSession ? { senderSession: request.senderSession } : {}), ...(request.signal ? { signal: request.signal } : {}) }, check);
		})();
		if (request.action === "settle_run") return (async (): Promise<SettleRunResult> => {
			if (!bootstrap.settlementObservations) throw new Error("Factory settlement runtime is unavailable");
			const factoryId = validateToken(request.factory_id, "factory_id");
			request.assertAuthority?.();
			// Settlement is judged from the same fenced evidence as inspection: contradictory or missing evidence never settles.
			const view = operate({ action: "inspect", factory_id: factoryId }) as Inspection;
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
							const { factoryRow } = assertFactoryMutable(db, factoryId);
							const manager = selectManager(db, factoryId);
							if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Factory settlement requires the current managing session authority");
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
					return {
						settled: false,
						reason: keptDiagnostics.length > 0
							? `No released attempt holds capacity (leftover managed_runs kept: ${keptDiagnostics.map(k => `${k.task_id}: ${k.reason}`).join("; ")})`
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
					const { factoryRow } = assertFactoryMutable(db, factoryId);
					const manager = selectManager(db, factoryId);
					if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Factory settlement requires the current managing session authority");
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
					const nowIso = new Date().toISOString();
					const next = buildAttemptRow({ ...attempt, state: "proven_not_released", error: "release permission was never committed", updated_at: nowIso });
					db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ? AND state = 'failed_before_release' AND release_authorized = 0")
						.run(next.state, next.error, next.updated_at, next.record_digest, next.attempt_id);
					request.assertAuthority?.();
					if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Settlement authority changed before commit");
					db.exec("COMMIT");
					inTx = false;
					return { settled: false, proven_not_released: true, reason: `Attempt ${attempt.attempt_id} is proven not released and eligible for /factory retry ${factoryId} ${attempt.input_id} ${attempt.attempt_id}` };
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
				const { factoryRow } = assertFactoryMutable(db, factoryId);
				const manager = selectManager(db, factoryId);
				if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Factory settlement requires the current managing session authority");
				const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(held.attempt_id) as StoredAttempt | undefined;
				if (!raw) throw new Error("Settlement target attempt is missing");
				const attempt = validateAttemptRow(raw);
				if (attempt.factory_id !== factoryId || attempt.state !== "released" || attempt.release_authorized !== 1) throw new Error("Settlement target changed before commit");
				const { fHold, cHold } = assertOwnsBothHolds(db, factoryId, attempt, path, "Settlement target");
				const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?").get(attempt.input_id) as StoredInput | undefined;
				if (!inputRaw) throw new Error("Settlement input is missing");
				verifyInputRow(inputRaw);
				if (inputRaw.disposition !== "running") throw new Error(`Settlement input is "${inputRaw.disposition}", not running`);
				// Re-observe inside the write transaction: only evidence read at the commit counts.
				const observed = bootstrap.settlementObservations(attempt.task_id, attempt.canonical_checkout);
				if (observed.execution_settlement.state !== "settled") {
					db.exec("ROLLBACK");
					inTx = false;
					return { settled: false, reason: `Execution is ${observed.execution_settlement.state}: ${observed.execution_settlement.reason}`, settlement: { ...observed, capacity_release: "held" } };
				}
				const nowIso = new Date().toISOString();
				const next = buildAttemptRow({ ...attempt, state: "settled", error: encodeSettlement(observed, nowIso, { factory_held_at: fHold.held_at, checkout_held_at: cHold.held_at }), updated_at: nowIso });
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
					factoryDbPath: realpathSync(path),
					coordDbPath: realpathSync(coordPath),
					bootstrap,
					inputId: attempt.input_id,
				}).kept;
				// A settled attempt can no longer act on any request: close what is still open so it is neither answered nor consumed later.
				if (hasRequestTables(db)) fenceAttempt(db, attempt.attempt_id, observed.outcome === "cancelled" ? "cancelled" : observed.outcome === "failed" ? "failed" : "closed");
				request.assertAuthority?.();
				if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Settlement authority changed before commit");
				atLaunchCommit?.("settle_before_commit");
				db.exec("COMMIT");
				inTx = false;
				atLaunchCommit?.("settle_after_commit");
				return {
					settled: true,
					reason: observed.execution_settlement.reason,
					settlement: { ...observed, capacity_release: "released", settled_at: nowIso },
					...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
				};
			} catch (error) {
				if (inTx) { try { db.exec("ROLLBACK"); } catch { /* already finished */ } }
				throw error;
			} finally { db.close(); }
		})();
		if (request.action === "clear_hold") return (async (): Promise<ClearHoldResult> => {
			if (typeof request.confirm !== "function") throw new Error("Clearing a hold requires direct human confirmation, not a confirmed flag");
			if (!bootstrap.settlementObservations) throw new Error("Factory settlement runtime is unavailable");
			const factoryId = validateToken(request.factory_id, "factory_id");
			const inputId = validateToken(request.input_id, "input_id");
			const attemptId = validateToken(request.attempt_id, "attempt_id");
			const taskId = validateToken(request.task_id, "task_id");
			// Eligibility is judged from the same fenced evidence as inspection, before the dialog and again after it.
			const eligibleTarget = (): { held: AttemptSummary; target: ClearanceTarget } => {
				request.assertAuthority?.();
				const view = operate({ action: "inspect", factory_id: factoryId }) as Inspection;
				const held = view.attempts.find(item => item.attempt_id === attemptId && !item.historical);
				if (!held || held.input_id !== inputId || held.task_id !== taskId) throw new Error("Clearance target is not the run that holds this factory's capacity; inspect again");
				const eligibility = held.clearance_eligibility;
				if (!eligibility?.eligible || !eligibility.holds.factory_held_at || !eligibility.holds.checkout_held_at) throw new Error(`Clearance refused: ${eligibility?.reason ?? "this hold is not eligible for clearance"}`);
				return { held, target: Object.freeze({ factory_id: factoryId, input_id: inputId, attempt_id: attemptId, task_id: taskId, bound_version: held.bound_version, canonical_checkout: held.canonical_checkout, holds: { factory_held_at: eligibility.holds.factory_held_at, checkout_held_at: eligibility.holds.checkout_held_at }, missing_or_contradictory: eligibility.missing_or_contradictory, evidence_problems: eligibility.evidence_problems, evidence_unreadable: eligibility.evidence_unreadable, action: eligibility.action, consequences: eligibility.consequences }) };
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
				const { factoryRow } = assertFactoryMutable(db, factoryId);
				const manager = selectManager(db, factoryId);
				if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Factory clearance requires the current managing session authority");
				const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(attemptId) as StoredAttempt | undefined;
				if (!raw) throw new Error("Clearance target attempt is missing");
				const attempt = validateAttemptRow(raw);
				if (attempt.factory_id !== factoryId || attempt.input_id !== inputId || attempt.task_id !== taskId || attempt.bound_version !== target.bound_version || attempt.state !== "released" || attempt.release_authorized !== 1) throw new Error("Clearance target identity or eligibility changed before commit");
				const { fHold, cHold } = assertOwnsBothHolds(db, factoryId, attempt, path, "Clearance target");
				if (fHold.held_at !== target.holds.factory_held_at || cHold.held_at !== target.holds.checkout_held_at) throw new Error("Clearance holds changed after confirmation");
				const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?").get(inputId) as StoredInput | undefined;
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
		})();
		if (request.action === "requests") {
			// A cheap, strictly read-only list for the managing session's alerts: it never resumes, repairs or settles anything.
			const factoryId = validateToken(request.factory_id, "factory_id");
			if (!databaseExists(path)) throw new Error(`Factory storage is missing; direction evidence for ${factoryId} cannot be verified`);
			let db: DatabaseSync | undefined;
			try {
				db = openPassiveReadTransaction(path);
				const version = schemaVersion(db);
				if (version === 0 || !db.prepare("SELECT 1 FROM factories WHERE factory_id = ?").get(factoryId)) throw missing(factoryId);
				const deletionRow = selectDeletion(db, factoryId, version);
				return withDeletionMetadata(reconciledRequests(db, factoryId), deletionRow);
			} catch (error) { throw readFailure(error); }
			finally { db?.close(); }
		}
		if (request.action === "respond_request" || request.action === "redeliver_response") {
			const factoryId = validateToken(request.factory_id, "factory_id");
			const requestId = validateToken(request.request_id, "request_id");
			request.assertAuthority?.();
			const authority = requireAuthority(request.authority);
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try {
				if (isEscalationRequest(requestId)) {
					if (request.action !== "respond_request") throw new Error("An exhaustion request has no worker to wake");
					const result = inTransaction(db, () => {
						const { factoryRow } = assertFactoryMutable(db, factoryId);
						const manager = selectManager(db, factoryId);
						if (!manager || !authorityMatches(manager, authority)) throw new Error("Escalation response requires the current managing session authority");
						request.assertAuthority?.();
						const view = exhaustionRequests(db, factoryId).find(item => item.request_id === requestId);
						if (!view) throw new Error(`Exhaustion request not found: ${requestId}`);
						if (view.reconciliation === "uncertain") throw new Error(`Cannot verify exhaustion request ${requestId}: ${view.recovery_reason}`);
						const response = request.response as { kind?: unknown; choice_id?: "retry" | "takeover" | "discard" } | undefined;
						const choice = response?.choice_id;
						if (response?.kind !== "choice" || !choice || !view.choices.some(item => item.choice_id === choice) || Object.keys(response).some(key => key !== "kind" && key !== "choice_id")) throw new Error("Choose retry, takeover or discard for this exhaustion request (or leave it unanswered)");
						const brief = choice === "retry" ? validateBrief(request.newBrief) : undefined;
						if (view.response_recorded) {
							const receipt = retryReceipt(db, view);
							if (view.response?.kind !== "choice" || view.response.choice_id !== choice || receipt?.brief !== brief?.brief) throw new Error("Escalation already has a different recorded response or brief");
							return { request: view, replayed: true, retry_receipt: receipt };
						}
						if (choice !== "retry") {
							const { factory_id, input_id, task_id, request_id, node_attempt_id, exhaustion } = view;
							const target = Object.freeze({ factory_id, input_id, task_id, request_id, node_attempt_id, exhaustion: Object.freeze({ ...exhaustion! }), choice });
							if (typeof request.confirmExhaustion !== "function" || request.confirmExhaustion(target) !== true) throw new Error(`${choice} requires direct human confirmation of this exhaustion request`);
						}
						request.assertAuthority?.();
						if (!authorityMatches(manager, requireAuthority(request.authority))) throw new Error("Escalation response requires the current managing session authority");
						const state = verifyStateRow(selectState(db, factoryId), factoryRow);
						const retry_receipt = brief && admitInput(db, factoryRow, state, requestId, brief);
						const row = saveEscalationResponse(db, view, { kind: "choice", choice_id: choice }, { incarnation_id: manager.incarnation_id, pi_session_id: manager.pi_session_id });
						const answer = JSON.stringify(retry_receipt?.input_id ?? null);
						db.prepare("INSERT INTO factory_revision_escalation_answers VALUES (?, ?, ?, ?)").run(requestId, factoryId, answer, escalationDigest(view, row, answer));
						atCommit?.("before_commit");
						return { request: { ...view, state: "responded" as const, response_recorded: true, response: requestView(row).response, can_respond: false, reconciliation: "resolved" as const }, replayed: false, retry_receipt };
					});
					if (!result.replayed) atCommit?.("after_commit");
					return result;
				}
				const target = () => {
					assertFactoryMutable(db, factoryId);
					const manager = selectManager(db, factoryId);
					if (!manager || !authorityMatches(manager, authority)) throw new Error("Direction recovery requires the current managing session authority");
					request.assertAuthority?.();
					const row = readRequest(db, requestId);
					if (!row || row.factory_id !== factoryId) throw new Error(`Request not found: ${requestId}`);
					return { manager, row };
				};
				const sendWake = (strict: boolean) => inTransaction(db, () => {
					const { row } = target();
					const view = reconcileRequest(db, row);
					if (!view.can_redeliver) {
						if (strict) throw new Error(`Request ${requestId}: no wake sent. ${view.recovery_reason ?? "Need a saved, unconsumed response and a verified waiting attempt."}`);
						return view;
					}
					request.assertAuthority?.();
					wakeResponse(db, row);
					return view;
				});
				if (request.action === "redeliver_response") return sendWake(true);
				const { replayed } = inTransaction(db, () => {
					const { manager, row } = target();
					if (row.state === "pending") {
						const view = reconcileRequest(db, row);
						if (!view.can_respond) throw new Error(`Cannot verify that request ${requestId} can be answered: ${view.recovery_reason}`);
					}
					const saved = recordResponse(db, requestId, factoryId, request.response, { incarnation_id: manager.incarnation_id, pi_session_id: manager.pi_session_id });
					if (!saved.replayed) atCommit?.("before_commit");
					return saved;
				});
				if (!replayed) atCommit?.("after_commit");
				// The response is already durable. Losing this wake or its acknowledgement cannot change it.
				return { request: sendWake(false), replayed };
			} finally { db.close(); }
		}
		if (request.action === "cancel_run") return (async () => {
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
					assertFactoryMutable(db, factoryId);
					const manager = selectManager(db, factoryId);
					if (!manager || !authorityMatches(manager, authority)) throw new Error("Factory cancellation requires the current managing session authority");
					const raw = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(attemptId) as StoredAttempt | undefined;
					if (!raw) throw new Error("Cancellation target attempt is missing");
					const attempt = validateAttemptRow(raw);
					if (attempt.factory_id !== factoryId || attempt.input_id !== inputId || attempt.task_id !== taskId || attempt.state !== "released" || attempt.release_authorized !== 1) throw new Error("Cancellation target identity or release eligibility changed");
					assertOwnsBothHolds(db, factoryId, attempt, path, "Cancellation target");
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
				if (!meta || meta.factory_id !== factoryId || meta.input_id !== inputId || meta.attempt_id !== attemptId || meta.bound_version !== target!.bound_version || manifest.task_id !== taskId || meta.request_id !== current.request_id || meta.state_db_path !== realpathSync(path) || meta.coord_db_path !== realpathSync(coordPath)) throw new Error("Cancellation run/session binding changed before intent commit");
				// Cancellation and a racing response are ordered by this one transaction: the fence closes pending requests and voids unconsumed responses.
				if (hasRequestTables(db)) fenceAttempt(db, attemptId, "cancelled");
				writeIntent();
			}), attempt.canonical_checkout);
			return { cancelled: true, target };
		})();
		if (request.action === "publish") {
			return publishFactory({ path, bootstrap, atCommit }, request);
		}

		if (request.action === "update" || request.action === "restore") {
			return updateOrRestoreFactory({ path, bootstrap, atCommit }, request);
		}

		if (request.action === "takeover") {
			const factoryId = validateToken(request.factory_id, "factory_id");
			const authRecord = requireAuthority(request.authority);
			if (request.confirmed_manager_incarnation_id !== request.confirmed_manager_incarnation_id.trim() || request.confirmed_manager_incarnation_id.length === 0) throw new Error("Takeover confirmation must name the exact current manager incarnation");
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			let inTx = false;
			try {
				db.exec("BEGIN IMMEDIATE"); inTx = true;
				const { factoryRow, version: schema } = assertFactoryMutable(db, factoryId);
				if (schema < 2) throw new Error(`Factory "${factoryRow.name}" is unmanaged; resume management first`);
				const { manager } = verifyEstablishedState(
					factoryRow,
					selectState(db, factoryId),
					selectManager(db, factoryId),
					hasAcceptedInputs(db, factoryId),
				);
				if (!manager) throw missingManagerCorruptionError(factoryRow);
				if (manager.incarnation_id !== request.confirmed_manager_incarnation_id) throw new Error("Takeover confirmation does not match the exact current manager incarnation; inspect again");
				if (priorManagerCanStillRun(manager)) throw new Error(`Cannot take over factory "${factoryRow.name}": recorded manager process ${manager.pid} with the confirmed boot/process incarnation is still alive`);
				// Validate strict retained history before replacing authority; a failure must leave the old manager intact.
				const takeoverCurrentVersion = schema >= 5 ? loadFactoryVersionCatalog(db, schema, factoryRow, { strictHistory: true }).currentVersion : "v1";
				const keptDiagnostics = schema >= 4 ? reconcileProvenNonRelease(db, factoryId, realpathSync(path), coordPath, factoryRow.name, bootstrap) : [];
				ensureCurrentSchema(db);
				const replacement: Omit<StoredManager, "record_digest"> = { factory_id: factoryId, incarnation_id: authRecord.incarnation_id, authority_digest: authRecord.secret_digest, pi_session_id: authRecord.pi_session_id, pi_session_file: authRecord.pi_session_file, pid: authRecord.pid, resumed_at: new Date().toISOString() };
				db.prepare("UPDATE factory_managers SET incarnation_id=?, authority_digest=?, pi_session_id=?, pi_session_file=?, pid=?, resumed_at=?, record_digest=? WHERE factory_id=? AND incarnation_id=?").run(replacement.incarnation_id, replacement.authority_digest, replacement.pi_session_id, replacement.pi_session_file, replacement.pid, replacement.resumed_at, managerRecordDigest(replacement), factoryId, manager.incarnation_id);
				if (Number(db.prepare("SELECT changes() AS n").get() && (db.prepare("SELECT changes() AS n").get() as { n: number }).n) !== 1) throw new Error("Takeover lost an exclusive manager race; inspect and retry explicitly");
				db.exec("COMMIT"); inTx = false;
				const constraintSyncErrors = reconcilePendingConstraintWrites(db, factoryId);
				return {
					factory: summary(factoryRow, "managed", takeoverCurrentVersion),
					resumed: true,
					already_managed: false,
					...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
					...(constraintSyncErrors.length > 0 ? { constraint_sync_errors: constraintSyncErrors } : {}),
				};
			} finally { if (inTx) try { db.exec("ROLLBACK"); } catch {} db.close(); }
		}

		if (request.action === "resume") {
			const factoryId = validateToken(request.factory_id, "factory_id");
			const authRecord = requireAuthority(request.authority);
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			let inTx = false;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				const { factoryRow } = assertFactoryMutable(db, factoryId);
				ensureCurrentSchema(db);
				const currentVersion = loadFactoryVersionCatalog(db, 7, factoryRow, { strictHistory: true }).currentVersion;
				const { manager: existingManager } = verifyEstablishedState(
					factoryRow,
					selectState(db, factoryId),
					selectManager(db, factoryId),
					hasAcceptedInputs(db, factoryId),
				);
				if (existingManager) {
					if (!authorityMatches(existingManager, authRecord)) throw new Error(
						`Factory "${factoryRow.name}" (${factoryRow.factory_id}) is already managed by another session; orphaned or active managers are not replaced in this slice`,
					);
				}
				if (!existingManager) {
					const manager: Omit<StoredManager, "record_digest"> = {
						factory_id: factoryId,
						incarnation_id: authRecord.incarnation_id,
						authority_digest: authRecord.secret_digest,
						pi_session_id: authRecord.pi_session_id,
						pi_session_file: authRecord.pi_session_file,
						pid: authRecord.pid,
						resumed_at: new Date().toISOString(),
					};
					db.prepare(
						"INSERT INTO factory_managers (factory_id, incarnation_id, authority_digest, pi_session_id, pi_session_file, pid, resumed_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
					).run(factoryId, manager.incarnation_id, manager.authority_digest, manager.pi_session_id, manager.pi_session_file, manager.pid, manager.resumed_at, managerRecordDigest(manager));
					const state = buildStateRow(factoryId, 1, 0);
					db.prepare("UPDATE factory_state SET established = ?, last_input_position = ?, record_digest = ? WHERE factory_id = ?").run(state.established, state.last_input_position, state.record_digest, factoryId);
				}
				setFactoryStopped(db, factoryId, false);
				atCommit?.("before_commit");
				try {
					db.exec("COMMIT");
					inTx = false;
					atCommit?.("after_commit");
				} catch (error) {
					throw new Error(`Resume outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}); inspect with /factory inspect ${factoryRow.factory_id} or retry /factory resume ${factoryRow.factory_id}: ${error}`);
				}
				const constraintSyncErrors = reconcilePendingConstraintWrites(db, factoryId);
				return {
					factory: summary(factoryRow, "managed", currentVersion),
					resumed: true,
					already_managed: !!existingManager,
					...(constraintSyncErrors.length > 0 ? { constraint_sync_errors: constraintSyncErrors } : {}),
				};
			} finally {
				if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
				db.close();
			}
		}

		if (request.action === "stop") {
			const factoryId = validateToken(request.factory_id, "factory_id");
			const auth = requireAuthority(request.authority);
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try { return inTransaction(db, () => {
				assertFactoryMutable(db, factoryId);
				const manager = schemaVersion(db) >= 2 ? selectManager(db, factoryId) : undefined;
				if (!manager || !authorityMatches(manager, auth)) throw new Error("Factory control requires the current managing session authority");
				ensureCurrentSchema(db);
				setFactoryStopped(db, factoryId, true);
				return { stopped: true };
			}); } finally { db.close(); }
		}
		if (request.action === "discard") return (async () => {
			if (typeof request.confirm !== "function") throw new Error("Discard requires direct human confirmation, not a confirmed flag");
			const factoryId = validateToken(request.factory_id, "factory_id");
			const inputId = validateToken(request.input_id, "input_id");
			request.assertAuthority?.();
			const auth = requireAuthority(request.authority);
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try {
				const readTarget = () => {
					const row = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ? AND factory_id = ?").get(inputId, factoryId) as StoredInput | undefined;
					if (!row) throw new Error("Discard input not found");
					const receipt = verifyInputRow(row);
					if (receipt.disposition !== "queued") throw new Error(`Discard refused: input is ${receipt.disposition}; launch may have started`);
					return receipt;
				};
				const targetReceipt = readTarget();
				let queuePosition = targetReceipt.queue_position;
				let positionKind: "waiting" | "acceptance" = "acceptance";
				try {
					const earlier = db.prepare("SELECT input_id, disposition FROM factory_inputs WHERE factory_id = ? AND queue_position < ?").all(factoryId, targetReceipt.queue_position) as Pick<StoredInput, "input_id" | "disposition">[];
					const attempts = schemaVersion(db) >= 4 ? selectAttemptsWithTokens(db, factoryId).attempts : [];
					queuePosition = waitingInputs(earlier, attempts).length + 1;
					positionKind = "waiting";
				} catch { /* Display only: unrelated attempt evidence must not prevent discard of an intact queued input. */ }
				const target = Object.freeze({ factory_id: factoryId, input_id: inputId, reference: targetReceipt.reference, queue_position: queuePosition, queue_position_kind: positionKind, bound_version: targetReceipt.bound_version, consequences: "Retain this receipt permanently and remove this unstarted input from launch eligibility; this cannot cancel a started run." });
				if (!(await request.confirm(target))) return undefined;
				request.assertAuthority?.();
				return inTransaction(db, () => {
					assertFactoryMutable(db, factoryId);
					const manager = selectManager(db, factoryId);
					if (!manager || !authorityMatches(manager, auth)) throw new Error("Discard requires the current managing session authority");
					request.assertAuthority?.();
					const current = readTarget();
					if (current.input_id !== target.input_id || current.queue_position !== targetReceipt.queue_position || current.bound_version !== target.bound_version || current.disposition !== targetReceipt.disposition) throw new Error("Discard target changed during confirmation; inspect again");
					const row = db.prepare("SELECT * FROM factory_inputs WHERE input_id = ? AND factory_id = ?").get(inputId, factoryId) as StoredInput;
					const next = buildInputRow({ ...row, disposition: "discarded" });
					db.prepare("UPDATE factory_inputs SET disposition=?, record_digest=? WHERE input_id=? AND disposition=?").run(next.disposition, next.record_digest, inputId, row.disposition);
					return { ...current, disposition: "discarded" as const };
				});
			} finally { db.close(); }
		})();

		if (request.action === "delete") return (async (): Promise<DeleteFactoryResult> => {
			if ("force" in request && (request as { force?: unknown }).force !== undefined) {
				throw new Error("Delete does not support a force option; settle, clear, discard or review remaining work first");
			}
			if (typeof request.confirm !== "function") throw new Error("Delete requires direct human confirmation, not a confirmed flag");
			const factoryId = validateToken(request.factory_id, "factory_id");
			request.assertAuthority?.();
			const auth = requireAuthority(request.authority);
			let target: DeleteFactoryTarget;
			{
				const { db, hasCoord } = openWritableWithOptionalCoord(path, coordPath, factoryId);
				try {
					const version = schemaVersion(db);
					if (version === 0) throw new Error(`Factory not found: ${factoryId}`);
					const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
					if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
					verifyStoredFactory(factoryRow);
					const existingDeletion = selectDeletion(db, factoryId, version);
					if (existingDeletion) {
						return alreadyDeletedResult(factoryRow, existingDeletion);
					}
					if (version < 2) {
						throw unmanagedFactoryError(factoryRow, true);
					}
					const { state, manager } = verifyEstablishedState(factoryRow, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
					if (!manager) {
						throw unmanagedFactoryError(factoryRow, true);
					}
					if (!authorityMatches(manager, auth)) {
						throw new Error(`Factory deletion requires the current managing session authority for "${factoryRow.name}" (${factoryRow.factory_id}); run from the active managing session or /factory takeover ${factoryRow.factory_id} if that session died`);
					}
					const { blockers, currentVersion } = collectDeleteBlockers(db, hasCoord, version, factoryRow, state);
					if (blockers.length > 0) {
						throw new Error(`Cannot delete factory "${factoryRow.name}" (${factoryRow.factory_id}): ${blockers.join("; ")}`);
					}
					target = Object.freeze({
						factory_id: factoryRow.factory_id,
						name: factoryRow.name,
						current_version: currentVersion,
						consequences: `Deleting "${factoryRow.name}" (${factoryRow.factory_id}) is permanent and cannot be undone. Definition versions, receipts, inputs, attempts and run evidence are kept, and the name stays reserved.`,
					});
				} finally {
					db.close();
				}
			}

			if (!(await request.confirm(target))) {
				return {
					deleted: false,
					already_deleted: false,
					factory_id: target.factory_id,
					name: target.name,
					message: `Deletion of "${target.name}" (${target.factory_id}) cancelled; nothing changed`,
				};
			}
			request.assertAuthority?.();
			let { db, hasCoord } = openWritableWithOptionalCoord(path, coordPath, factoryId);
			let inTx = false;
			try {
				if (!hasCoord && databaseExists(coordPath)) {
					db.close();
					({ db, hasCoord } = openWritableWithOptionalCoord(path, coordPath, factoryId));
				}
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				const commitVersion = schemaVersion(db);
				const currentRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
				if (!currentRow || currentRow.factory_id !== target.factory_id || currentRow.name !== target.name) {
					throw deleteTargetChangedError();
				}
				verifyStoredFactory(currentRow);
				const commitDeletion = selectDeletion(db, factoryId, commitVersion);
				if (commitDeletion) {
					db.exec("ROLLBACK");
					inTx = false;
					return alreadyDeletedResult(currentRow, commitDeletion);
				}
				if (commitVersion < 2) {
					throw deleteTargetChangedError();
				}
				const { state: commitState, manager: commitManager } = verifyEstablishedState(currentRow, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
				const liveAuth = requireAuthority(request.authority);
				if (!commitManager || !authorityMatches(commitManager, liveAuth)) {
					throw deleteTargetChangedError(`managing session authority changed for "${currentRow.name}" (${currentRow.factory_id})`);
				}
				request.assertAuthority?.();
				const { blockers: commitBlockers, currentVersion: commitCurrentVersion } = collectDeleteBlockers(db, hasCoord, commitVersion, currentRow, commitState);
				if (commitCurrentVersion !== target.current_version) {
					throw deleteTargetChangedError(`current version changed from ${target.current_version} to ${commitCurrentVersion}`);
				}
				if (commitBlockers.length > 0) {
					throw deleteTargetChangedError(commitBlockers.join("; "));
				}
				ensureCurrentSchema(db);
				const deletionRow = buildFactoryDeletionRow({
					factory_id: currentRow.factory_id,
					deleted_at: new Date().toISOString(),
					incarnation_id: liveAuth.incarnation_id,
					pi_session_id: liveAuth.pi_session_id,
					pi_session_file: liveAuth.pi_session_file,
					pid: liveAuth.pid,
				});
				db.prepare(
					"INSERT INTO factory_deletions (factory_id, deleted_at, incarnation_id, pi_session_id, pi_session_file, pid, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?)",
				).run(
					deletionRow.factory_id,
					deletionRow.deleted_at,
					deletionRow.incarnation_id,
					deletionRow.pi_session_id,
					deletionRow.pi_session_file,
					deletionRow.pid,
					deletionRow.record_digest,
				);
				atCommit?.("before_commit");
				db.exec("COMMIT");
				inTx = false;
				atCommit?.("after_commit");
				const deletion = toDeletionInfo(deletionRow);
				return {
					deleted: true,
					already_deleted: false,
					factory_id: currentRow.factory_id,
					name: currentRow.name,
					deletion,
					message: `Deleted factory "${currentRow.name}" (${currentRow.factory_id})`,
				};
			} finally {
				if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
				db.close();
			}
		})();

		if (request.action === "propose_constraint") {
			const factoryId = validateToken(request.factory_id, "factory_id");
			const authRecord = requireAuthority(request.authority);
			request.assertAuthority?.();
			const proposalAction = request.proposal_action ?? "add";
			if (proposalAction !== "add" && proposalAction !== "retire") {
				throw new Error(`Unsupported proposal_action ${JSON.stringify(proposalAction)} (expected "add" or "retire")`);
			}
			const reference = request.reference !== undefined ? validateToken(request.reference, "reference") : `prop-${randomUUID()}`;
			const runId = assertSafeConstraintText(request.run_id, "provenance.run_id", 200, false);
			const attemptId = assertSafeConstraintText(request.attempt_id, "provenance.attempt_id", 200, false);
			const evidenceRef = assertSafeConstraintText(request.evidence_ref, "provenance.evidence_ref", 512, false);
			const conflictingIds = request.conflicting_ids ?? [];
			if (!Array.isArray(conflictingIds) || conflictingIds.length > 32) {
				throw new Error("conflicting_ids must be an array of at most 32 constraint IDs");
			}
			const seenConflictIds = new Set<string>();
			for (const id of conflictingIds) {
				if (typeof id !== "string" || !CONSTRAINT_ID_PATTERN.test(id)) {
					throw new Error(`Invalid conflicting constraint id ${JSON.stringify(id)}`);
				}
				if (seenConflictIds.has(id.toLowerCase())) {
					throw new Error(`Duplicate conflicting constraint id ${JSON.stringify(id)}`);
				}
				seenConflictIds.add(id.toLowerCase());
			}
			let targetConstraintId: string | null = null;
			let requestedConstraintId: string | null = null;
			let proposedText: string;
			let note: string | null = null;
			if (proposalAction === "add") {
				if (request.target_constraint_id !== undefined) {
					throw new Error("target_constraint_id is only allowed for retire proposals");
				}
				proposedText = assertSafeConstraintText(request.text, "proposed constraint text", CONSTRAINTS_MAX_TEXT_BYTES, true);
				if (request.constraint_id !== undefined) {
					if (typeof request.constraint_id !== "string" || !CONSTRAINT_ID_PATTERN.test(request.constraint_id)) {
						throw new Error(`constraint_id must be 1–80 characters matching ${CONSTRAINT_ID_PATTERN}`);
					}
					requestedConstraintId = request.constraint_id;
				}
			} else {
				if (typeof request.target_constraint_id !== "string" || !CONSTRAINT_ID_PATTERN.test(request.target_constraint_id)) {
					throw new Error("retire proposal requires a valid target_constraint_id");
				}
				targetConstraintId = request.target_constraint_id;
				if (request.constraint_id !== undefined) {
					throw new Error("constraint_id is not allowed for retire proposals");
				}
				if (request.text !== undefined) {
					note = assertSafeConstraintText(request.text, "retirement reason", 512, false);
				}
				proposedText = ""; // populated from active constraint entry below
			}

			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			let inTx = false;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				const { factoryRow, version } = assertFactoryMutable(db, factoryId);
				ensureCurrentSchema(db);
				const { manager } = verifyEstablishedState(
					factoryRow,
					selectState(db, factoryId),
					selectManager(db, factoryId),
					hasAcceptedInputs(db, factoryId),
				);
				if (!manager || !authorityMatches(manager, authRecord)) {
					throw new Error(`Constraint proposal requires the current managing session authority for factory "${factoryRow.name}" (${factoryId})`);
				}
				request.assertAuthority?.();

				const { canonicalCheckout, eligibility } = verifyConstraintProposalEligibility(db, factoryId, runId, attemptId, evidenceRef);
				const fileState = constraintsFileSnapshotState(canonicalCheckout);
				const fileEntries = fileState.snapshot?.entries ?? [];
				const activeEntries = fileEntries.filter(entry => entry.status === "active");

				for (const cid of conflictingIds) {
					if (!activeEntries.some(entry => entry.id.toLowerCase() === cid.toLowerCase())) {
						throw new Error(`Named conflicting constraint id ${JSON.stringify(cid)} does not match an active constraint in .pi/constraints.json`);
					}
				}
				if (proposalAction === "retire") {
					const targetEntry = activeEntries.find(entry => entry.id === targetConstraintId);
					if (!targetEntry) {
						throw new Error(`Target constraint ${JSON.stringify(targetConstraintId)} is not an active constraint in .pi/constraints.json`);
					}
					proposedText = targetEntry.text;
				}
				const payloadDigest = proposalPayloadDigest({
					proposal_action: proposalAction,
					target_constraint_id: targetConstraintId,
					assigned_constraint_id: requestedConstraintId,
					text: proposedText,
					run_id: runId,
					attempt_id: attemptId,
					evidence_ref: evidenceRef,
					conflicting_ids: conflictingIds,
				});

				const existingByRef = db.prepare("SELECT * FROM factory_constraint_proposals WHERE factory_id = ? AND reference = ?").get(factoryId, reference) as StoredConstraintProposal | undefined;
				if (existingByRef) {
					const verifiedExisting = validateProposalRow(existingByRef);
					if (verifiedExisting.payload_digest !== payloadDigest) {
						throw new Error(`Proposal reference ${JSON.stringify(reference)} was already used with different constraint text or provenance`);
					}
					db.exec("ROLLBACK");
					inTx = false;
					return { proposal: proposalView(verifiedExisting), replayed: true };
				}

				const allProposals = listProposalRows(db, factoryId);
				const pendingProposals = allProposals.filter(p => p.outcome === "pending");
				const normalizedText = normalizeConstraintText(proposedText);
				let duplicateOf: { kind: "constraint" | "proposal"; id: string } | undefined;
				if (proposalAction === "add") {
					const dupConstraint = activeEntries.find(entry => normalizeConstraintText(entry.text) === normalizedText);
					if (dupConstraint) {
						duplicateOf = { kind: "constraint", id: dupConstraint.id };
					} else {
						const dupPending = pendingProposals.find(p => p.proposal_action === "add" && p.normalized_text === normalizedText);
						if (dupPending) duplicateOf = { kind: "proposal", id: dupPending.proposal_id };
					}
				} else {
					const dupPendingRetire = pendingProposals.find(p => p.proposal_action === "retire" && p.target_constraint_id === targetConstraintId);
					if (dupPendingRetire) duplicateOf = { kind: "proposal", id: dupPendingRetire.proposal_id };
				}

				const proposalId = `cprop_${randomUUID()}`;
				const assignedConstraintId = proposalAction === "add" && !duplicateOf
					? deriveConstraintId(proposalId, requestedConstraintId ?? undefined, fileEntries, pendingProposals)
					: null;
				const row = buildProposalRow({
					proposal_id: proposalId,
					factory_id: factoryId,
					reference,
					proposal_action: proposalAction,
					source: "agent",
					target_constraint_id: targetConstraintId,
					assigned_constraint_id: assignedConstraintId,
					text: proposedText,
					payload_digest: payloadDigest,
					run_id: runId,
					attempt_id: attemptId,
					evidence_ref: evidenceRef,
					note,
					conflicting_ids: JSON.stringify(conflictingIds),
					canonical_checkout: canonicalCheckout,
					outcome: duplicateOf ? "dropped_duplicate" : "pending",
					duplicate_of: duplicateOf ? JSON.stringify(duplicateOf) : null,
					rejection_reason: null,
					proposed_at: new Date().toISOString(),
					decided_at: null,
					decided_by: null,
					file_sync_state: null,
					expected_before_digest: null,
					expected_after_digest: null,
					committed_entry_json: null,
					sync_error: null,
					eligibility_json: JSON.stringify(eligibility),
				});
				insertProposalRow(db, row);
				atCommit?.("before_commit");
				db.exec("COMMIT");
				inTx = false;
				atCommit?.("after_commit");
				return { proposal: proposalView(row), replayed: false };
			} finally {
				if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
				db.close();
			}
		}

		if (request.action === "confirm_constraint") return (async () => {
			if (typeof request.confirm !== "function") {
				throw new Error("Confirming a constraint requires direct human confirmation, not a confirmed flag");
			}
			const factoryId = validateToken(request.factory_id, "factory_id");
			const proposalId = validateToken(request.proposal_id, "proposal_id");
			const authRecord = requireAuthority(request.authority);
			request.assertAuthority?.();
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try {
				if (schemaVersion(db) < 12) throw new Error(`Factory storage version cannot hold constraint proposals; resume management to migrate`);
				const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
				if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
				const existingManager = selectManager(db, factoryId);
				if (!existingManager || !authorityMatches(existingManager, authRecord)) {
					throw new Error("Confirming a constraint requires the current managing session authority");
				}
				const initialRow = readProposalRow(db, proposalId);
				if (!initialRow || initialRow.factory_id !== factoryId) {
					throw new Error(`Constraint proposal not found: ${proposalId}`);
				}
				if (request.expected_binding) {
					const b = request.expected_binding;
					if (
						b.proposal_id !== initialRow.proposal_id
						|| b.normalized_text_digest !== initialRow.normalized_text_digest
						|| b.factory_id !== initialRow.factory_id
						|| b.canonical_checkout !== initialRow.canonical_checkout
						|| b.action !== initialRow.proposal_action
					) {
						throw new Error(`Confirmation binding mismatch for proposal ${proposalId}; inspect again`);
					}
				}
				if (initialRow.outcome === "confirmed") {
					const synced = withSyncRunLock(constraintLockPath(initialRow.canonical_checkout), () => {
						const fresh = readProposalRow(db, proposalId)!;
						return syncProposalToConstraintsFile(db, fresh, false);
					});
					if (synced.file_sync_state === "abandoned") {
						throw new Error(`Constraint proposal ${proposalId} confirmation was abandoned; it cannot be confirmed`);
					}
					const { target } = buildConfirmationTarget(synced, factoryRow);
					return { confirmed: true, replayed: true, target, proposal: proposalView(synced), constraints_digest: synced.expected_after_digest ?? undefined };
				}
				if (initialRow.outcome !== "pending") {
					throw new Error(`Constraint proposal ${proposalId} has outcome "${initialRow.outcome}" and cannot be confirmed`);
				}
				const unreconciled = listProposalRows(db, factoryId).find(p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"));
				if (unreconciled) {
					throw new Error(`Another confirmed constraint (${unreconciled.proposal_id}) has file_sync_state "${unreconciled.file_sync_state}"; reconcile before confirming another`);
				}
				assertSafeConstraintText(initialRow.text, "proposal text", CONSTRAINTS_MAX_TEXT_BYTES, true);
				if (initialRow.source === "agent") {
					verifyConstraintProposalEligibility(db, factoryId, initialRow.run_id, initialRow.attempt_id, initialRow.evidence_ref, initialRow.eligibility_json);
				}
				const { target: firstTarget } = buildConfirmationTarget(initialRow, factoryRow);
				if (request.expected_binding && request.expected_binding.constraints_file_digest !== firstTarget.constraints_file_digest) {
					throw new Error(`Constraints file changed before confirmation (expected ${request.expected_binding.constraints_file_digest}, found ${firstTarget.constraints_file_digest}); inspect again`);
				}
				const approved = await request.confirm(firstTarget);
				if (!approved) {
					return { confirmed: false, replayed: false, target: firstTarget, proposal: proposalView(initialRow) };
				}
				request.assertAuthority?.();
				return withSyncRunLock(constraintLockPath(firstTarget.canonical_checkout), () => {
					let inTx = false;
					let committedRow: StoredConstraintProposal | undefined;
					try {
						db.exec("BEGIN IMMEDIATE");
						inTx = true;
						assertFactoryMutable(db, factoryId);
						const liveAuth = requireAuthority(request.authority);
						const manager = selectManager(db, factoryId);
						if (!manager || !authorityMatches(manager, liveAuth)) {
							throw new Error("Confirming a constraint requires the current managing session authority");
						}
						request.assertAuthority?.();
						const row = readProposalRow(db, proposalId);
						if (!row || row.factory_id !== factoryId) throw new Error(`Constraint proposal not found: ${proposalId}`);
						if (row.outcome === "confirmed") {
							db.exec("ROLLBACK");
							inTx = false;
							if (row.normalized_text_digest !== firstTarget.normalized_text_digest || row.proposal_action !== firstTarget.action || row.canonical_checkout !== firstTarget.canonical_checkout) {
								throw new Error(`Constraint proposal ${proposalId} changed before confirmation`);
							}
							const synced = syncProposalToConstraintsFile(db, row, false);
							if (synced.file_sync_state === "abandoned") {
								throw new Error(`Constraint proposal ${proposalId} confirmation was abandoned; it cannot be confirmed`);
							}
							return { confirmed: true, replayed: true, target: firstTarget, proposal: proposalView(synced), constraints_digest: synced.expected_after_digest ?? undefined };
						}
						if (row.outcome !== "pending") {
							throw new Error(`Constraint proposal ${proposalId} became "${row.outcome}" during confirmation`);
						}
						if (
							row.proposal_id !== firstTarget.proposal_id
							|| row.proposal_action !== firstTarget.action
							|| row.factory_id !== firstTarget.factory_id
							|| row.canonical_checkout !== firstTarget.canonical_checkout
							|| row.normalized_text_digest !== firstTarget.normalized_text_digest
							|| row.text !== firstTarget.text
						) {
							throw new Error(`Constraint proposal ${proposalId} target changed during confirmation; inspect again`);
						}
						assertSafeConstraintText(row.text, "proposal text", CONSTRAINTS_MAX_TEXT_BYTES, true);
						if (row.source === "agent") {
							verifyConstraintProposalEligibility(db, factoryId, row.run_id, row.attempt_id, row.evidence_ref, row.eligibility_json);
						}
						const currentFile = constraintsFileSnapshotState(row.canonical_checkout);
						if (currentFile.digest !== firstTarget.constraints_file_digest) {
							throw new Error(`Constraints file changed since confirmation prompt (expected ${firstTarget.constraints_file_digest}, found ${currentFile.digest}); inspect again and re-confirm`);
						}
						const existingEntries = currentFile.snapshot?.entries ?? [];
						const nowIso = new Date().toISOString();
						const actor = { incarnation_id: manager.incarnation_id, pi_session_id: manager.pi_session_id };
						const actorLabel = manager.pi_session_id ? `${manager.pi_session_id} (${manager.incarnation_id})` : manager.incarnation_id;
						let committedEntry: LearnedConstraintEntry;
						let nextEntries: LearnedConstraintEntry[];
						if (row.proposal_action === "add") {
							const norm = normalizeConstraintText(row.text);
							const dupActive = existingEntries.find(e => e.status === "active" && normalizeConstraintText(e.text) === norm);
							if (dupActive) {
								throw new Error(`Proposed constraint is now a duplicate of active constraint ${JSON.stringify(dupActive.id)}`);
							}
							const assignedId = row.assigned_constraint_id ?? deriveConstraintId(row.proposal_id, undefined, existingEntries, []);
							if (existingEntries.some(e => e.id.toLowerCase() === assignedId.toLowerCase())) {
								throw new Error(`Constraint id ${JSON.stringify(assignedId)} already exists in .pi/constraints.json`);
							}
							committedEntry = {
								id: assignedId,
								text: row.text,
								provenance: {
									run_id: row.run_id,
									attempt_id: row.attempt_id,
									evidence_ref: row.evidence_ref,
									...(row.note ? { note: row.note } : {}),
									recorded_at: nowIso,
									recorded_by: actorLabel,
								},
								status: "active",
							};
							nextEntries = [...existingEntries, committedEntry];
						} else {
							const targetEntry = existingEntries.find(e => e.id === row.target_constraint_id && e.status === "active");
							if (!targetEntry) {
								throw new Error(`Target constraint ${JSON.stringify(row.target_constraint_id)} is no longer active in .pi/constraints.json`);
							}
							committedEntry = {
								...targetEntry,
								status: "retired",
								retirement: {
									retired_at: nowIso,
									retired_by: actorLabel,
									action_ref: `proposal:${row.proposal_id}`,
									reason: row.note ?? `Confirmed retirement of constraint ${targetEntry.id}`,
								},
							};
							nextEntries = existingEntries.map(e => e.id === targetEntry.id ? committedEntry : e);
						}
						const validatedNext = validateConstraintsFile(join(row.canonical_checkout, ".pi", "constraints.json"), { version: 1, constraints: nextEntries });
						committedRow = buildProposalRow({
							...row,
							...(row.proposal_action === "add" ? { assigned_constraint_id: committedEntry.id } : {}),
							outcome: "confirmed",
							decided_at: nowIso,
							decided_by: JSON.stringify(actor),
							file_sync_state: "pending_write",
							expected_before_digest: currentFile.digest,
							expected_after_digest: validatedNext.digest,
							committed_entry_json: JSON.stringify(committedEntry),
							sync_error: null,
						});
						updateProposalRow(db, committedRow);
						atCommit?.("before_commit");
						db.exec("COMMIT");
						inTx = false;
						atCommit?.("after_commit");
					} finally {
						if (inTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
					}
					const synced = syncProposalToConstraintsFile(db, committedRow!, true);
					return {
						confirmed: true,
						replayed: false,
						target: firstTarget,
						proposal: proposalView(synced),
						constraints_digest: synced.expected_after_digest ?? undefined,
					};
				});
			} finally { db.close(); }
		})();

		if (request.action === "reject_constraint") return (async () => {
			if (typeof request.confirm !== "function") {
				throw new Error("Rejecting a constraint proposal requires direct human confirmation, not a confirmed flag");
			}
			const factoryId = validateToken(request.factory_id, "factory_id");
			const proposalId = validateToken(request.proposal_id, "proposal_id");
			const authRecord = requireAuthority(request.authority);
			request.assertAuthority?.();
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try {
				if (schemaVersion(db) < 12) throw new Error(`Factory storage version cannot hold constraint proposals; resume management to migrate`);
				const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
				if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
				const existingManager = selectManager(db, factoryId);
				if (!existingManager || !authorityMatches(existingManager, authRecord)) {
					throw new Error("Rejecting a constraint proposal requires the current managing session authority");
				}
				const initialRow = readProposalRow(db, proposalId);
				if (!initialRow || initialRow.factory_id !== factoryId) {
					throw new Error(`Constraint proposal not found: ${proposalId}`);
				}
				if (request.expected_binding) {
					const b = request.expected_binding;
					if (
						b.proposal_id !== initialRow.proposal_id
						|| b.normalized_text_digest !== initialRow.normalized_text_digest
						|| b.factory_id !== initialRow.factory_id
						|| b.canonical_checkout !== initialRow.canonical_checkout
						|| b.action !== initialRow.proposal_action
					) {
						throw new Error(`Rejection binding mismatch for proposal ${proposalId}; inspect again`);
					}
				}
				const { target: firstTarget } = buildConfirmationTarget(initialRow, factoryRow);
				if (initialRow.outcome === "rejected") {
					return { rejected: true, replayed: true, target: firstTarget, proposal: proposalView(initialRow) };
				}
				if (initialRow.outcome !== "pending") {
					throw new Error(`Constraint proposal ${proposalId} has outcome "${initialRow.outcome}" and cannot be rejected`);
				}
				const decision = await request.confirm(firstTarget);
				const accepted = typeof decision === "boolean" ? decision : Boolean(decision?.confirmed);
				if (!accepted) {
					return { rejected: false, replayed: false, target: firstTarget, proposal: proposalView(initialRow) };
				}
				const reason = typeof decision === "object" && decision?.reason?.trim()
					? assertSafeConstraintText(decision.reason.trim(), "rejection reason", 512, false)
					: null;
				request.assertAuthority?.();
				return inTransaction(db, () => {
					assertFactoryMutable(db, factoryId);
					const manager = selectManager(db, factoryId);
					if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) {
						throw new Error("Rejecting a constraint proposal requires the current managing session authority");
					}
					request.assertAuthority?.();
					const row = readProposalRow(db, proposalId);
					if (!row || row.factory_id !== factoryId) throw new Error(`Constraint proposal not found: ${proposalId}`);
					if (row.outcome === "rejected") {
						return { rejected: true, replayed: true, target: firstTarget, proposal: proposalView(row) };
					}
					if (row.outcome !== "pending") {
						throw new Error(`Constraint proposal ${proposalId} became "${row.outcome}" during rejection`);
					}
					if (
						row.proposal_id !== firstTarget.proposal_id
						|| row.normalized_text_digest !== firstTarget.normalized_text_digest
						|| row.proposal_action !== firstTarget.action
						|| row.canonical_checkout !== firstTarget.canonical_checkout
					) {
						throw new Error(`Constraint proposal ${proposalId} changed during rejection`);
					}
					const updated = buildProposalRow({
						...row,
						outcome: "rejected",
						rejection_reason: reason,
						decided_at: new Date().toISOString(),
						decided_by: JSON.stringify({ incarnation_id: manager.incarnation_id, pi_session_id: manager.pi_session_id }),
					});
					updateProposalRow(db, updated);
					return { rejected: true, replayed: false, target: firstTarget, proposal: proposalView(updated) };
				});
			} finally { db.close(); }
		})();

		if (request.action === "retire_constraint") return (async () => {
			if (typeof request.confirm !== "function") {
				throw new Error("Retiring a constraint requires direct human confirmation, not a confirmed flag");
			}
			const factoryId = validateToken(request.factory_id, "factory_id");
			if (typeof request.constraint_id !== "string" || !CONSTRAINT_ID_PATTERN.test(request.constraint_id)) {
				throw new Error(`Invalid constraint_id ${JSON.stringify(request.constraint_id)}`);
			}
			const constraintId = request.constraint_id;
			const authRecord = requireAuthority(request.authority);
			request.assertAuthority?.();
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try {
				const version = schemaVersion(db);
				if (version === 0) throw new Error(`Factory not found: ${factoryId}`);
				const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
				if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
				const catalog = loadFactoryVersionCatalog(db, version, factoryRow, { strictHistory: false });
				const existingManager = selectManager(db, factoryId);
				if (!existingManager || !authorityMatches(existingManager, authRecord)) {
					throw new Error("Retiring a constraint requires the current managing session authority");
				}
				const canonicalCheckout = catalog.currentDefinition?.project_cwd ?? verifyStoredFactory(factoryRow).project_cwd;
				const fileState = constraintsFileSnapshotState(canonicalCheckout);
				const entries = fileState.snapshot?.entries ?? [];
				const targetEntry = entries.find(e => e.id === constraintId && e.status === "active");
				if (!targetEntry) {
					throw new Error(`Constraint ${JSON.stringify(constraintId)} is not an active constraint in .pi/constraints.json`);
				}
				const firstTarget: ConstraintConfirmationTarget = Object.freeze({
					constraint_id: targetEntry.id,
					action: "retire",
					factory_id: factoryId,
					factory_name: factoryRow.name,
					canonical_checkout: canonicalCheckout,
					text: targetEntry.text,
					normalized_text_digest: digest(normalizeConstraintText(targetEntry.text)),
					constraints_file_digest: fileState.digest,
					provenance: targetEntry.provenance,
					conflicting_ids: [],
					named_conflicts: [],
					active_constraints: entries
						.filter(e => e.status === "active")
						.map(e => ({ id: e.id, text: e.text, provenance: e.provenance, is_named_conflict: false })),
				});
				const decision = await request.confirm(firstTarget);
				if (decision === false || decision === undefined || decision === null) {
					return { retired: false, target: firstTarget };
				}
				if (typeof decision !== "object" || typeof decision.reason !== "string" || !decision.reason.trim()) {
					throw new Error("Retiring a constraint requires a non-empty reason string");
				}
				const reasonText = assertSafeConstraintText(decision.reason.trim(), "retirement reason", 512, false);
				request.assertAuthority?.();
				return withSyncRunLock(constraintLockPath(canonicalCheckout), () => {
					let inTx = false;
					let committedRow: StoredConstraintProposal | undefined;
					try {
						db.exec("BEGIN IMMEDIATE");
						inTx = true;
						assertFactoryMutable(db, factoryId);
						ensureCurrentSchema(db);
						const manager = selectManager(db, factoryId);
						if (!manager || !authorityMatches(manager, requireAuthority(request.authority))) {
							throw new Error("Retiring a constraint requires the current managing session authority");
						}
						request.assertAuthority?.();
						const unreconciled = listProposalRows(db, factoryId).find(p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"));
						if (unreconciled) {
							throw new Error(`Another confirmed constraint (${unreconciled.proposal_id}) has file_sync_state "${unreconciled.file_sync_state}"; reconcile before retiring`);
						}
						const currentFile = constraintsFileSnapshotState(canonicalCheckout);
						if (currentFile.digest !== firstTarget.constraints_file_digest) {
							throw new Error(`Constraints file changed since confirmation prompt (expected ${firstTarget.constraints_file_digest}, found ${currentFile.digest}); inspect again and re-confirm`);
						}
						const liveEntries = currentFile.snapshot?.entries ?? [];
						const liveTarget = liveEntries.find(e => e.id === constraintId && e.status === "active");
						if (!liveTarget || digest(normalizeConstraintText(liveTarget.text)) !== firstTarget.normalized_text_digest) {
							throw new Error(`Constraint ${JSON.stringify(constraintId)} changed or is no longer active`);
						}
						const nowIso = new Date().toISOString();
						const proposalId = `cprop_${randomUUID()}`;
						const actorLabel = manager.pi_session_id ? `${manager.pi_session_id} (${manager.incarnation_id})` : manager.incarnation_id;
						const retiredEntry: LearnedConstraintEntry = {
							...liveTarget,
							status: "retired",
							retirement: {
								retired_at: nowIso,
								retired_by: actorLabel,
								action_ref: `proposal:${proposalId}`,
								reason: reasonText,
							},
						};
						const nextEntries = liveEntries.map(e => e.id === liveTarget.id ? retiredEntry : e);
						const validatedNext = validateConstraintsFile(join(canonicalCheckout, ".pi", "constraints.json"), { version: 1, constraints: nextEntries });
						committedRow = buildProposalRow({
							proposal_id: proposalId,
							factory_id: factoryId,
							reference: `retire-${randomUUID()}`,
							proposal_action: "retire",
							source: "human",
							target_constraint_id: liveTarget.id,
							assigned_constraint_id: null,
							text: liveTarget.text,
							run_id: "",
							attempt_id: "",
							evidence_ref: "",
							note: reasonText,
							conflicting_ids: "[]",
							canonical_checkout: canonicalCheckout,
							outcome: "confirmed",
							duplicate_of: null,
							rejection_reason: null,
							proposed_at: nowIso,
							decided_at: nowIso,
							decided_by: JSON.stringify({ incarnation_id: manager.incarnation_id, pi_session_id: manager.pi_session_id }),
							file_sync_state: "pending_write",
							expected_before_digest: currentFile.digest,
							expected_after_digest: validatedNext.digest,
							committed_entry_json: JSON.stringify(retiredEntry),
							sync_error: null,
							eligibility_json: null,
						});
						insertProposalRow(db, committedRow);
						atCommit?.("before_commit");
						db.exec("COMMIT");
						inTx = false;
						atCommit?.("after_commit");
					} finally {
						if (inTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
					}
					const synced = syncProposalToConstraintsFile(db, committedRow!, true);
					return {
						retired: true,
						target: firstTarget,
						proposal: proposalView(synced),
						constraints_digest: synced.expected_after_digest ?? undefined,
					};
				});
			} finally { db.close(); }
		})();

		if (request.action === "resolve_constraint_conflict") return (async () => {
			if (typeof request.confirm !== "function") {
				throw new Error("Resolving a constraint conflict requires direct human confirmation, not a confirmed flag");
			}
			const factoryId = validateToken(request.factory_id, "factory_id");
			const proposalId = validateToken(request.proposal_id, "proposal_id");
			const authRecord = requireAuthority(request.authority);
			request.assertAuthority?.();
			const db = openWritableDb(path, false);
			if (!db) throw new Error(`Factory not found: ${factoryId}`);
			try {
				if (schemaVersion(db) < 12) throw new Error("Factory storage version cannot hold constraint proposals; resume management to migrate");
				const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
				if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
				const existingManager = selectManager(db, factoryId);
				if (!existingManager || !authorityMatches(existingManager, authRecord)) {
					throw new Error("Resolving a constraint conflict requires the current managing session authority");
				}
				const initialRow = readProposalRow(db, proposalId);
				if (!initialRow || initialRow.factory_id !== factoryId) {
					throw new Error(`Constraint proposal not found: ${proposalId}`);
				}
				if (request.expected_binding) {
					const b = request.expected_binding;
					if (
						b.proposal_id !== initialRow.proposal_id
						|| b.normalized_text_digest !== initialRow.normalized_text_digest
						|| b.factory_id !== initialRow.factory_id
						|| b.canonical_checkout !== initialRow.canonical_checkout
						|| b.action !== initialRow.proposal_action
					) {
						throw new Error(`Conflict resolution binding mismatch for proposal ${proposalId}; inspect again`);
					}
				}
				const computeReapply = (
					row: StoredConstraintProposal,
					currentEntries: LearnedConstraintEntry[],
					actorLabel: string,
					nowIso: string,
				): { entry?: LearnedConstraintEntry; projectedEntries?: LearnedConstraintEntry[]; projectedDigest?: string; error?: string } => {
					try {
						let nextEntry: LearnedConstraintEntry;
						let nextEntries: LearnedConstraintEntry[];
						if (row.proposal_action === "add") {
							const norm = normalizeConstraintText(row.text);
							const dupActive = currentEntries.find(e => e.status === "active" && normalizeConstraintText(e.text) === norm);
							if (dupActive) {
								return { error: `Proposed constraint is now a duplicate of active constraint ${JSON.stringify(dupActive.id)}` };
							}
							const assignedId = row.assigned_constraint_id ?? deriveConstraintId(row.proposal_id, undefined, currentEntries, []);
							if (currentEntries.some(e => e.id.toLowerCase() === assignedId.toLowerCase())) {
								return { error: `Constraint id ${JSON.stringify(assignedId)} already exists in .pi/constraints.json` };
							}
							nextEntry = {
								id: assignedId,
								text: row.text,
								provenance: {
									run_id: row.run_id,
									attempt_id: row.attempt_id,
									evidence_ref: row.evidence_ref,
									...(row.note ? { note: row.note } : {}),
									recorded_at: nowIso,
									recorded_by: actorLabel,
								},
								status: "active",
							};
							nextEntries = [...currentEntries, nextEntry];
						} else {
							const targetEntry = currentEntries.find(e => e.id === row.target_constraint_id && e.status === "active");
							if (!targetEntry) {
								return { error: `Target constraint ${JSON.stringify(row.target_constraint_id)} is no longer active in .pi/constraints.json` };
							}
							nextEntry = {
								...targetEntry,
								status: "retired",
								retirement: {
									retired_at: nowIso,
									retired_by: actorLabel,
									action_ref: `proposal:${row.proposal_id}`,
									reason: row.note ?? `Confirmed retirement of constraint ${targetEntry.id}`,
								},
							};
							nextEntries = currentEntries.map(e => e.id === targetEntry.id ? nextEntry : e);
						}
						const validated = validateConstraintsFile(join(row.canonical_checkout, ".pi", "constraints.json"), { version: 1, constraints: nextEntries });
						return { entry: nextEntry, projectedEntries: validated.entries, projectedDigest: validated.digest };
					} catch (error) {
						return { error: errorMessage(error) };
					}
				};
				const initialFile = constraintsFileSnapshotState(initialRow.canonical_checkout);
				const initialEntries = initialFile.snapshot?.entries ?? [];
				const initialActorLabel = existingManager.pi_session_id ? `${existingManager.pi_session_id} (${existingManager.incarnation_id})` : existingManager.incarnation_id;
				const preview = computeReapply(initialRow, initialEntries, initialActorLabel, new Date().toISOString());
				const provenance: ConstraintProvenance = initialRow.source === "agent"
					? { run_id: initialRow.run_id, attempt_id: initialRow.attempt_id, evidence_ref: initialRow.evidence_ref, ...(initialRow.note ? { note: initialRow.note } : {}) }
					: { ...(initialRow.note ? { note: initialRow.note } : {}) };
				const firstTarget: ConstraintConflictTarget = Object.freeze({
					proposal_id: initialRow.proposal_id,
					action: initialRow.proposal_action,
					factory_id: initialRow.factory_id,
					factory_name: factoryRow.name,
					canonical_checkout: initialRow.canonical_checkout,
					text: initialRow.text,
					normalized_text_digest: initialRow.normalized_text_digest,
					conflict_reason: initialRow.sync_error ?? `Proposal ${proposalId} has constraints file conflict`,
					current_constraints_digest: initialFile.digest,
					current_constraints: initialEntries,
					...(preview.entry ? { intended_entry: preview.entry } : {}),
					...(preview.projectedEntries ? { projected_entries: preview.projectedEntries } : {}),
					...(preview.projectedDigest ? { projected_digest: preview.projectedDigest } : {}),
					...(preview.error ? { reapply_error: preview.error } : {}),
					provenance,
				});
				if (initialRow.outcome === "confirmed" && (initialRow.file_sync_state === "synced" || initialRow.file_sync_state === "abandoned")) {
					return {
						resolved: true,
						replayed: true,
						resolution: initialRow.file_sync_state === "abandoned" ? "abandon" : "reconfirm",
						target: firstTarget,
						proposal: proposalView(initialRow),
						...(initialRow.file_sync_state === "synced" && initialRow.expected_after_digest ? { constraints_digest: initialRow.expected_after_digest } : {}),
					};
				}
				if (initialRow.outcome !== "confirmed" || initialRow.file_sync_state !== "conflict") {
					throw new Error(`Proposal ${proposalId} does not have an unresolved sync conflict`);
				}
				if (request.expected_binding?.current_constraints_digest && request.expected_binding.current_constraints_digest !== initialFile.digest) {
					throw new Error(`Constraints file changed before conflict resolution (expected ${request.expected_binding.current_constraints_digest}, found ${initialFile.digest}); inspect again`);
				}
				// Safe idempotent auto-resolve if the file already has the exact intended entry or expected_after_digest; re-read row under lock so a concurrent abandon wins.
				if (initialFile.digest === initialRow.expected_after_digest || hasExactCommittedEntry(initialFile.snapshot, initialRow)) {
					return withSyncRunLock(constraintLockPath(initialRow.canonical_checkout), () => {
						let autoInTx = false;
						try {
							db.exec("BEGIN IMMEDIATE");
							autoInTx = true;
							assertFactoryMutable(db, factoryId);
							const fresh = readProposalRow(db, proposalId);
							if (!fresh || fresh.factory_id !== factoryId) throw new Error(`Constraint proposal not found: ${proposalId}`);
							if (fresh.outcome === "confirmed" && (fresh.file_sync_state === "synced" || fresh.file_sync_state === "abandoned")) {
								db.exec("ROLLBACK");
								autoInTx = false;
								return {
									resolved: true,
									replayed: true,
									resolution: fresh.file_sync_state === "abandoned" ? "abandon" as const : "reconfirm" as const,
									target: firstTarget,
									proposal: proposalView(fresh),
									...(fresh.file_sync_state === "synced" && fresh.expected_after_digest ? { constraints_digest: fresh.expected_after_digest } : {}),
								};
							}
							if (fresh.outcome !== "confirmed" || fresh.file_sync_state !== "conflict") {
								throw new Error(`Proposal ${proposalId} changed state during conflict resolution`);
							}
							const liveSnap = constraintsFileSnapshotState(fresh.canonical_checkout);
							if (liveSnap.digest === fresh.expected_after_digest || hasExactCommittedEntry(liveSnap.snapshot, fresh)) {
								const actor = { incarnation_id: existingManager.incarnation_id, pi_session_id: existingManager.pi_session_id };
								const synced = buildProposalRow({
									...fresh,
									file_sync_state: "synced",
									sync_error: null,
									resolved_at: new Date().toISOString(),
									resolved_by: JSON.stringify(actor),
								});
								updateProposalRow(db, synced);
								db.exec("COMMIT");
								autoInTx = false;
								return {
									resolved: true,
									replayed: false,
									resolution: "reconfirm" as const,
									auto_resolved: true,
									target: firstTarget,
									proposal: proposalView(synced),
									constraints_digest: liveSnap.digest,
								};
							}
							db.exec("ROLLBACK");
							autoInTx = false;
						} finally {
							if (autoInTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
						}
						throw new Error(`Constraints file changed during auto-resolve check for proposal ${proposalId}; retry conflict resolution`);
					});
				}
				const decision = await request.confirm(firstTarget);
				if (decision === undefined || decision === "cancel") {
					return { resolved: false, replayed: false, target: firstTarget, proposal: proposalView(initialRow) };
				}
				if (typeof decision !== "object" || decision === null || (decision.resolution !== "reconfirm" && decision.resolution !== "abandon")) {
					throw new Error('Conflict resolution decision must specify resolution: "reconfirm" or "abandon"');
				}
				request.assertAuthority?.();
				return withSyncRunLock(constraintLockPath(firstTarget.canonical_checkout), () => {
					let inTx = false;
					let updatedRow: StoredConstraintProposal | undefined;
					let resolvedImmediately = false;
					let immediateDigest: string | undefined;
					let resolvedMeta: { resolved_at: string; resolved_by: string } | undefined;
					try {
						db.exec("BEGIN IMMEDIATE");
						inTx = true;
						assertFactoryMutable(db, factoryId);
						const liveAuth = requireAuthority(request.authority);
						const manager = selectManager(db, factoryId);
						if (!manager || !authorityMatches(manager, liveAuth)) {
							throw new Error("Resolving a constraint conflict requires the current managing session authority");
						}
						request.assertAuthority?.();
						const row = readProposalRow(db, proposalId);
						if (!row || row.factory_id !== factoryId) throw new Error(`Constraint proposal not found: ${proposalId}`);
						if (row.outcome === "confirmed" && (row.file_sync_state === "synced" || row.file_sync_state === "abandoned")) {
							db.exec("ROLLBACK");
							inTx = false;
							return {
								resolved: true,
								replayed: true,
								resolution: row.file_sync_state === "abandoned" ? "abandon" as const : "reconfirm" as const,
								target: firstTarget,
								proposal: proposalView(row),
								...(row.file_sync_state === "synced" && row.expected_after_digest ? { constraints_digest: row.expected_after_digest } : {}),
							};
						}
						if (row.outcome !== "confirmed" || row.file_sync_state !== "conflict") {
							throw new Error(`Proposal ${proposalId} changed state during conflict resolution`);
						}
						const nowIso = new Date().toISOString();
						const actor = { incarnation_id: manager.incarnation_id, pi_session_id: manager.pi_session_id };
						const actorLabel = manager.pi_session_id ? `${manager.pi_session_id} (${manager.incarnation_id})` : manager.incarnation_id;
						if (decision.resolution === "abandon") {
							const reason = typeof decision.reason === "string" && decision.reason.trim()
								? assertSafeConstraintText(decision.reason.trim(), "conflict abandonment reason", 512, false)
								: undefined;
							updatedRow = buildProposalRow({
								...row,
								file_sync_state: "abandoned",
								resolved_at: nowIso,
								resolved_by: JSON.stringify(actor),
								sync_error: reason ? `Conflict abandoned by human: ${reason}` : "Conflict abandoned by human; entry not written",
							});
							updateProposalRow(db, updatedRow);
							atCommit?.("before_commit");
							db.exec("COMMIT");
							inTx = false;
							atCommit?.("after_commit");
							return {
								resolved: true,
								replayed: false,
								resolution: "abandon" as const,
								target: firstTarget,
								proposal: proposalView(updatedRow),
							};
						}
						// Re-confirm against the CURRENT .pi/constraints.json file
						const currentFile = constraintsFileSnapshotState(row.canonical_checkout);
						if (currentFile.digest === row.expected_after_digest || hasExactCommittedEntry(currentFile.snapshot, row)) {
							updatedRow = buildProposalRow({
								...row,
								file_sync_state: "synced",
								sync_error: null,
								resolved_at: nowIso,
								resolved_by: JSON.stringify(actor),
							});
							updateProposalRow(db, updatedRow);
							db.exec("COMMIT");
							inTx = false;
							resolvedImmediately = true;
							immediateDigest = currentFile.digest;
						} else {
							if (currentFile.digest !== firstTarget.current_constraints_digest) {
								throw new Error(`Constraints file changed since conflict prompt (expected ${firstTarget.current_constraints_digest}, found ${currentFile.digest}); inspect again`);
							}
							assertSafeConstraintText(row.text, "proposal text", CONSTRAINTS_MAX_TEXT_BYTES, true);
							if (row.source === "agent") {
								verifyConstraintProposalEligibility(db, factoryId, row.run_id, row.attempt_id, row.evidence_ref, row.eligibility_json);
							}
							const liveEntries = currentFile.snapshot?.entries ?? [];
							const reapplied = computeReapply(row, liveEntries, actorLabel, nowIso);
							if (reapplied.error || !reapplied.entry || !reapplied.projectedDigest) {
								throw new Error(reapplied.error ?? `Cannot re-apply proposal ${proposalId} onto current .pi/constraints.json`);
							}
							resolvedMeta = { resolved_at: nowIso, resolved_by: JSON.stringify(actor) };
							updatedRow = buildProposalRow({
								...row,
								file_sync_state: "pending_write",
								expected_before_digest: currentFile.digest,
								expected_after_digest: reapplied.projectedDigest,
								committed_entry_json: JSON.stringify(reapplied.entry),
								sync_error: null,
							});
							updateProposalRow(db, updatedRow);
							atCommit?.("before_commit");
							db.exec("COMMIT");
							inTx = false;
							atCommit?.("after_commit");
						}
					} finally {
						if (inTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
					}
					if (resolvedImmediately) {
						return {
							resolved: true,
							replayed: false,
							resolution: "reconfirm" as const,
							auto_resolved: true,
							target: firstTarget,
							proposal: proposalView(updatedRow!),
							constraints_digest: immediateDigest,
						};
					}
					const synced = syncProposalToConstraintsFile(db, updatedRow!, true, false, resolvedMeta);
					return {
						resolved: true,
						replayed: false,
						resolution: "reconfirm" as const,
						target: firstTarget,
						proposal: proposalView(synced),
						constraints_digest: synced.expected_after_digest ?? undefined,
					};
				});
			} finally { db.close(); }
		})();

		if (request.action === "submit") {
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
				if (!existingManager) {
					throw unmanagedFactoryError(factoryRow);
				}
				if (!authorityMatches(existingManager, authRecord)) {
					throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}); only the active managing session can submit`);
				}
				const existingStored = db.prepare(
					"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? AND reference = ?",
				).get(factoryId, reference) as StoredInput | undefined;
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
					if (verified.brief !== brief || existingStored.brief_digest !== brief_digest) {
						throw new Error(`Submission conflict for factory "${factoryRow.name}" (${factoryRow.factory_id}): reference "${reference}" already exists with a different brief`);
					}
					db.exec("COMMIT");
					inTx = false;
					return verified;
				}
				if (/^exhaust_[0-9a-f]{64}$/.test(reference)) throw new Error("That submission reference is reserved for a revision escalation response");
				ensureCurrentSchema(db);
				const accepted = admitInput(db, factoryRow, state, reference, { brief, brief_bytes, brief_digest });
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

		if (request.action === "launch" || request.action === "retry_launch") {
			const retry = request.action === "retry_launch";
			return (async (): Promise<LaunchResult> => {
				if (!bootstrap.launchFromDefinition || !bootstrap.prepareFromDefinition) {
					throw new Error("Bootstrap launch service is unavailable");
				}
				const factoryId = validateToken(request.factory_id, "factory_id");
				const retryRequest = retry ? request as RetryLaunch : undefined;
				const expectedHeadId = request.action === "launch" && request.input_id !== undefined ? validateToken(request.input_id, "input_id") : undefined;
				if (retry && (!retryRequest!.confirmed || !retryRequest!.input_id || !retryRequest!.previous_attempt_id)) throw new Error("Retry requires exact input, prior attempt, and human confirmation");
				const authRecord = requireAuthority(request.authority);
				request.assertAuthorityAndTrust?.();
				assertNoSymlinkComponents(path);
				assertNoSymlinkComponents(coordPath);
				if (!databaseExists(path)) throw new Error(`Factory not found: ${factoryId}`);

				// Pre-flight read-only check before contacting Herdr or taking any holds.
				let preflightDefinition: Definition;
				let preflightDefinitionDigest: string;
				let headInput: InputReceipt;
				{
					const { db: ro, hasCoord } = openPreflightConnection(path, coordPath);
					try {
						const { factoryRow, version } = assertFactoryMutable(ro, factoryId);
						if (version === 1) {
							throw unmanagedFactoryError(factoryRow);
						}
						// Damage in an unrelated retained version must not block a head bound to an intact one.
						const catalog = loadFactoryVersionCatalog(ro, version, factoryRow, { strictHistory: false });
						const inputs = ro.prepare(
							"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
						).all(factoryId) as StoredInput[];
						const { state, manager } = verifyEstablishedState(factoryRow, selectState(ro, factoryId), selectManager(ro, factoryId), inputs.length > 0);
						if (!manager) {
							throw unmanagedFactoryError(factoryRow);
						}
						if (!authorityMatches(manager, authRecord)) {
							throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}); only the active managing session can launch`);
						}
						if (isFactoryStopped(ro, factoryId, version)) throw new Error(`Factory "${factoryRow.name}" (${factoryId}) is stopped; explicitly resume it before launching`);
						const verifiedInputs = verifyQueueCompleteness(factoryRow, inputs, state.last_input_position, catalog.currentVersion);
						const coordCheck = inspectCoordContinuityReadOnly(coordPath, hasCoord ? ro : undefined);
						const { attempts, tokenDigests, nonceDigests, checkoutKeys } = version >= 4
							? selectAttemptsWithTokens(ro, factoryId, catalog.currentVersion)
							: { attempts: [], tokenDigests: new Map<string, string | null>(), nonceDigests: new Map<string, string | null>(), checkoutKeys: new Map<string, string>() };
						const factoryHold = version >= 4 ? selectFactoryHold(ro, factoryId) : undefined;
						// Retry is permitted only for the exact attempt whose durable takeover reconciliation fenced release.
						let retryProofValid = false;
						if (retryRequest) {
							const priorRaw = ro.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE attempt_id = ?`).get(retryRequest.previous_attempt_id) as StoredAttempt | undefined;
							if (!priorRaw) throw new Error(`Retry prior attempt ${retryRequest.previous_attempt_id} is missing`);
							const prior = verifyAttemptRow(priorRaw);
							const retryInput = verifiedInputs.find(item => item.input_id === retryRequest.input_id);
							if (prior.state !== "proven_not_released" || prior.release_authorized || prior.input_id !== retryRequest.input_id || prior.factory_id !== factoryId || !retryInput || retryInput.bound_version !== prior.bound_version || retryInput.disposition !== "launching" || verifiedInputs.some(item => QUEUED_DISPOSITIONS.has(item.disposition) && item.queue_position < retryInput.queue_position)) throw new Error("Retry requires exact, durably proven non-release attempt and its unchanged FIFO input");
							const oldFactoryHold = selectFactoryHold(ro, factoryId);
							const oldCheckoutHold = selectCheckoutHold(ro, prior.canonical_checkout);
							if (!oldFactoryHold || oldFactoryHold.attempt_id !== prior.attempt_id || oldFactoryHold.input_id !== prior.input_id || oldFactoryHold.request_id !== prior.request_id || oldFactoryHold.task_id !== prior.task_id || oldFactoryHold.state !== "failed_before_release" || !oldCheckoutHold || oldCheckoutHold.attempt_id !== prior.attempt_id || oldCheckoutHold.input_id !== prior.input_id || oldCheckoutHold.request_id !== prior.request_id || oldCheckoutHold.task_id !== prior.task_id || oldCheckoutHold.factory_id !== factoryId || oldCheckoutHold.factory_db_path !== realpathSync(path) || oldCheckoutHold.canonical_checkout !== prior.canonical_checkout || oldCheckoutHold.checkout_key !== priorRaw.checkout_key || oldCheckoutHold.state !== "failed_before_release") throw new Error("Retry refused: exact durable holds for the proven prior attempt are missing or contradictory");
							verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryRow.name, realpathSync(path), realpathSync(coordPath), bootstrap);
							retryProofValid = true;
						}
						// Launch consumes FIFO head; retry consumes the exact original input/version without changing FIFO position.
						const head = retryRequest ? verifiedInputs.find(item => item.input_id === retryRequest.input_id) : firstWaitingInput(verifiedInputs, attempts);
						if (expectedHeadId !== undefined && head?.input_id !== expectedHeadId) throw new Error(`FIFO head changed before launch (expected ${expectedHeadId}, found ${head?.input_id ?? "none"})`);
						const headBound = head ? resolveBoundVersion(catalog, factoryRow, head.bound_version) : undefined;
						if (headBound?.error) throw new Error(headBound.error);
						const targetDefinition = headBound?.definition ?? catalog.currentDefinition;
						const checkoutIdentity = resolveCheckoutIdentity(targetDefinition.project_cwd);
						if (checkoutIdentity.canonical_checkout !== targetDefinition.project_cwd) {
							throw new Error(`Canonical checkout mismatch: retained ${targetDefinition.project_cwd} now resolves to ${checkoutIdentity.canonical_checkout}`);
						}
						const canonicalCheckout = checkoutIdentity.canonical_checkout;
						const canonicalFactoryDb = realpathSync(path);
						const coordEv = collectCheckoutEvidence(ro, {
							coordVersion: coordCheck.coordVersion,
							retainedCheckout: canonicalCheckout,
							liveCheckout: canonicalCheckout,
							liveCheckoutKey: checkoutIdentity.checkout_key,
							attemptCheckoutKeys: attemptCheckoutKeysFor(attempts, checkoutKeys, canonicalCheckout),
							factoryId,
							factoryDbPath: canonicalFactoryDb,
						});
						const inspected = inspectLaunchEvidence({
							factory: factoryRow,
							factoryDbPath: canonicalFactoryDb,
							coordDbPath: existsSync(coordPath) ? realpathSync(coordPath) : coordPath,
							definition: targetDefinition,
							currentVersion: catalog.currentVersion,
							definitionsByVersion: catalog.definitionsByVersion,
							versionErrors: catalog.versionErrors,
							managed: true,
							inputs: verifiedInputs,
							attempts,
							attemptTokenDigests: tokenDigests,
							attemptNonceDigests: nonceDigests,
							attemptCheckoutKeys: checkoutKeys,
							factoryHold,
							checkoutHold: coordEv.checkoutHold,
							checkoutHoldConflictError: coordEv.checkoutHoldConflictError,
							checkoutManagedRuns: coordEv.checkoutManagedRuns,
							factoryCheckoutHolds: coordEv.factoryCheckoutHolds,
							managedRuns: coordEv.managedRuns,
							coordContinuityError: coordCheck.error,
							bootstrap,
						});
						if (version >= 12) {
							const pendingConstraintWrite = listProposalRows(ro, factoryId).find(
								p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"),
							);
							if (pendingConstraintWrite) {
								throw new Error(
									pendingConstraintWrite.sync_error
										?? `Confirmed constraint ${pendingConstraintWrite.proposal_id} has pending durable write (${pendingConstraintWrite.file_sync_state}); reconcile via /factory resume ${factoryId} before launching`,
								);
							}
						}
						if (retryProofValid && inspected.uncertainty.length > 0) {
							throw new Error(`Retry refused because prior evidence is missing or contradictory: ${inspected.uncertainty.join("; ")}`);
						}
						if (!inspected.head_status.eligible && !retryProofValid) {
							throw new Error(inspected.head_status.reason ?? "FIFO head is not eligible to launch");
						}
						request.assertAuthorityAndTrust?.(canonicalCheckout);
						headInput = head!;
						preflightDefinition = headBound!.definition!;
						preflightDefinitionDigest = headBound!.raw!.digest;
					} finally {
						ro.close();
					}
				}

				let committedAttemptId: string | undefined;
				let committedRequestId: string | undefined;
				let committedTaskId: string | undefined;
				let committedFactoryDbPath: string | undefined;
				let committedCoordDbPath: string | undefined;
				let committedCheckout: string | undefined;
				let committedCheckoutKey: string | undefined;
				let committedBoundVersion: string | undefined;

				const manifest = await bootstrap.launchFromDefinition({
					definition: preflightDefinition,
					submittedBrief: headInput.brief,
					signal: request.signal,
					reserveAttempt: (_workspaceId, candidateTaskId) => {
						const liveAuth = requireAuthority(request.authority);
						request.assertAuthorityAndTrust?.(realpathSync(preflightDefinition.project_cwd));
						const db = openWritableWithCoord(path, coordPath, true);
						let inTx = false;
						try {
							db.exec("BEGIN IMMEDIATE");
							inTx = true;
							const { factoryRow, version: priorVersion } = assertFactoryMutable(db, factoryId);
							if (priorVersion === 1) {
								throw unmanagedFactoryError(factoryRow);
							}
							ensureCurrentSchema(db);
							const inputs = db.prepare(
								"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
							).all(factoryId) as StoredInput[];
							const { state, manager } = verifyEstablishedState(factoryRow, selectState(db, factoryId), selectManager(db, factoryId), inputs.length > 0);
							if (!manager) {
								throw unmanagedFactoryError(factoryRow);
							}
							if (!authorityMatches(manager, liveAuth)) {
								throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}); only the active managing session can launch`);
							}
							if (isFactoryStopped(db, factoryId)) throw new Error(`Factory "${factoryRow.name}" (${factoryId}) is stopped; launch start was fenced`);
							const catalog = loadFactoryVersionCatalog(db, 7, factoryRow, { strictHistory: false });
							const verifiedInputs = verifyQueueCompleteness(factoryRow, inputs, state.last_input_position, catalog.currentVersion);
							const { attempts: existingAttempts, tokenDigests: existingTokenDigests, nonceDigests: existingNonceDigests, checkoutKeys: existingCheckoutKeys } = selectAttemptsWithTokens(db, factoryId, catalog.currentVersion);
							// Re-resolve the normal FIFO head or exact retry input inside the reservation transaction.
							const reserveHead = retryRequest ? verifiedInputs.find(item => item.input_id === retryRequest.input_id) : firstWaitingInput(verifiedInputs, existingAttempts);
							if (!reserveHead || reserveHead.input_id !== headInput.input_id) {
								throw new Error(`FIFO head changed before reservation (${reserveHead?.input_id} !== ${headInput.input_id})`);
							}
							const reserveBound = resolveBoundVersion(catalog, factoryRow, reserveHead.bound_version);
							if (!reserveBound.definition || !reserveBound.raw) throw new Error(reserveBound.error);
							if (reserveBound.raw.digest !== preflightDefinitionDigest) {
								throw new Error(`Bound version ${reserveHead.bound_version} changed between launch preflight and reservation`);
							}
							const def = reserveBound.definition;
							const checkoutIdentity = resolveCheckoutIdentity(def.project_cwd);
							const canonicalCheckout = checkoutIdentity.canonical_checkout;
							const checkoutKey = checkoutIdentity.checkout_key;
							if (canonicalCheckout !== def.project_cwd) {
								throw new Error(`Canonical checkout mismatch: retained ${def.project_cwd} now resolves to ${canonicalCheckout}`);
							}
							const canonicalFactoryDb = realpathSync(path);
							const coordInit = ensureCoordSchema(db, coordPath);
							const canonicalCoordDb = realpathSync(coordPath);
							const existingFactoryHold = selectFactoryHold(db, factoryId);
							const coordEv = collectCheckoutEvidence(db, {
								coordVersion: 2,
								retainedCheckout: canonicalCheckout,
								liveCheckout: canonicalCheckout,
								liveCheckoutKey: checkoutKey,
								attemptCheckoutKeys: attemptCheckoutKeysFor(existingAttempts, existingCheckoutKeys, canonicalCheckout),
								factoryId,
								factoryDbPath: canonicalFactoryDb,
							});
							const inspected = inspectLaunchEvidence({
								factory: factoryRow,
								factoryDbPath: canonicalFactoryDb,
								coordDbPath: canonicalCoordDb,
								definition: def,
								currentVersion: catalog.currentVersion,
								definitionsByVersion: catalog.definitionsByVersion,
								versionErrors: catalog.versionErrors,
								managed: true,
								inputs: verifiedInputs,
								attempts: existingAttempts,
								attemptTokenDigests: existingTokenDigests,
								attemptNonceDigests: existingNonceDigests,
								attemptCheckoutKeys: existingCheckoutKeys,
								factoryHold: existingFactoryHold,
								checkoutHold: coordEv.checkoutHold,
								checkoutHoldConflictError: coordEv.checkoutHoldConflictError,
								checkoutManagedRuns: coordEv.checkoutManagedRuns,
								factoryCheckoutHolds: coordEv.factoryCheckoutHolds,
								managedRuns: coordEv.managedRuns,
								skipCrossRootProofCheck: true,
								bootstrap,
							});
							const pendingConstraintWrite = listProposalRows(db, factoryId).find(
								p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"),
							);
							if (pendingConstraintWrite) {
								throw new Error(
									pendingConstraintWrite.sync_error
										?? `Confirmed constraint ${pendingConstraintWrite.proposal_id} has pending durable write (${pendingConstraintWrite.file_sync_state}); reconcile before launching`,
								);
							}
							let retryReservationValid = false;
							if (retryRequest) {
								const priorRaw = db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE attempt_id = ?`).get(retryRequest.previous_attempt_id) as StoredAttempt | undefined;
								if (!priorRaw) throw new Error("Retry prior attempt disappeared before reservation");
								const prior = verifyAttemptRow(priorRaw);
								const oldF = selectFactoryHold(db, factoryId);
								const oldC = selectCheckoutHold(db, prior.canonical_checkout);
								if (prior.state !== "proven_not_released" || prior.release_authorized || prior.input_id !== retryRequest.input_id || prior.factory_id !== factoryId || prior.bound_version !== reserveHead.bound_version || prior.request_id !== oldF?.request_id || prior.request_id !== oldC?.request_id || prior.task_id !== oldF?.task_id || prior.task_id !== oldC?.task_id || prior.attempt_id !== oldF?.attempt_id || prior.attempt_id !== oldC?.attempt_id || oldF.input_id !== prior.input_id || oldF.state !== "failed_before_release" || oldC.input_id !== prior.input_id || oldC.state !== "failed_before_release" || oldC.factory_id !== factoryId || oldC.factory_db_path !== realpathSync(path) || oldC.canonical_checkout !== prior.canonical_checkout || oldC.checkout_key !== priorRaw.checkout_key || reserveHead.disposition !== "launching" || verifiedInputs.some(item => QUEUED_DISPOSITIONS.has(item.disposition) && item.queue_position < reserveHead.queue_position)) throw new Error("Retry proof, FIFO position, or held identities changed before reservation");
								verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryRow.name, realpathSync(path), realpathSync(coordPath), bootstrap);
								retryReservationValid = true;
							}
							if (retryReservationValid && inspected.uncertainty.length > 0) {
								throw new Error(`Retry refused because prior evidence changed or is contradictory: ${inspected.uncertainty.join("; ")}`);
							}
							if (!inspected.head_status.eligible && !retryReservationValid) {
								throw new Error(inspected.head_status.reason ?? "FIFO head is not eligible to launch");
							}
							const headRow = inputs.find(row => row.input_id === reserveHead!.input_id)!;
							if (headRow.input_id !== headInput.input_id) {
								throw new Error(`FIFO head changed before reservation (${headRow.input_id} !== ${headInput.input_id})`);
							}
							const attemptId = `att-${randomUUID()}`;
							const requestId = generateFactoryRequestId(factoryId, attemptId);
							const taskId = candidateTaskId;
							const nowIso = new Date().toISOString();

							const updatedInput = buildInputRow({
								input_id: headRow.input_id,
								factory_id: headRow.factory_id,
								reference: headRow.reference,
								queue_position: headRow.queue_position,
								bound_version: headRow.bound_version,
								disposition: "launching",
								brief: headRow.brief,
								brief_bytes: headRow.brief_bytes,
								brief_digest: headRow.brief_digest,
								accepted_at: headRow.accepted_at,
							});
							db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(
								updatedInput.disposition,
								updatedInput.record_digest,
								updatedInput.input_id,
							);

							const attemptRow = buildAttemptRow({
								attempt_id: attemptId,
								factory_id: factoryId,
								input_id: headRow.input_id,
								bound_version: headRow.bound_version,
								request_id: requestId,
								task_id: taskId,
								canonical_checkout: canonicalCheckout,
								checkout_key: checkoutKey,
								state: "reserved",
								release_authorized: 0,
								release_authorized_at: null,
								release_token_digest: null,
								release_nonce_digest: null,
								error: null,
								created_at: nowIso,
								updated_at: nowIso,
							});
							db.prepare(
								`INSERT INTO factory_attempts (attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest)
								VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							).run(
								attemptRow.attempt_id, attemptRow.factory_id, attemptRow.input_id, attemptRow.bound_version,
								attemptRow.request_id, attemptRow.task_id, attemptRow.canonical_checkout, attemptRow.checkout_key, attemptRow.state,
								attemptRow.release_authorized, attemptRow.release_authorized_at, attemptRow.release_token_digest, attemptRow.release_nonce_digest,
								attemptRow.error, attemptRow.created_at, attemptRow.updated_at, attemptRow.record_digest,
							);

							const fHoldRow = buildFactoryHoldRow({
								factory_id: factoryId,
								attempt_id: attemptId,
								input_id: headRow.input_id,
								request_id: requestId,
								task_id: taskId,
								state: "reserved",
								held_at: nowIso,
								updated_at: nowIso,
							});
							db.prepare(
								`INSERT INTO factory_holds (factory_id, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest)
								VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
								ON CONFLICT(factory_id) DO UPDATE SET attempt_id=excluded.attempt_id, input_id=excluded.input_id, request_id=excluded.request_id, task_id=excluded.task_id, state=excluded.state, held_at=excluded.held_at, updated_at=excluded.updated_at, record_digest=excluded.record_digest`,
							).run(
								fHoldRow.factory_id, fHoldRow.attempt_id, fHoldRow.input_id, fHoldRow.request_id,
								fHoldRow.task_id, fHoldRow.state, fHoldRow.held_at, fHoldRow.updated_at, fHoldRow.record_digest,
							);

							const cHoldRow = buildCheckoutHoldRow({
								canonical_checkout: canonicalCheckout,
								checkout_key: checkoutKey,
								factory_id: factoryId,
								factory_name: factoryRow.name,
								factory_db_path: canonicalFactoryDb,
								attempt_id: attemptId,
								input_id: headRow.input_id,
								request_id: requestId,
								task_id: taskId,
								state: "reserved",
								held_at: nowIso,
								updated_at: nowIso,
							});
							db.prepare(
								`INSERT INTO coord.checkout_holds (canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest)
								VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
								ON CONFLICT(canonical_checkout) DO UPDATE SET checkout_key=excluded.checkout_key, factory_id=excluded.factory_id, factory_name=excluded.factory_name, factory_db_path=excluded.factory_db_path, attempt_id=excluded.attempt_id, input_id=excluded.input_id, request_id=excluded.request_id, task_id=excluded.task_id, state=excluded.state, held_at=excluded.held_at, updated_at=excluded.updated_at, record_digest=excluded.record_digest`,
							).run(
								cHoldRow.canonical_checkout, cHoldRow.checkout_key, cHoldRow.factory_id, cHoldRow.factory_name, cHoldRow.factory_db_path,
								cHoldRow.attempt_id, cHoldRow.input_id, cHoldRow.request_id, cHoldRow.task_id,
								cHoldRow.state, cHoldRow.held_at, cHoldRow.updated_at, cHoldRow.record_digest,
							);

							const mRunRow = buildManagedRunRow({
								task_id: taskId,
								request_id_digest: digest(requestId),
								factory_id: factoryId,
								factory_name: factoryRow.name,
								factory_db_path: canonicalFactoryDb,
								input_id: headRow.input_id,
								attempt_id: attemptId,
								canonical_checkout: canonicalCheckout,
								checkout_key: checkoutKey,
								created_at: nowIso,
							});
							db.prepare(
								`INSERT INTO coord.managed_runs (task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest)
								VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							).run(
								mRunRow.task_id, mRunRow.request_id_digest, mRunRow.factory_id, mRunRow.factory_name,
								mRunRow.factory_db_path, mRunRow.input_id, mRunRow.attempt_id, mRunRow.canonical_checkout, mRunRow.checkout_key,
								mRunRow.created_at, mRunRow.record_digest,
							);

							const commitAuth = requireAuthority(request.authority);
							if (!authorityMatches(manager, commitAuth)) {
								throw new Error(`Management authority mismatch at reservation commit for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
							}
							request.assertAuthorityAndTrust?.(canonicalCheckout);
							const commitCheckoutIdentity = resolveCheckoutIdentity(def.project_cwd);
							if (commitCheckoutIdentity.canonical_checkout !== canonicalCheckout || commitCheckoutIdentity.checkout_key !== checkoutKey) {
								throw new Error(`Checkout physical identity changed before reservation commit for "${factoryRow.name}" (${factoryRow.factory_id})`);
							}
							const factory_managed: FactoryManagedInfo = {
								version: 1,
								factory_id: factoryId,
								factory_name: factoryRow.name,
								input_id: headRow.input_id,
								attempt_id: attemptId,
								request_id: requestId,
								bound_version: headRow.bound_version,
								canonical_checkout: canonicalCheckout,
								checkout_key: checkoutKey,
								state_db_path: canonicalFactoryDb,
								coord_db_path: canonicalCoordDb,
							};
							if (!bootstrap.store) throw new Error("Authoritative Bootstrap index is unavailable at reservation");
							reserveFactoryRunIndex(db, taskId, factory_managed, bootstrap.store.indexRoot);
							atLaunchCommit?.("reserve_before_commit");
							try {
								db.exec("COMMIT");
								inTx = false;
								if (coordInit.newlyInitialized) {
									writeAnchorFile(coordPath, { ...coordInit.anchor, state: "committed" });
								}
								atLaunchCommit?.("reserve_after_commit");
							} catch (error) {
								throw new Error(`Launch reservation outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}); inspect with /factory inspect ${factoryRow.factory_id}: ${error}`);
							}

							committedAttemptId = attemptId;
							committedRequestId = requestId;
							committedTaskId = taskId;
							committedFactoryDbPath = canonicalFactoryDb;
							committedCoordDbPath = canonicalCoordDb;
							committedCheckout = canonicalCheckout;
							committedCheckoutKey = checkoutKey;
							committedBoundVersion = headRow.bound_version;
							return { request_id: requestId, task_id: taskId, factory_managed };
						} finally {
							if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
							db.close();
						}
					},
					beforeRelease: (manifest, markReleaseCommitted) => {
						// Synchronous authority + trust + hold + run identity fence with zero async gap before committing release_authorized = 1.
						const liveAuth = requireAuthority(request.authority);
						request.assertAuthorityAndTrust?.(committedCheckout);
						if (!committedAttemptId || !committedRequestId || !committedTaskId || !committedCheckout || !committedCheckoutKey || !committedFactoryDbPath || !committedCoordDbPath || !committedBoundVersion) {
							throw new Error("Missing committed launch reservation at release gate");
						}
						if (manifest.task_id !== committedTaskId) {
							throw new Error(`Task ID mismatch at release gate (${manifest.task_id} !== ${committedTaskId})`);
						}
						const liveCheckoutIdentity = resolveCheckoutIdentity(committedCheckout);
						if (manifest.project_cwd !== committedCheckout || liveCheckoutIdentity.canonical_checkout !== committedCheckout) {
							throw new Error("Canonical checkout mismatch at release gate");
						}
						if (liveCheckoutIdentity.checkout_key !== committedCheckoutKey) {
							throw new Error(`Checkout physical identity mismatch at release gate (${liveCheckoutIdentity.checkout_key} !== ${committedCheckoutKey})`);
						}
						if (realpathSync(path) !== committedFactoryDbPath || realpathSync(coordPath) !== committedCoordDbPath) {
							throw new Error("Factory database path mismatch at release gate");
						}
						if (typeof manifest.token !== "string" || !manifest.token.trim() || manifest.token.includes("\0")) {
							throw new Error("Missing or invalid launch token at release gate");
						}
						if (!manifest.factory_managed) {
							throw new Error("Manifest is missing factory_managed metadata at release gate");
						}
						const manifestMeta = parseNormalizedFactoryManagedInfo(manifest.factory_managed, "manifest.factory_managed");
						const expectedManaged: FactoryManagedInfo = {
							version: 1,
							factory_id: factoryId,
							factory_name: manifestMeta.factory_name,
							input_id: headInput.input_id,
							attempt_id: committedAttemptId,
							request_id: committedRequestId,
							bound_version: committedBoundVersion,
							canonical_checkout: committedCheckout,
							checkout_key: committedCheckoutKey,
							state_db_path: committedFactoryDbPath,
							coord_db_path: committedCoordDbPath,
						};
						const manifestMismatch = metadataMismatch(expectedManaged, manifestMeta, "manifest");
						if (manifestMismatch) {
							throw new Error(manifestMismatch);
						}
						const verifyLocalRunEvidenceFence = (expectedFactoryName?: string): FactoryManagedInfo => {
							assertNoSymlinkComponents(manifest.session_dir);
							if (manifest.session_dir !== join(committedCheckout, ".pi", "agent-sessions", committedTaskId)) {
								throw new Error("Session directory mismatch at release gate");
							}
							const sidecarPath = factoryRunPath(manifest.session_dir);
							const diskManifestPath = join(manifest.session_dir, "manifest.json");
							const releasePath = join(manifest.session_dir, "release.json");
							if (pathEntryExists(releasePath)) {
								throw new Error(`Unexpected release.json entry already exists before release authorization for run ${committedTaskId}`);
							}
							const diskManifest = readAndValidateManagedManifest({
								manifestPath: diskManifestPath,
								taskId: committedTaskId,
								expectedToken: manifest.token,
								expectedSessionDir: manifest.session_dir,
								expectedMeta: expectedManaged,
								sourceLabel: "run manifest.json",
							});
							const diskMeta = parseNormalizedFactoryManagedInfo(diskManifest.factory_managed, "run manifest.json");
							if (!pathEntryExists(sidecarPath)) {
								throw new ManagedManifestContradictionError("Missing required factory run metadata files at release gate");
							}
							const sidecarRaw = readRegularJsonNoSymlink<Record<string, unknown>>(sidecarPath, "factory-run.json");
							const sidecarMeta = parseNormalizedFactoryManagedInfo(sidecarRaw, "factory-run.json");
							if (sidecarRaw.task_id !== undefined && sidecarRaw.task_id !== committedTaskId) {
								throw new Error("factory-run.json task_id mismatch at release gate");
							}
							const sidecarMismatch = metadataMismatch(expectedManaged, sidecarMeta, "factory-run.json");
							if (sidecarMismatch) {
								throw new Error(sidecarMismatch);
							}
							if (expectedFactoryName !== undefined && (sidecarMeta.factory_name !== expectedFactoryName || diskMeta.factory_name !== expectedFactoryName)) {
								throw new Error("Factory name mismatch in run metadata at release gate");
							}
							return sidecarMeta;
						};
						const initialSidecarMeta = verifyLocalRunEvidenceFence();
						const db = openWritableWithCoord(path, coordPath);
						let inTx = false;
						try {
							db.exec("BEGIN IMMEDIATE");
							inTx = true;
							const releaseSchema = assertLaunchStorageSchema(db, "release gate");
							verifyCoordSchemaForRelease(db, coordPath);
							const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
							if (!factoryRow) throw new Error(`Factory not found at release gate: ${factoryId}`);
							verifyStoredFactory(factoryRow);
							assertFactoryNotDeleted(db, factoryRow, releaseSchema);
							verifyBoundVersionAtGate(db, releaseSchema, factoryRow, committedBoundVersion, committedCheckout, "release gate");
							if (manifestMeta.factory_name !== factoryRow.name || initialSidecarMeta.factory_name !== factoryRow.name) {
								throw new Error("Factory name mismatch in run metadata at release gate");
							}
							const { manager } = verifyEstablishedState(factoryRow, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
							if (!manager || !authorityMatches(manager, liveAuth)) {
								throw new Error(`Management authority mismatch at release gate for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
							}
							const attemptRow = db.prepare(
								`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
									release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
								FROM factory_attempts WHERE attempt_id = ?`,
							).get(committedAttemptId) as StoredAttempt | undefined;
							if (!attemptRow) throw new Error(`Attempt ${committedAttemptId} missing at release gate`);
							verifyAttemptRow(attemptRow);
							if (
								attemptRow.factory_id !== factoryId
								|| attemptRow.input_id !== headInput.input_id
								|| attemptRow.bound_version !== committedBoundVersion
								|| attemptRow.request_id !== committedRequestId
								|| attemptRow.task_id !== committedTaskId
								|| attemptRow.canonical_checkout !== committedCheckout
								|| attemptRow.checkout_key !== committedCheckoutKey
								|| attemptRow.state !== "reserved"
								|| attemptRow.release_authorized !== 0
								|| attemptRow.release_token_digest !== null
								|| attemptRow.release_nonce_digest !== null
							) {
								throw new Error(`Attempt ${committedAttemptId} state or identity is not eligible for release (${attemptRow.state})`);
							}
							const fHold = selectFactoryHold(db, factoryId);
							const cHold = selectCheckoutHold(db, committedCheckout);
							const mRun = selectManagedRunByTaskId(db, committedTaskId);
							const checkoutRuns = selectManagedRunsForCheckout(db, committedCheckout);
							if (
								!fHold
								|| fHold.attempt_id !== committedAttemptId
								|| fHold.input_id !== headInput.input_id
								|| fHold.request_id !== committedRequestId
								|| fHold.task_id !== committedTaskId
								|| fHold.state !== "reserved"
								|| !cHold
								|| cHold.canonical_checkout !== committedCheckout
								|| cHold.checkout_key !== committedCheckoutKey
								|| cHold.factory_id !== factoryId
								|| cHold.factory_name !== factoryRow.name
								|| cHold.factory_db_path !== committedFactoryDbPath
								|| cHold.attempt_id !== committedAttemptId
								|| cHold.input_id !== headInput.input_id
								|| cHold.request_id !== committedRequestId
								|| cHold.task_id !== committedTaskId
								|| cHold.state !== "reserved"
							) {
								throw new Error(`Hold mismatch at release gate for attempt ${committedAttemptId}`);
							}
							const historicalRows = retryRequest ? db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE input_id = ? AND attempt_id <> ? ORDER BY created_at, rowid`).all(headInput.input_id, committedAttemptId) as StoredAttempt[] : [];
							const isReleaseGateSupersededRun = (run: StoredManagedRun): boolean =>
								run.factory_id === factoryId && run.factory_db_path === committedFactoryDbPath
									? verifyTerminallySupersededRunRowInDb(db, run, factoryRow.name, committedFactoryDbPath!, committedCoordDbPath!, bootstrap)
									: verifyCrossRootTerminallySupersededRun(run, committedCoordDbPath!, bootstrap);
							let historicalRunsValid = !retryRequest
								? checkoutRuns.some(run => run.task_id === committedTaskId)
									&& checkoutRuns.every(run => run.task_id === committedTaskId || isReleaseGateSupersededRun(run))
								: false;
							if (retryRequest && historicalRows.length >= 1 && checkoutRuns.length >= historicalRows.length + 1) {
								try {
									for (const historical of historicalRows) {
										const valid = validateAttemptRow(historical);
										if (valid.factory_id !== factoryId || valid.bound_version !== committedBoundVersion || valid.canonical_checkout !== committedCheckout || valid.checkout_key !== committedCheckoutKey) throw new Error("Historical attempt identity does not match retry target");
										verifyHistoricalNonReleaseRun(valid, factoryId, factoryRow.name, committedFactoryDbPath!, committedCoordDbPath!, bootstrap);
										const historicalRun = checkoutRuns.find(run => run.attempt_id === valid.attempt_id);
										if (!historicalRun || historicalRun.task_id !== valid.task_id || historicalRun.input_id !== valid.input_id || historicalRun.request_id_digest !== digest(valid.request_id)) throw new Error("Historical attempt has no exact managed-run association");
									}
									historicalRunsValid = historicalRows.some(row => row.attempt_id === retryRequest.previous_attempt_id)
										&& checkoutRuns.every(run =>
											run.task_id === committedTaskId
											|| historicalRows.some(row => row.task_id === run.task_id)
											|| isReleaseGateSupersededRun(run),
										);
								} catch { historicalRunsValid = false; }
							}
							if (
								!mRun
								|| !historicalRunsValid
								|| mRun.task_id !== committedTaskId
								|| mRun.request_id_digest !== digest(committedRequestId)
								|| mRun.factory_id !== factoryId
								|| mRun.factory_name !== factoryRow.name
								|| mRun.factory_db_path !== committedFactoryDbPath
								|| mRun.input_id !== headInput.input_id
								|| mRun.attempt_id !== committedAttemptId
								|| mRun.canonical_checkout !== committedCheckout
								|| mRun.checkout_key !== committedCheckoutKey
							) {
								throw new Error(`Managed run association missing or mismatched at release gate for run ${committedTaskId}`);
							}
							const inputRow = db.prepare(
								"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?",
							).get(headInput.input_id) as StoredInput | undefined;
							if (!inputRow) throw new Error(`Input ${headInput.input_id} missing at release gate`);
							verifyInputRow(inputRow);
							if (inputRow.factory_id !== factoryId || inputRow.bound_version !== committedBoundVersion || inputRow.disposition !== "launching") {
								throw new Error(`Input ${headInput.input_id} state is not eligible for release (${inputRow.disposition})`);
							}

							const nowIso = new Date().toISOString();
							const tokenDigest = digest(manifest.token);
							const releaseNonce = randomUUID();
							const releaseNonceDigest = digest(releaseNonce);
							const nextAttempt = buildAttemptRow({
								attempt_id: attemptRow.attempt_id,
								factory_id: attemptRow.factory_id,
								input_id: attemptRow.input_id,
								bound_version: attemptRow.bound_version,
								request_id: attemptRow.request_id,
								task_id: attemptRow.task_id,
								canonical_checkout: attemptRow.canonical_checkout,
								checkout_key: attemptRow.checkout_key,
								state: "released",
								release_authorized: 1,
								release_authorized_at: nowIso,
								release_token_digest: tokenDigest,
								release_nonce_digest: releaseNonceDigest,
								error: null,
								created_at: attemptRow.created_at,
								updated_at: nowIso,
							});
							db.prepare(
								"UPDATE factory_attempts SET state = ?, release_authorized = ?, release_authorized_at = ?, release_token_digest = ?, release_nonce_digest = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ?",
							).run(
								nextAttempt.state,
								nextAttempt.release_authorized,
								nextAttempt.release_authorized_at,
								nextAttempt.release_token_digest,
								nextAttempt.release_nonce_digest,
								nextAttempt.updated_at,
								nextAttempt.record_digest,
								nextAttempt.attempt_id,
							);

							const nextInput = buildInputRow({
								input_id: inputRow.input_id,
								factory_id: inputRow.factory_id,
								reference: inputRow.reference,
								queue_position: inputRow.queue_position,
								bound_version: inputRow.bound_version,
								disposition: "running",
								brief: inputRow.brief,
								brief_bytes: inputRow.brief_bytes,
								brief_digest: inputRow.brief_digest,
								accepted_at: inputRow.accepted_at,
							});
							db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(
								nextInput.disposition,
								nextInput.record_digest,
								nextInput.input_id,
							);

							const nextFHold = buildFactoryHoldRow({
								factory_id: fHold.factory_id,
								attempt_id: fHold.attempt_id,
								input_id: fHold.input_id,
								request_id: fHold.request_id,
								task_id: fHold.task_id,
								state: "released",
								held_at: fHold.held_at,
								updated_at: nowIso,
							});
							db.prepare("UPDATE factory_holds SET state = ?, updated_at = ?, record_digest = ? WHERE factory_id = ?").run(
								nextFHold.state, nextFHold.updated_at, nextFHold.record_digest, nextFHold.factory_id,
							);

							const nextCHold = buildCheckoutHoldRow({
								canonical_checkout: cHold.canonical_checkout,
								checkout_key: cHold.checkout_key,
								factory_id: cHold.factory_id,
								factory_name: cHold.factory_name,
								factory_db_path: cHold.factory_db_path,
								attempt_id: cHold.attempt_id,
								input_id: cHold.input_id,
								request_id: cHold.request_id,
								task_id: cHold.task_id,
								state: "released",
								held_at: cHold.held_at,
								updated_at: nowIso,
							});
							db.prepare("UPDATE coord.checkout_holds SET state = ?, updated_at = ?, record_digest = ? WHERE canonical_checkout = ?").run(
								nextCHold.state, nextCHold.updated_at, nextCHold.record_digest, nextCHold.canonical_checkout,
							);

							const commitAuth = requireAuthority(request.authority);
							if (!authorityMatches(manager, commitAuth)) {
								throw new Error(`Management authority mismatch at release commit for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
							}
							request.assertAuthorityAndTrust?.(committedCheckout);
							const commitCheckoutIdentity = resolveCheckoutIdentity(committedCheckout);
							if (commitCheckoutIdentity.canonical_checkout !== committedCheckout || commitCheckoutIdentity.checkout_key !== committedCheckoutKey) {
								throw new Error(`Checkout physical identity changed before release commit (${commitCheckoutIdentity.checkout_key} !== ${committedCheckoutKey})`);
							}
							atLaunchCommit?.("release_before_commit");
							verifyLocalRunEvidenceFence(factoryRow.name);
							try {
								db.exec("COMMIT");
								inTx = false;
								markReleaseCommitted?.();
								atLaunchCommit?.("release_after_commit");
							} catch (error) {
								markReleaseCommitted?.();
								throw new Error(`Release authorization outcome uncertain for attempt ${committedAttemptId}: ${error}`);
							}

							const postCommitCheckoutIdentity = resolveCheckoutIdentity(committedCheckout);
							if (postCommitCheckoutIdentity.canonical_checkout !== committedCheckout || postCommitCheckoutIdentity.checkout_key !== committedCheckoutKey) {
								throw new Error(`Checkout physical identity changed after release commit (${postCommitCheckoutIdentity.checkout_key} !== ${committedCheckoutKey}); release marker was not published`);
							}
							verifyLocalRunEvidenceFence(factoryRow.name);

							return {
								factory_id: factoryId,
								input_id: headInput.input_id,
								attempt_id: committedAttemptId,
								request_id: committedRequestId,
								bound_version: committedBoundVersion,
								release_authorized_at: nowIso,
								release_nonce: releaseNonce,
							};
						} finally {
							if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
							db.close();
						}
					},
					onBeforeReleaseError: (taskId, errorText) => {
						if (!committedAttemptId) return;
						try {
							const db = openWritableWithCoord(path, coordPath, false);
							let inTx = false;
							try {
								db.exec("BEGIN IMMEDIATE");
								inTx = true;
								assertLaunchStorageSchema(db, "launch failure recording");
								verifyCoordSchemaForRelease(db, coordPath);
								const liveAuthority = requireAuthority(request.authority);
								const failureFactory = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
								if (!failureFactory) throw new Error("Factory disappeared while recording launch failure");
								const { manager: failureManager } = verifyEstablishedState(failureFactory, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
								if (!failureManager || !authorityMatches(failureManager, liveAuthority)) throw new Error("Stale manager cannot record launch failure after takeover");
								const attemptRow = db.prepare(
									`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
										release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
									FROM factory_attempts WHERE attempt_id = ?`,
								).get(committedAttemptId) as StoredAttempt | undefined;
								if (attemptRow) {
									verifyAttemptRow(attemptRow);
									if (attemptRow.release_authorized === 0 && attemptRow.task_id === taskId && (attemptRow.state === "reserved" || attemptRow.state === "failed_before_release")) {
										const nowIso = new Date().toISOString();
										const fHold = selectFactoryHold(db, factoryId);
										const cHold = committedCheckout ? selectCheckoutHold(db, committedCheckout) : undefined;
										const mRun = selectManagedRunByTaskId(db, taskId);
										const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?").get(attemptRow.input_id) as StoredInput | undefined;
										const canonicalDb = realpathSync(path);
										const canonicalCoord = realpathSync(coordPath);
										let nextAttemptState: "failed_before_release" | "proven_not_released" = "failed_before_release";
										let nextAttemptError = errorText;
										if (inputRaw && fHold && cHold && mRun) {
											try {
												const verifiedInput = verifyInputRow(inputRaw);
												if (hasConsistentUnreleasedHoldBinding({
													attempt: attemptRow,
													input: verifiedInput,
													fHold,
													cHold,
													mRun,
													factoryId,
													factoryName: failureFactory.name,
													canonicalDb,
													expectedHoldState: attemptRow.state as "reserved" | "failed_before_release",
												})) {
													const proof = checkSelfSessionPreReleaseNonRelease(attemptRow, factoryId, failureFactory.name, canonicalDb, canonicalCoord, bootstrap);
													if (proof.ok) {
														nextAttemptState = "proven_not_released";
														nextAttemptError = "release permission was never committed";
													}
												}
											} catch { /* fall back to failed_before_release */ }
										}
										const failedAttempt = buildAttemptRow({
											...attemptRow,
											state: nextAttemptState,
											error: nextAttemptError,
											updated_at: nowIso,
										});
										db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ?").run(
											failedAttempt.state, failedAttempt.error, failedAttempt.updated_at, failedAttempt.record_digest, failedAttempt.attempt_id,
										);
										if (fHold && fHold.attempt_id === committedAttemptId) {
											const nextFHold = buildFactoryHoldRow({ ...fHold, state: "failed_before_release", updated_at: nowIso });
											db.prepare("UPDATE factory_holds SET state = ?, updated_at = ?, record_digest = ? WHERE factory_id = ?").run(
												nextFHold.state, nextFHold.updated_at, nextFHold.record_digest, nextFHold.factory_id,
											);
										}
										if (cHold && cHold.attempt_id === committedAttemptId) {
											const nextCHold = buildCheckoutHoldRow({ ...cHold, state: "failed_before_release", updated_at: nowIso });
											db.prepare("UPDATE coord.checkout_holds SET state = ?, updated_at = ?, record_digest = ? WHERE canonical_checkout = ?").run(
												nextCHold.state, nextCHold.updated_at, nextCHold.record_digest, nextCHold.canonical_checkout,
											);
										}
									}
								}
								db.exec("COMMIT");
								inTx = false;
							} finally {
								if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
								db.close();
							}
						} catch {
							// Conservative holds remain even if recording failure text could not commit.
						}
					},
				});
				if (manifest.status === "error") {
					throw new Error(manifest.error ?? "Factory launch failed before release");
				}
				return {
					factory_id: factoryId,
					input_id: headInput.input_id,
					reference: headInput.reference,
					bound_version: committedBoundVersion!,
					attempt_id: committedAttemptId!,
					request_id: committedRequestId!,
					task_id: committedTaskId!,
					release_authorized: true,
					manifest,
				};
			})();
		}

		return runPassiveReadOperation(passiveContext(), request as PassiveReadRequest);
		// Preserves main's pre-existing TDZ ReferenceError in `requests` on an unknown factory ID (see docs/factory-web-viewer.md); do not remove in this refactor.
		const missing = (id = "") => new Error(`Factory not found: ${id}`);
	}
	function passiveContext(): PassiveInspectionContext {
		return {
			path,
			coordPath,
			bootstrap,
			observeReleased: options.observeReleased,
			reconciledRequests,
			verifyConstraintProposalEligibility,
		};
	}
	return Object.assign(operate, {
		/** Read-only discovery for dispatcher tool activation; proposal admission still revalidates all evidence. */
		canProposeConstraint(factoryId: string, runId: string): boolean {
			return canProposeConstraintPassive(passiveContext(), factoryId, runId);
		},
	});
}
