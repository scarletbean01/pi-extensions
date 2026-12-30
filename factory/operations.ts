import { dirname, join, resolve } from "node:path";
import type { ConstraintProposalView } from "../bootstrap/constraint-proposals.ts";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import type { InputDisposition, InputOutcomeKind } from "../bootstrap/factory-records.ts";
import type { RecoveryReport } from "../bootstrap/recovery.ts";
import { errorMessage } from "../bootstrap/session-store.ts";
import type { BootstrapService } from "../bootstrap/lifecycle.ts";
import {
	discardInput,
	MAX_BRIEF_BYTES,
	MAX_QUEUED_INPUTS,
	MAX_REFERENCE_BYTES,
	submitInput,
	validateSubmissionReference,
	type DiscardInput,
	type DiscardTarget,
	type Submit,
} from "./admission.ts";
import {
	createManagerAuthority,
	revokeManagerAuthority,
	type ManagerAuthority,
	type SessionBinding,
} from "./authority.ts";
import {
	canProposeConstraintPassive,
	inspectLaunchEvidence,
	runPassiveReadOperation,
	type PassiveInspectionContext,
	type PassiveReadRequest,
} from "./inspection.ts";
import { launchOrRetryFactory, type Launch, type RetryLaunch } from "./launch.ts";
import {
	addFactory,
	deleteFactory,
	inspectAddManagerConflict,
	listDaemonMembersForTakeover,
	releaseFactory,
	resumeFactory,
	stopFactory,
	takeoverFactory,
	type AddFactory,
	type AddManagerConflict,
	type DaemonMemberListResult,
	type DeleteFactory,
	type ListedDaemonMember,
	type ManagementContext,
	type ReleaseFactory,
	type Resume,
	type StopFactory,
	type Takeover,
} from "./management.ts";
import {
	confirmConstraint,
	proposeConstraint,
	rejectConstraint,
	resolveConstraintConflict,
	retireConstraint,
	type ConfirmConstraint,
	type ProposeConstraint,
	type ProposalsContext,
	type RejectConstraint,
	type ResolveConstraintConflict,
	type RetireConstraint,
} from "./proposals.ts";
import {
	recordInputOutcome,
	type RecordOutcome,
	type RecordOutcomeResult,
} from "./outcomes.ts";
import { publishFactory, updateOrRestoreFactory } from "./publication.ts";
import {
	listFactoryRequests,
	respondOrRedeliverRequest,
	type ListRequests,
	type RedeliverResponse,
	type RequestsContext,
	type RespondRequest,
	type RespondRequestResult,
} from "./requests.ts";
import {
	advanceRun,
	cancelRun,
	clearHold,
	heldReleasedAttempt,
	recoverNodeHold,
	redeliverHandoff,
	settleRun,
	type AdvanceRun,
	type AdvanceRunResult,
	type CancelRun,
	type CancelRunResult,
	type ClearHold,
	type ClearHoldResult,
	type RecoverNodeHold,
	type RecoverNodeHoldResult,
	type RedeliverHandoff,
	type SettleRun,
	type SettleRunResult,
	type SettlementContext,
} from "./settlement.ts";
import {
	assertFactoryStoreNotDeleted,
	assertFactoryStoreNotDeletedIgnoringHotJournal,
	defaultFactoryStorePath,
	formatDeletedFactoryError,
	readFactoryDeletion,
	summarizeNodePolicies,
	validateToken,
	type AddFactoryResult,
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
	type DeleteFactoryResult,
	type DeleteFactoryTarget,
	type ExhaustionConfirmation,
	type Factory,
	type FactoryCancellationTarget,
	type FactoryDeletionInfo,
	type FactoryNodePolicySummary,
	type FactoryOperationsOptions,
	type FactoryRead,
	type FactoryVersionSummary,
	type HeadStatus,
	type Identities,
	type Identity,
	type InputOutcomeView,
	type InputReceipt,
	type Inspect,
	type Inspection,
	type LaunchCommitBoundary,
	type LaunchResult,
	type List,
	type ListProposals,
	type ManagementState,
	type NonReleaseEvidenceReader,
	type PendingRestartView,
	type ProposalsListResult,
	type PublicationTarget,
	type Publish,
	type ReceiptLookup,
	type ReceiptRunView,
	type ReleasedFactoryRun,
	type ReleaseFactoryResult,
	type RequestsListResult,
	type RestartExhaustedInfo,
	type RestartRecordView,
	type Restore,
	type ResumeResult,
	type RetirementDiagnostic,
	type RuntimeAssumptions,
	type Update,
	type UpdateResult,
	type VerifyManager,
	type FactoryBootstrapService,
} from "./storage.ts";

