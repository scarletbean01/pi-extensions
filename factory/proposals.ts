import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
	buildProposalRow,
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
import {
	assertSafeConstraintText,
	CONSTRAINT_ID_PATTERN,
	CONSTRAINTS_MAX_TEXT_BYTES,
	constraintsFileSnapshotState,
	normalizeConstraintText,
	validateConstraintsFile,
	writeProjectConstraintsDurable,
	type ConstraintProvenance,
	type LearnedConstraintEntry,
} from "../bootstrap/constraints.ts";
import { validateAttemptRow, type StoredAttempt, type StoredFactory } from "../bootstrap/factory-records.ts";
import { inTransaction, listRequests, requestView, type DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { attemptAuthorized, revisionReserved, reviewVerdict } from "../bootstrap/review-loop.ts";
import { attemptNumber } from "../bootstrap/review-plan.ts";
import {
	errorMessage,
	parseCompletion,
	readRegularJsonNoSymlink,
	resultPath,
	withSyncRunLock,
	type BootstrapManifest,
} from "../bootstrap/session-store.ts";
import { readSteeringRecords } from "../bootstrap/steering.ts";
import { authorityMatches, requireAuthority, type ManagerAuthority } from "./authority.ts";
import {
	assertFactoryMutable,
	digest,
	ensureCurrentSchema,
	hasAcceptedInputs,
	loadFactoryVersionCatalog,
	openWritableDb,
	requireVerifiedManager,
	schemaVersion,
	selectManager,
	selectManagerRelease,
	selectState,
	validateToken,
	verifyEstablishedState,
	verifyStoredFactory,
	type CommitBoundary,
	type ConstraintConfirmationBinding,
	type ConstraintConfirmationTarget,
	type ConstraintConflictDecision,
	type ConstraintConflictTarget,
	type FactoryBootstrapService,
} from "./storage.ts";

export type ProposeConstraint = {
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

export type ConfirmConstraint = {
	action: "confirm_constraint";
	factory_id: string;
	proposal_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	expected_binding?: ConstraintConfirmationBinding;
	confirm: (target: Readonly<ConstraintConfirmationTarget>) => Promise<boolean>;
};

export type RejectConstraint = {
	action: "reject_constraint";
	factory_id: string;
	proposal_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	expected_binding?: Pick<ConstraintConfirmationBinding, "proposal_id" | "normalized_text_digest" | "factory_id" | "canonical_checkout" | "action">;
	confirm: (target: Readonly<ConstraintConfirmationTarget>) => Promise<{ confirmed: boolean; reason?: string } | boolean | undefined>;
};

export type RetireConstraint = {
	action: "retire_constraint";
	factory_id: string;
	constraint_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	confirm: (target: Readonly<ConstraintConfirmationTarget>) => Promise<{ reason: string } | boolean | undefined>;
};

export type ResolveConstraintConflict = {
	action: "resolve_constraint_conflict";
	factory_id: string;
	proposal_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	expected_binding?: Pick<ConstraintConfirmationBinding, "proposal_id" | "normalized_text_digest" | "factory_id" | "canonical_checkout" | "action"> & { current_constraints_digest?: string };
	confirm: (target: Readonly<ConstraintConflictTarget>) => Promise<ConstraintConflictDecision>;
};

export interface ProposalsContext {
	path: string;
	bootstrap: FactoryBootstrapService;
	atCommit?: CommitBoundary;
}

export function constraintLockPath(storePath: string, canonicalCheckout: string): string {
	return join(dirname(resolve(storePath)), `constraints-${digest(canonicalCheckout).slice(0, 16)}`);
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
	status: ReturnType<NonNullable<FactoryBootstrapService["status"]>>,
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
		if (Number.isSafeInteger(attempt) && (attempt === 1 || attemptAuthorized(sessionDir, runId, loop, pane.instance_id, attempt))) {
			consumed.push(note.note_id);
		}
	}
	return consumed;
}

function resolveEvidenceRefInRun(
	_db: DatabaseSync,
	_factoryId: string,
	factoryAttempt: StoredAttempt,
	status: ReturnType<NonNullable<FactoryBootstrapService["status"]>>,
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
			const parsed = readRegularJsonNoSymlink<unknown>(attFile, "proposal attempt evidence");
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
			const candidates: Array<{ file: string; attemptId: string | undefined }> = [
				{ file: resultPath(sessionDir, entry.instance_id), attemptId: entry.attempt_id },
			];
			if (status.manifest.review_plan) {
				const maxAttempt = status.agents.find(a => a.instance_id === entry.instance_id)?.attempt_id;
				const maxN = maxAttempt ? attemptNumber(maxAttempt) : 1;
				for (let n = 1; n <= maxN; n++) {
					const attId = `${entry.instance_id}.${n}`;
					candidates.push({ file: resultPath(sessionDir, attId), attemptId: attId });
				}
			}
			for (const candidate of candidates) {
				if (!existsSync(candidate.file)) continue;
				try {
					const raw = readRegularJsonNoSymlink<unknown>(candidate.file, "proposal artifact evidence");
					const comp = parseCompletion(raw, {
						run_id: runId,
						instance_id: entry.instance_id,
						node_id: entry.node_id,
						persona_name: entry.persona_name,
						attempt_id: candidate.attemptId,
					});
					for (const art of comp.result.artifacts ?? []) {
						if (typeof art === "string") {
							recordedArtifacts.add(art);
						} else if (art && typeof art === "object" && typeof art.path === "string" && art.path.length > 0) {
							recordedArtifacts.add(art.path);
						}
					}
				} catch { /* ignore */ }
			}
		}
		return recordedArtifacts.has(target);
	}
	return false;
}

