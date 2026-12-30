import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { validateAttemptRow, type StoredAttempt, type StoredInput } from "../bootstrap/factory-records.ts";
import {
	boundDirectionDefinition,
	directionDeliveryRecorded,
	inTransaction,
	isEscalationRequest,
	listRequests,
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
import { sha256Hex } from "../bootstrap/factory-records.ts";
import { definitionHasAnyLadder } from "../bootstrap/ladder-exhaustion.ts";
import type { StatusOptions } from "../bootstrap/observation.ts";
import { errorMessage } from "../bootstrap/session-store.ts";
import { admitInput, validateBrief } from "./admission.ts";
import { authorityMatches, requireAuthority, type ManagerAuthority } from "./authority.ts";
import { decodeSettlement } from "./settlement.ts";
import {
	assertFactoryMutable,
	databaseExists,
	ensureCurrentSchema,
	openPassiveReadTransaction,
	openWritableDb,
	readFailure,
	requireVerifiedManager,
	schemaVersion,
	selectDeletion,
	selectManager,
	selectState,
	validateToken,
	verifyInputRow,
	verifyStateRow,
	withDeletionMetadata,
	type CommitBoundary,
	type ExhaustionConfirmation,
	type FactoryBootstrapService,
	type InputReceipt,
	type RequestsListResult,
} from "./storage.ts";

export type RespondRequest = {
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

/** These views go back to whoever asked, so they carry the Risk lane. */
const SHOWN: StatusOptions = { assessCheckout: true };

export type RedeliverResponse = Omit<RespondRequest, "action" | "response"> & { action: "redeliver_response" };
export type ListRequests = { action: "requests"; factory_id: string };
export type RespondRequestResult = { request: DirectionRequestView; replayed: boolean; retry_receipt?: InputReceipt };

export interface RequestsContext {
	path: string;
	bootstrap: FactoryBootstrapService;
	atCommit?: CommitBoundary;
}

function reconcileRequest(
	db: DatabaseSync,
	storePath: string,
	bootstrap: FactoryBootstrapService,
	row: StoredRequest,
	options?: StatusOptions,
): DirectionRequestView {
	const view: DirectionRequestView = { ...requestView(row), can_respond: false, can_redeliver: false, verdict: { state: "unknown" }, admissions: "unknown" };
	const uncertain = (reason: string): DirectionRequestView => ({ ...view, reconciliation: "uncertain", recovery_reason: reason });
	const ended = (reason: "cancelled" | "failed" | "closed"): DirectionRequestView => ({
		...view,
		reconciliation: reason === "closed" ? "resolved" : reason,
		...(view.consumption === "awaiting_consumption" ? { consumption: "never_consumed" } : {}),
		recovery_reason: `Original attempt ${reason === "closed" ? "ended" : reason}; no continuation can be authorized`,
	});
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
				Object.assign(view, bootstrap.directionRouting(row, attempt.canonical_checkout, realpathSync(storePath), { ...routing, decision: routing.decision }, options));
			} catch (error) { view.routing_error = errorMessage(error); }
		} else {
			view.verdict = { state: "not_applicable" };
			view.admissions = null;
		}
		const fence = requestFence(db, row.attempt_id);
		if (view.routing_error) return uncertain(view.routing_error);
		if (row.terminated_reason) return ended(row.terminated_reason);
		if (fence === "cancelled" || fence === "failed" || (fence === "closed" && attempt.state === "settled" && row.consumed_at)) return ended(fence);
		if (!bootstrap.directionObservation) return uncertain("Original requester verification is unavailable");
		let receiver: ReturnType<typeof originalReceiver> | undefined;
		let receiverError: string | undefined;
		try { receiver = originalReceiver(db, row, !row.consumed_at); }
		catch (error) { receiverError = errorMessage(error); }
		const observed = bootstrap.directionObservation(row, attempt.canonical_checkout, realpathSync(storePath), receiver);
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

function uncertainEscalation(
	factoryId: string,
	scope: { input_id?: string; attempt_id?: string; task_id?: string; node_id?: string; node_attempt_id?: string; request_id?: string },
	error: unknown,
): DirectionRequestView {
	const reason = errorMessage(error);
	return {
		factory_id: factoryId,
		input_id: scope.input_id ?? "",
		attempt_id: scope.attempt_id ?? "",
		task_id: scope.task_id ?? "",
		node_id: scope.node_id ?? "",
		node_attempt_id: scope.node_attempt_id ?? "",
		request_id: scope.request_id ?? `exhaust_evidence_${scope.attempt_id}`,
		question: "Revision escalation evidence unavailable",
		reason,
		created_at: "",
		evidence: [],
		choices: [],
		state: "unknown",
		response_recorded: null,
		consumption: "unknown",
		reconciliation: "uncertain",
		recovery_reason: reason,
		can_respond: false,
		can_redeliver: false,
		verdict: { state: "unknown" },
		admissions: "unknown",
	};
}

function escalationDigest(view: DirectionRequestView, row: StoredRequest, answer: string): string {
	return sha256Hex(JSON.stringify([view.request_id, view.factory_id, view.input_id, view.attempt_id, view.task_id, view.node_attempt_id, view.exhaustion, view.verdict, row.record_digest, answer]));
}

function retryReceipt(db: DatabaseSync, view: DirectionRequestView): InputReceipt | undefined {
	const row = db.prepare("SELECT * FROM factory_inputs WHERE factory_id = ? AND reference = ?").get(view.factory_id, view.request_id) as StoredInput | undefined;
	return row && verifyInputRow(row);
}

export type ExhaustionCheckResult =
	| { status: "none" }
	| { status: "exhausted"; reason?: string }
	| { status: "unreadable"; reason: string };

/** Fail closed: reports whether the attempt raised exhaustion evidence or why none can be proven. */
export function attemptHasExhaustionRequest(
	db: DatabaseSync,
	storePath: string,
	bootstrap: FactoryBootstrapService,
	attempt: StoredAttempt,
	boundDef: { agents: ReadonlyArray<{ decision?: unknown; model_ladder?: unknown }> },
): ExhaustionCheckResult {
	try {
		if (requestVersion(db) >= 11) {
			const hasSaved = Boolean(db.prepare("SELECT 1 FROM factory_requests WHERE factory_id = ? AND attempt_id = ? AND substr(request_id, 1, 8) = 'exhaust_' LIMIT 1").get(attempt.factory_id, attempt.attempt_id));
			if (hasSaved) return { status: "exhausted", reason: "exhaustion request already raised; asks a person instead of restarting" };
			const hasAnswer = Boolean(db.prepare(
				"SELECT 1 FROM factory_revision_escalation_answers a JOIN factory_requests r ON r.request_id = a.request_id WHERE a.factory_id = ? AND r.attempt_id = ? LIMIT 1",
			).get(attempt.factory_id, attempt.attempt_id));
			if (hasAnswer) return { status: "exhausted", reason: "exhaustion request already raised; asks a person instead of restarting" };
			const hasOrphanMailbox = Boolean(db.prepare(
				"SELECT 1 FROM factory_direction_mailboxes m LEFT JOIN factory_requests r USING (request_id) WHERE m.factory_id = ? AND r.request_id IS NULL AND substr(m.request_id, 1, 8) = 'exhaust_' LIMIT 1",
			).get(attempt.factory_id));
			if (hasOrphanMailbox) {
				return { status: "unreadable", reason: "orphan exhaust_ mailbox prevents proving no exhaustion request exists" };
			}
		}
		if (!boundDef.agents.some(entry => entry.decision) && !definitionHasAnyLadder(boundDef as Parameters<typeof definitionHasAnyLadder>[0])) return { status: "none" };
		if (!bootstrap.directionExhaustions) {
			return { status: "unreadable", reason: "exhaustion evidence reader is unavailable" };
		}
		const definition = boundDirectionDefinition(db, attempt);
		const ids = {
			factory_id: attempt.factory_id,
			input_id: attempt.input_id,
			attempt_id: attempt.attempt_id,
			task_id: attempt.task_id,
		};
		const views = bootstrap.directionExhaustions(
			ids,
			attempt.canonical_checkout,
			realpathSync(storePath),
			definition,
			(node_id, node_attempt_id) => requestDecisionEvidence(db, { ...ids, node_id, node_attempt_id }),
			false,
		);
		if (views.length === 0) return { status: "none" };
		const first = views[0]!;
		const reason = first.question.includes("model ladder")
			? `model ladder used up on ${first.node_id}; asks a person instead of restarting`
			: `exhaustion request raised on ${first.node_id}; asks a person instead of restarting`;
		return { status: "exhausted", reason };
	} catch (error) {
		return { status: "unreadable", reason: `exhaustion evidence unreadable: ${errorMessage(error)}` };
	}
}

function exhaustionRequests(
	db: DatabaseSync,
	storePath: string,
	bootstrap: FactoryBootstrapService,
	factoryId: string,
	options?: StatusOptions,
): DirectionRequestView[] {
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
	const dbPath = realpathSync(storePath);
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
			if (!definition.agents.some(entry => entry.decision) && !definitionHasAnyLadder(definition) && !saved.length) continue;
			const ids = { factory_id, input_id, attempt_id, task_id };
			const views = bootstrap.directionExhaustions(ids, canonical_checkout, dbPath, definition,
				(node_id, node_attempt_id) => requestDecisionEvidence(db, { ...ids, node_id, node_attempt_id }), saved.length > 0, options);
			for (const view of views) {
				persistedIds.delete(view.request_id);
				try {
					const row = readRequest(db, view.request_id);
					const answer = answerById.get(view.request_id);
					const receipt = retryReceipt(db, view);
					if (!row && !answer && !receipt) { results.push(view); continue; }
					if (!row || !answer || typeof answer.answer !== "string" ||
						answer.record_digest !== escalationDigest(view, row, answer.answer)) throw new Error(`Missing or damaged answer evidence for escalation ${view.request_id}`);
					const savedView = requestView(row);
					const choice = savedView.response?.kind === "choice" ? savedView.response.choice_id : undefined;
					if (!choice || !view.choices.some(item => item.choice_id === choice) || (choice === "retry") !== Boolean(receipt) || JSON.stringify(receipt?.input_id ?? null) !== answer.answer) {
						throw new Error(`Contradictory response or retry receipt for escalation ${view.request_id}`);
					}
					results.push({ ...view, state: "responded", response_recorded: true, response: savedView.response, can_respond: false, reconciliation: "resolved" });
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

export function reconciledRequests(
	db: DatabaseSync,
	storePath: string,
	bootstrap: FactoryBootstrapService,
	factoryId: string,
	options?: StatusOptions,
): DirectionRequestView[] {
	const requests = listRequests(db, factoryId).map(row => reconcileRequest(db, storePath, bootstrap, row, options));
	return [...requests, ...exhaustionRequests(db, storePath, bootstrap, factoryId, options)];
}

export function listFactoryRequests(ctx: RequestsContext, request: ListRequests): RequestsListResult {
	const { path, bootstrap } = ctx;
	const run = () => {
		// A cheap, strictly read-only list for the managing session's alerts: it never resumes, repairs or settles anything.
		const factoryId = validateToken(request.factory_id, "factory_id");
		if (!databaseExists(path)) throw new Error(`Factory storage is missing; direction evidence for ${factoryId} cannot be verified`);
		let db: DatabaseSync | undefined;
		try {
			db = openPassiveReadTransaction(path);
			const version = schemaVersion(db);
			if (version === 0 || !db.prepare("SELECT 1 FROM factories WHERE factory_id = ?").get(factoryId)) throw missing(factoryId);
			const deletionRow = selectDeletion(db, factoryId, version);
			return withDeletionMetadata(reconciledRequests(db, path, bootstrap, factoryId, SHOWN), deletionRow);
		} catch (error) { throw readFailure(error); }
		finally { db?.close(); }
	};
	return run();
	// Preserves main's pre-existing TDZ ReferenceError in `requests` on an unknown factory ID (see docs/factory-web-viewer.md); do not remove in this refactor.
	const missing = (id = "") => new Error(`Factory not found: ${id}`);
}

export function respondOrRedeliverRequest(
	ctx: RequestsContext,
	request: RespondRequest,
): RespondRequestResult;
export function respondOrRedeliverRequest(
	ctx: RequestsContext,
	request: RedeliverResponse,
): DirectionRequestView;
export function respondOrRedeliverRequest(
	ctx: RequestsContext,
	request: RespondRequest | RedeliverResponse,
): RespondRequestResult | DirectionRequestView {
	const { path, bootstrap, atCommit } = ctx;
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
				const { factoryRow, state, manager } = requireVerifiedManager(db, factoryId, authority, {
					assertAuthority: request.assertAuthority,
					errorMessage: "Escalation response requires the current managing session authority",
				});
				const view = exhaustionRequests(db, path, bootstrap, factoryId, SHOWN).find(item => item.request_id === requestId);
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
				ensureCurrentSchema(db);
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
			const { manager } = requireVerifiedManager(db, factoryId, authority, {
				assertAuthority: request.assertAuthority,
				errorMessage: "Direction recovery requires the current managing session authority",
			});
			const row = readRequest(db, requestId);
			if (!row || row.factory_id !== factoryId) throw new Error(`Request not found: ${requestId}`);
			return { manager, row };
		};
		const sendWake = (strict: boolean) => inTransaction(db, () => {
			const { row } = target();
			const view = reconcileRequest(db, path, bootstrap, row, SHOWN);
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
				const view = reconcileRequest(db, path, bootstrap, row);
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