export {
	assertFactoryStoreNotDeleted,
	assertFactoryStoreNotDeletedIgnoringHotJournal,
	createManagerAuthority,
	defaultFactoryStorePath,
	formatDeletedFactoryError,
	heldReleasedAttempt,
	inspectAddManagerConflict,
	inspectLaunchEvidence,
	listDaemonMembersForTakeover,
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
	AddFactoryResult,
	AddManagerConflict,
	AttemptSettlement,
	AttemptSummary,
	AttentionItem,
	BindingView,
	CapacityView,
	DaemonMemberListResult,
	ClearanceDecision,
	ClearanceEligibility,
	ClearanceRecord,
	ClearanceTarget,
	DiscardTarget,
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
	InputOutcomeKind,
	InputOutcomeView,
	InputReceipt,
	Inspection,
	LaunchCommitBoundary,
	LaunchResult,
	ListedDaemonMember,
	ManagementState,
	ManagerAuthority,
	PendingRestartView,
	ProposalsListResult,
	ReceiptRunView,
	RecordOutcome,
	RecordOutcomeResult,
	ReleasedFactoryRun,
	ReleaseFactoryResult,
	RequestsListResult,
	RestartExhaustedInfo,
	RestartRecordView,
	RetirementDiagnostic,
	RuntimeAssumptions,
	SessionBinding,
	SettleRunResult,
	UpdateResult,
};