export function verifyConstraintProposalEligibility(
	bootstrap: FactoryBootstrapService,
	db: DatabaseSync,
	factoryId: string,
	runId: string,
	attemptId: string,
	evidenceRef: string,
	storedEligibilityJson?: string | null,
): { canonicalCheckout: string; factoryAttempt: StoredAttempt; eligibility: ProposalEligibilityRecord } {
	if (!bootstrap.readPassiveStatus && !bootstrap.status) {
		throw new Error("Bootstrap status service is unavailable to verify constraint proposal eligibility");
	}
	const attemptRows = db.prepare("SELECT * FROM factory_attempts WHERE factory_id = ? AND task_id = ? AND release_authorized = 1").all(factoryId, runId) as unknown as StoredAttempt[];
	if (attemptRows.length !== 1) {
		throw new Error(`Run ${runId} is not a single released run of factory ${factoryId}`);
	}
	const factoryAttempt = validateAttemptRow(attemptRows[0]!);
	let status: ReturnType<NonNullable<FactoryBootstrapService["status"]>> | undefined;
	try {
		status = bootstrap.readPassiveStatus
			? bootstrap.readPassiveStatus(runId, factoryAttempt.canonical_checkout)
			: bootstrap.status!(runId, factoryAttempt.canonical_checkout);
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
					try {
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
					} catch { /* ignore unreadable/verdictless loop file so other loops or interventions can still qualify */ }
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
	atCommit: CommitBoundary | undefined,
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
	let written: ReturnType<typeof writeProjectConstraintsDurable>;
	try {
		written = writeProjectConstraintsDurable(
			row.canonical_checkout,
			{ version: 1, constraints: nextEntries },
			{ expectedBeforeDigest: row.expected_before_digest ?? undefined },
		);
	} catch (error) {
		const msg = errorMessage(error);
		if (/changed|digest|conflict|concurrent/i.test(msg)) {
			const conflicted = buildProposalRow({ ...row, file_sync_state: "conflict", sync_error: msg });
			inTransaction(db, () => { updateProposalRow(db, conflicted); });
		}
		throw error;
	}
	if (written.digest !== row.expected_after_digest) {
		throw new Error(`Constraints file post-write digest mismatch for proposal ${row.proposal_id}`);
	}
	if (fireHook) atCommit?.("constraints_after_file_write");
	const synced = buildProposalRow({ ...row, file_sync_state: "synced", sync_error: null, ...(resolvedMeta ?? {}) });
	inTransaction(db, () => { updateProposalRow(db, synced); });
	return synced;
}

export function reconcilePendingConstraintWrites(storePath: string, db: DatabaseSync, factoryId: string): string[] {
	if (schemaVersion(db) < 12) return [];
	const rows = listProposalRows(db, factoryId).filter(
		row => row.outcome === "confirmed" && (row.file_sync_state === "pending_write" || row.file_sync_state === "conflict"),
	);
	const errors: string[] = [];
	for (const row of rows) {
		try {
			withSyncRunLock(constraintLockPath(storePath, row.canonical_checkout), () => {
				const fresh = readProposalRow(db, row.proposal_id);
				if (fresh && fresh.outcome === "confirmed" && (fresh.file_sync_state === "pending_write" || fresh.file_sync_state === "conflict")) {
					syncProposalToConstraintsFile(undefined, db, fresh, false, true);
				}
			});
		} catch (error) {
			errors.push(errorMessage(error));
		}
	}
	return errors;
}

export function proposeConstraint(ctx: ProposalsContext, request: ProposeConstraint): { proposal: ConstraintProposalView; replayed: boolean } {
	const { path, bootstrap, atCommit } = ctx;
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
		const { factoryRow } = assertFactoryMutable(db, factoryId);
		ensureCurrentSchema(db);
		const { manager } = verifyEstablishedState(
			factoryRow,
			selectState(db, factoryId),
			selectManager(db, factoryId),
			hasAcceptedInputs(db, factoryId),
		);
		if (!manager || selectManagerRelease(db, factoryId, manager, schemaVersion(db)) || !authorityMatches(manager, authRecord)) {
			throw new Error(`Constraint proposal requires the current managing session authority for factory "${factoryRow.name}" (${factoryId})`);
		}
		request.assertAuthority?.();

		const { canonicalCheckout, eligibility } = verifyConstraintProposalEligibility(bootstrap, db, factoryId, runId, attemptId, evidenceRef);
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

export async function confirmConstraint(
	ctx: ProposalsContext,
	request: ConfirmConstraint,
): Promise<{ confirmed: boolean; replayed: boolean; target: ConstraintConfirmationTarget; proposal: ConstraintProposalView; constraints_digest?: string }> {
	const { path, bootstrap, atCommit } = ctx;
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
		const proposalSchema = schemaVersion(db);
		if (proposalSchema < 12) throw new Error(`Factory storage version cannot hold constraint proposals; resume management to migrate`);
		const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
		const existingManager = selectManager(db, factoryId);
		if (!existingManager || selectManagerRelease(db, factoryId, existingManager, proposalSchema) || !authorityMatches(existingManager, authRecord)) {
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
			const { synced, liveDigest } = withSyncRunLock(constraintLockPath(path, initialRow.canonical_checkout), () => {
				const fresh = inTransaction(db, () => {
					requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
						assertAuthority: request.assertAuthority,
						errorMessage: "Confirming a constraint requires the current managing session authority",
					});
					const r = readProposalRow(db, proposalId);
					if (!r || r.factory_id !== factoryId) throw new Error(`Constraint proposal not found: ${proposalId}`);
					return r;
				});
				const syncedRow = syncProposalToConstraintsFile(atCommit, db, fresh, false);
				return {
					synced: syncedRow,
					liveDigest: constraintsFileSnapshotState(syncedRow.canonical_checkout).digest,
				};
			});
			if (synced.file_sync_state === "abandoned") {
				throw new Error(`Constraint proposal ${proposalId} confirmation was abandoned; it cannot be confirmed`);
			}
			const { target } = buildConfirmationTarget(synced, factoryRow);
			return { confirmed: true, replayed: true, target, proposal: proposalView(synced), constraints_digest: liveDigest ?? synced.expected_after_digest ?? undefined };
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
			verifyConstraintProposalEligibility(bootstrap, db, factoryId, initialRow.run_id, initialRow.attempt_id, initialRow.evidence_ref, initialRow.eligibility_json);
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
		return withSyncRunLock(constraintLockPath(path, firstTarget.canonical_checkout), () => {
			let inTx = false;
			let committedRow: StoredConstraintProposal | undefined;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				const { manager } = requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
					assertAuthority: request.assertAuthority,
					errorMessage: "Confirming a constraint requires the current managing session authority",
				});
				const row = readProposalRow(db, proposalId);
				if (!row || row.factory_id !== factoryId) throw new Error(`Constraint proposal not found: ${proposalId}`);
				if (row.outcome === "confirmed") {
					db.exec("ROLLBACK");
					inTx = false;
					if (row.normalized_text_digest !== firstTarget.normalized_text_digest || row.proposal_action !== firstTarget.action || row.canonical_checkout !== firstTarget.canonical_checkout) {
						throw new Error(`Constraint proposal ${proposalId} changed before confirmation`);
					}
					const synced = syncProposalToConstraintsFile(atCommit, db, row, false);
					if (synced.file_sync_state === "abandoned") {
						throw new Error(`Constraint proposal ${proposalId} confirmation was abandoned; it cannot be confirmed`);
					}
					const liveDigest = constraintsFileSnapshotState(synced.canonical_checkout).digest;
					return { confirmed: true, replayed: true, target: firstTarget, proposal: proposalView(synced), constraints_digest: liveDigest ?? synced.expected_after_digest ?? undefined };
				}
				if (row.outcome !== "pending") {
					throw new Error(`Constraint proposal ${proposalId} became "${row.outcome}" during confirmation`);
				}
				const unreconciledInTx = listProposalRows(db, factoryId).find(p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"));
				if (unreconciledInTx) {
					throw new Error(`Another confirmed constraint (${unreconciledInTx.proposal_id}) has file_sync_state "${unreconciledInTx.file_sync_state}"; reconcile before confirming another`);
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
					verifyConstraintProposalEligibility(bootstrap, db, factoryId, row.run_id, row.attempt_id, row.evidence_ref, row.eligibility_json);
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
			const synced = syncProposalToConstraintsFile(atCommit, db, committedRow!, true);
			return {
				confirmed: true,
				replayed: false,
				target: firstTarget,
				proposal: proposalView(synced),
				constraints_digest: synced.expected_after_digest ?? undefined,
			};
		});
	} finally { db.close(); }
}

export async function rejectConstraint(
	ctx: ProposalsContext,
	request: RejectConstraint,
): Promise<{ rejected: boolean; replayed: boolean; target: ConstraintConfirmationTarget; proposal: ConstraintProposalView }> {
	const { path } = ctx;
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
		const rejectSchema = schemaVersion(db);
		if (rejectSchema < 12) throw new Error(`Factory storage version cannot hold constraint proposals; resume management to migrate`);
		const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
		const existingManager = selectManager(db, factoryId);
		if (!existingManager || selectManagerRelease(db, factoryId, existingManager, rejectSchema) || !authorityMatches(existingManager, authRecord)) {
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
			if (!manager || selectManagerRelease(db, factoryId, manager, schemaVersion(db)) || !authorityMatches(manager, requireAuthority(request.authority))) {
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
}

export async function retireConstraint(
	ctx: ProposalsContext,
	request: RetireConstraint,
): Promise<{ retired: boolean; target: ConstraintConfirmationTarget; proposal?: ConstraintProposalView; constraints_digest?: string }> {
	const { path, atCommit } = ctx;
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
		if (!existingManager || selectManagerRelease(db, factoryId, existingManager, version) || !authorityMatches(existingManager, authRecord)) {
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
		return withSyncRunLock(constraintLockPath(path, canonicalCheckout), () => {
			let inTx = false;
			let committedRow: StoredConstraintProposal | undefined;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				assertFactoryMutable(db, factoryId);
				ensureCurrentSchema(db);
				const manager = selectManager(db, factoryId);
				if (!manager || selectManagerRelease(db, factoryId, manager, schemaVersion(db)) || !authorityMatches(manager, requireAuthority(request.authority))) {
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
			const synced = syncProposalToConstraintsFile(atCommit, db, committedRow!, true);
			return {
				retired: true,
				target: firstTarget,
				proposal: proposalView(synced),
				constraints_digest: synced.expected_after_digest ?? undefined,
			};
		});
	} finally { db.close(); }
}

export async function resolveConstraintConflict(
	ctx: ProposalsContext,
	request: ResolveConstraintConflict,
): Promise<{ resolved: boolean; replayed: boolean; resolution?: "reconfirm" | "abandon"; auto_resolved?: boolean; target: ConstraintConflictTarget; proposal: ConstraintProposalView; constraints_digest?: string }> {
	const { path, bootstrap, atCommit } = ctx;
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
		const conflictSchema = schemaVersion(db);
		if (conflictSchema < 12) throw new Error("Factory storage version cannot hold constraint proposals; resume management to migrate");
		const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
		const existingManager = selectManager(db, factoryId);
		if (!existingManager || selectManagerRelease(db, factoryId, existingManager, conflictSchema) || !authorityMatches(existingManager, authRecord)) {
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
			return withSyncRunLock(constraintLockPath(path, initialRow.canonical_checkout), () => {
				let autoInTx = false;
				try {
					db.exec("BEGIN IMMEDIATE");
					autoInTx = true;
					const { manager: liveManager } = requireVerifiedManager(db, factoryId, requireAuthority(request.authority), {
						assertAuthority: request.assertAuthority,
						errorMessage: "Resolving a constraint conflict requires the current managing session authority",
					});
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
						const actor = { incarnation_id: liveManager.incarnation_id, pi_session_id: liveManager.pi_session_id };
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
		return withSyncRunLock(constraintLockPath(path, firstTarget.canonical_checkout), () => {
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
				if (!manager || selectManagerRelease(db, factoryId, manager, schemaVersion(db)) || !authorityMatches(manager, liveAuth)) {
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
						verifyConstraintProposalEligibility(bootstrap, db, factoryId, row.run_id, row.attempt_id, row.evidence_ref, row.eligibility_json);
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
			const synced = syncProposalToConstraintsFile(atCommit, db, updatedRow!, true, false, resolvedMeta);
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
}