type FactoryActionKind = "read" | "create" | "delete" | "sync_mutate" | "async_mutate";
type AnyFactoryRequest =
	| FactoryRead
	| VerifyManager
	| Publish
	| Update
	| Restore
	| AddFactory
	| ReleaseFactory
	| Resume
	| StopFactory
	| DiscardInput
	| DeleteFactory
	| Takeover
	| Submit
	| Launch
	| RetryLaunch
	| AdvanceRun
	| RecoverNodeHold
	| CancelRun
	| SettleRun
	| ClearHold
	| RespondRequest
	| ListRequests
	| RedeliverHandoff
	| RedeliverResponse
	| ProposeConstraint
	| ListProposals
	| ConfirmConstraint
	| RejectConstraint
	| RetireConstraint
	| ResolveConstraintConflict
	| RecordOutcome;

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
	add: "sync_mutate",
	release: "sync_mutate",
	resume: "sync_mutate",
	takeover: "sync_mutate",
	stop: "sync_mutate",
	submit: "sync_mutate",
	respond_request: "sync_mutate",
	redeliver_response: "sync_mutate",
	propose_constraint: "sync_mutate",
	record_outcome: "sync_mutate",
	discard: "async_mutate",
	launch: "async_mutate",
	retry_launch: "async_mutate",
	advance_run: "async_mutate",
	recover_node_hold: "async_mutate",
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
	bootstrap: FactoryBootstrapService,
	commitOrOptions?: CommitBoundary | FactoryOperationsOptions,
) {
	const options: FactoryOperationsOptions = typeof commitOrOptions === "function" ? { atCommit: commitOrOptions } : (commitOrOptions ?? {});
	const atCommit = options.atCommit;
	const atLaunchCommit = options.atLaunchCommit;
	const coordPath = options.coordinationPath ?? bootstrap.defaultCoordinationPath?.() ?? join(dirname(resolve(path)), "factory-coordination.sqlite");

	function guardFactoryMutation(rawFactoryId: unknown): void {
		assertFactoryStoreNotDeletedIgnoringHotJournal(path, validateToken(rawFactoryId, "factory_id"));
	}

	function passiveContext(): PassiveInspectionContext {
		return {
			path,
			coordPath,
			bootstrap,
			observeReleased: options.observeReleased,
		};
	}

	function settlementContext(): SettlementContext {
		return {
			path,
			coordPath,
			bootstrap,
			atLaunchCommit,
			inspectFactory: (factoryId: string) => operate({ action: "inspect", factory_id: factoryId }) as Inspection,
		};
	}

	function proposalsContext(): ProposalsContext {
		return { path, bootstrap, atCommit };
	}

	function requestsContext(): RequestsContext {
		return { path, bootstrap, atCommit };
	}

	function managementContext(): ManagementContext {
		return { path, coordPath, bootstrap, atCommit };
	}

	type FactoryOperationDispatchResult =
		| ReturnType<typeof runPassiveReadOperation>
		| ReturnType<typeof listFactoryRequests>
		| ReturnType<typeof respondOrRedeliverRequest>
		| RespondRequestResult
		| ReturnType<typeof publishFactory>
		| ReturnType<typeof updateOrRestoreFactory>
		| ReturnType<typeof addFactory>
		| ReturnType<typeof releaseFactory>
		| ReturnType<typeof takeoverFactory>
		| ReturnType<typeof resumeFactory>
		| ReturnType<typeof stopFactory>
		| ReturnType<typeof deleteFactory>
		| ReturnType<typeof proposeConstraint>
		| ReturnType<typeof recordInputOutcome>
		| ReturnType<typeof confirmConstraint>
		| ReturnType<typeof rejectConstraint>
		| ReturnType<typeof retireConstraint>
		| ReturnType<typeof resolveConstraintConflict>
		| ReturnType<typeof submitInput>
		| ReturnType<typeof discardInput>
		| ReturnType<typeof launchOrRetryFactory>
		| ReturnType<typeof redeliverHandoff>
		| ReturnType<typeof settleRun>
		| ReturnType<typeof clearHold>
		| ReturnType<typeof advanceRun>
		| ReturnType<typeof recoverNodeHold>
		| ReturnType<typeof cancelRun>;
	type FactoryOperationValue = Awaited<FactoryOperationDispatchResult>;
	type FactoryOperationResult = FactoryOperationDispatchResult | Promise<FactoryOperationValue>;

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
	function operate(request: AddFactory): AddFactoryResult;
	function operate(request: ReleaseFactory): ReleaseFactoryResult;
	function operate(request: Resume): ResumeResult;
	function operate(request: StopFactory): { stopped: boolean };
	function operate(request: DiscardInput): Promise<InputReceipt | undefined>;
	function operate(request: DeleteFactory): Promise<DeleteFactoryResult>;
	function operate(request: Takeover): ResumeResult;
	function operate(request: Submit): InputReceipt;
	function operate(request: Launch): Promise<LaunchResult>;
	function operate(request: RetryLaunch): Promise<LaunchResult>;
	function operate(request: AdvanceRun): Promise<AdvanceRunResult>;
	function operate(request: RecoverNodeHold): Promise<RecoverNodeHoldResult>;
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
	function operate(request: RecordOutcome): RecordOutcomeResult;
	function operate(request: FactoryRead): Factory[] | Identity[] | Inspection | InputReceipt | BindingView | Factory;
	function operate(request: AnyFactoryRequest): FactoryOperationResult {
		const actionKind = Object.hasOwn(FACTORY_ACTION_KINDS, request.action)
			? FACTORY_ACTION_KINDS[request.action]
			: undefined;
		if (!actionKind) throw new Error("Unknown factory operation");
		if (actionKind === "sync_mutate" && "factory_id" in request) {
			guardFactoryMutation(request.factory_id);
			return dispatchOperate(request);
		}
		if (actionKind === "async_mutate" && "factory_id" in request) {
			return (async (): Promise<FactoryOperationValue> => {
				guardFactoryMutation(request.factory_id);
				return dispatchOperate(request);
			})();
		}
		return dispatchOperate(request);
	}

	function dispatchOperate(request: AnyFactoryRequest): FactoryOperationDispatchResult {
		if (request.action === "launch" && bootstrap.settlementObservations) {
			// Release capacity held by a run that has reliably settled before judging whether the head may launch; failure to settle never blocks the normal path.
			return (async () => {
				let settleNote: string | undefined;
				let retirementDiagnostics: RetirementDiagnostic[] = [];
				try {
					const settled = await operate({ action: "settle_run", factory_id: request.factory_id, authority: request.authority, ...(request.assertAuthorityAndTrust ? { assertAuthority: () => request.assertAuthorityAndTrust!() } : {}) });
					if (settled.retirement_diagnostics?.length) retirementDiagnostics = settled.retirement_diagnostics;
					if (!settled.settled && settled.settlement) settleNote = `the held run was not released: ${settled.reason}`;
				} catch (error) { settleNote = `pre-launch settlement failed: ${errorMessage(error)}`; }
				try {
					const launched = await launchOrRetryFactory({ path, coordPath, bootstrap, atLaunchCommit }, request);
					return retirementDiagnostics.length > 0 ? { ...launched, retirement_diagnostics: retirementDiagnostics } : launched;
				} catch (error) {
					// Launch reports the real blocker; why the pre-launch settlement did not free capacity is kept as diagnostic context, never dropped.
					const diagNote = retirementDiagnostics.length > 0
						? `checkout hold diagnostics: ${retirementDiagnostics.map(d => `${d.task_id}: ${d.reason}`).join("; ")}`
						: undefined;
					const notes = [settleNote, diagNote].filter(Boolean).join("; ");
					if (notes && error instanceof Error) error.message += ` (${notes})`;
					throw error;
				}
			})();
		}
		if (request.action === "redeliver_handoff") return redeliverHandoff(settlementContext(), request);
		if (request.action === "settle_run") return settleRun(settlementContext(), request);
		if (request.action === "clear_hold") return clearHold(settlementContext(), request);
		if (request.action === "advance_run") return advanceRun(settlementContext(), request);
		if (request.action === "recover_node_hold") return recoverNodeHold(settlementContext(), request);
		if (request.action === "cancel_run") return cancelRun(settlementContext(), request);

		if (request.action === "requests") return listFactoryRequests(requestsContext(), request);
		if (request.action === "respond_request") return respondOrRedeliverRequest(requestsContext(), request);
		if (request.action === "redeliver_response") return respondOrRedeliverRequest(requestsContext(), request);

		if (request.action === "publish") return publishFactory({ path, bootstrap, atCommit }, request);
		if (request.action === "update" || request.action === "restore") return updateOrRestoreFactory({ path, bootstrap, atCommit }, request);

		if (request.action === "add") return addFactory(managementContext(), request);
		if (request.action === "release") return releaseFactory(managementContext(), request);
		if (request.action === "takeover") return takeoverFactory(managementContext(), request);
		if (request.action === "resume") return resumeFactory(managementContext(), request);
		if (request.action === "stop") return stopFactory({ path }, request);
		if (request.action === "delete") return deleteFactory(managementContext(), request);

		if (request.action === "propose_constraint") return proposeConstraint(proposalsContext(), request);
		if (request.action === "confirm_constraint") return confirmConstraint(proposalsContext(), request);
		if (request.action === "reject_constraint") return rejectConstraint(proposalsContext(), request);
		if (request.action === "retire_constraint") return retireConstraint(proposalsContext(), request);
		if (request.action === "resolve_constraint_conflict") return resolveConstraintConflict(proposalsContext(), request);
		if (request.action === "record_outcome") return recordInputOutcome({ path }, request);

		if (request.action === "submit") return submitInput({ path, atCommit }, request);
		if (request.action === "discard") return discardInput({ path, coordPath, bootstrap, atCommit }, request);
		if (request.action === "launch" || request.action === "retry_launch") {
			return launchOrRetryFactory({ path, coordPath, bootstrap, atLaunchCommit }, request);
		}

		return runPassiveReadOperation(passiveContext(), request as PassiveReadRequest);
	}

	return Object.assign(operate, {
		/** Read-only discovery for dispatcher tool activation; proposal admission still revalidates all evidence. */
		canProposeConstraint(factoryId: string, runId: string): boolean {
			return canProposeConstraintPassive(passiveContext(), factoryId, runId);
		},
	});
}
