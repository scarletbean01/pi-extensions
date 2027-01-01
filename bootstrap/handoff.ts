/**
 * Durable handoffs: delivery is not acceptance.
 *
 * A handoff transfers the source attempt's saved result to the destination node's attempt. Three durable records, each written by exactly one side,
 * keep the stages apart (Coms is only the wake-up path; these records decide whether work may execute):
 *
 * - `<destination>.handoff-offer.json`  (source) the immutable transfer: handoff ID bound to run, source attempt, destination node/attempt and the
 *   input digest, `offered` before the notification is sent and `queued` once Coms acknowledged transport. Queued is not accepted.
 * - `<destination>.handoff.json`         (destination) the acceptance: published exclusively (link(2)) by the destination before any model work.
 *   Whoever publishes it first owns the handoff; every later notification finds it and is a harmless replay.
 * - `<destination>.handoff-rejections.json` (destination) what the destination refused and why.
 * - `<destination>.handoff-recovery.json` (dispatcher) the dispatcher's own redeliveries of the same handoff when the source could not finish delivery
 *   (see recovery.ts). It authorizes the dispatcher's Coms session as a sender for that one handoff; the destination still checks the offer and claims.
 *
 * Whether the destination then runs or completes is the destination's execution record (result / disposition), never inferred from these.
 */
import { attemptAuthorized, attemptKey, attemptNumber, claimRevisionTransition, escalationPath, escalationSettled, fallbackAttemptNumber, fallbackMaxReviewAttempt, fallbackTriesOf, interruptedEscalationReason, isFallbackInstance, readEscalation, type EscalationRecord, readFinalization, revisionReserved, revisionSourceForAttempt, reviewLoopFor, type ReviewLoop, type ReviewPlan } from "./review-loop.ts";
import { contradictoryOfferClaimReason, interruptedSuccessionReason, readNodeSuccession, successionOfferDigest, successionOutcomeKey, successionRecordPath, type SuccessionRecord } from "./succession-store.ts";
import { readRootWorkerConfigSafe, resolveLadderAttemptRecord, resolveLadderNodeSpeaker, resolveLadderRootInstance } from "./ladder-speaker.ts";
import { readReviewPairing, recordReviewedBuilderAttempt, resolveIncomingBuilderAttempt, reviewedBuilderAttempt } from "./review-pairing.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { canonicalJson, parseTaskInput, sha256Text, taskInputPath } from "./contracts.ts";
import { atomicJson, checkVersion, dispositionPath, errorMessage, inboundEdgesOf, isRecord, nonEmpty, parseCompletion, pathEntryExists, publishExclusive, readJson, resultPath, type AgentLaunch, type BootstrapManifest, type WorkerCompletion, type WorkerConfig } from "./session-store.ts";
import { validateBoundReviewCompletion } from "./structured-review.ts";

/** The durable handoff protocol version a worker configuration may declare. Absent: the original receipt-only behavior (and version 1 workers). */
export const HANDOFF_PROTOCOL = 1;
const READABLE_RECORD_VERSIONS = [1];

const edgePrefix = (destinationInstance: string, sourceInstance?: string) =>
	sourceInstance ? `${destinationInstance}.from-${sourceInstance}` : destinationInstance;

export const handoffOfferPath = (dir: string, destinationInstance: string, sourceInstance?: string) =>
	join(dir, `${edgePrefix(destinationInstance, sourceInstance)}.handoff-offer.json`);
/** The acceptance (claim). The same file the original release wrote as a bare receipt. */
export const handoffClaimPath = (dir: string, destinationInstance: string, sourceInstance?: string) =>
	join(dir, `${edgePrefix(destinationInstance, sourceInstance)}.handoff.json`);
export const handoffRejectionsPath = (dir: string, destinationInstance: string, sourceInstance?: string) =>
	join(dir, `${edgePrefix(destinationInstance, sourceInstance)}.handoff-rejections.json`);
export const handoffRecoveryPath = (dir: string, destinationInstance: string, sourceInstance?: string) =>
	join(dir, `${edgePrefix(destinationInstance, sourceInstance)}.handoff-recovery.json`);

/**
 * Return true if any inbound handoff acceptance record exists for `key` (or cannot be safely checked).
 * Fails closed (`true`) on errors or symlinks so an unstarted check never treats uncertain evidence as unstarted.
 */
export function hasAnyHandoffClaim(
	sessionDir: string,
	entry: Pick<AgentLaunch, "predecessor" | "inbound_edges">,
	key: string,
): boolean {
	try {
		const inbound = inboundEdgesOf(entry);
		if (inbound.length === 0) return false;
		if (pathEntryExists(handoffClaimPath(sessionDir, key))) return true;
		for (const src of inbound) {
			if (pathEntryExists(handoffClaimPath(sessionDir, key, src))) return true;
		}
		if (entry.predecessor && pathEntryExists(handoffClaimPath(sessionDir, key, entry.predecessor))) return true;
		return false;
	} catch {
		return true;
	}
}

export const handoffSourceScope = (config: Pick<WorkerConfig, "topology" | "predecessor" | "review_plan" | "succession">, sourceInstance?: string): string | undefined =>
	config.succession ? (sourceInstance ?? config.predecessor ?? config.succession.predecessor_instance_id) : (config.topology === "graph" || config.review_plan ? (sourceInstance ?? config.predecessor) : undefined);

export type HandoffTransport = "coms" | "pane_fallback" | "failed" | "skipped";

export interface HandoffEnd { node_id: string; attempt_id: string; instance_id: string }
export interface HandoffOffer {
	version: 1;
	handoff_id: string;
	run_id: string;
	state: "offered" | "queued";
	source: HandoffEnd & { persona_name: string };
	destination: HandoffEnd;
	/** sha256 of the canonical saved result: exactly the input the destination is being handed. */
	input_digest: string;
	result_path: string;
	offered_at: string;
	queued_at?: string;
	/** Transport outcome recorded by the sender (`coms` or `pane_fallback` when queued; `failed` or `skipped` with `transport_reason` when not queued). */
	transport?: HandoffTransport;
	transport_reason?: string;
	/** Absent: the source made the offer. `dispatcher`: the source exited after saving its result, so the dispatcher recorded the same offer from the saved evidence. */
	offered_by?: "dispatcher";
}
export interface HandoffClaim {
	version: 1;
	handoff_id: string;
	state: "accepted";
	run_id: string;
	source: HandoffEnd & { session_id: string };
	destination: HandoffEnd;
	input_digest: string;
	/** This release always backs a modern claim with a durable offer. */
	offer: "matched";
	accepted_at: string;
	/** Absent: the source's own notification. `dispatcher`: the dispatcher re-sent the same handoff (an authorized recovery). */
	delivered_by?: "dispatcher";
}
export interface JoinHandoffSource {
	node_id: string;
	attempt_id: string;
	instance_id: string;
	handoff_id: string;
	input_digest: string;
	session_id?: string;
	delivered_by?: "dispatcher";
}
/** Single exclusive acceptance record for a join node, listing all claimed inbound handoff IDs. */
export interface JoinHandoffClaim {
	version: 1;
	kind: "join";
	state: "accepted";
	run_id: string;
	destination: HandoffEnd;
	handoff_ids: string[];
	sources: JoinHandoffSource[];
	accepted_at: string;
}
/** The original release's receipt: it recorded that a handoff was consumed, but not which one. */
export interface LegacyHandoffClaim { task_id: string; token: string; predecessor: string; sender_session: string }

export type RejectionKind = "sender" | "run" | "offer" | "destination" | "attempt" | "input" | "conflict";
/** A `notification` rejection refuses one message (the offer may still be fine); an `integrity` rejection means the handoff itself cannot be accepted. */
export type RejectionSeverity = "notification" | "integrity";
export interface HandoffRejection { at: string; kind: RejectionKind; severity: RejectionSeverity; reason: string; handoff_id?: string }

/** The input a handoff transfers: the digest of the saved result, which is also what the upstream index records as its `result_hash`. */
export const inputDigest = (result: unknown): string => sha256Text(canonicalJson(result));

/** Bound to the run, the source attempt, the destination node (and attempt) and the exact input. */
export function handoffId(parts: { run_id: string; source_attempt_id: string; destination_node_id: string; destination_attempt_id: string; input_digest: string }): string {
	return `h-${createHash("sha256").update(canonicalJson(parts)).digest("hex").slice(0, 32)}`;
}

function end(value: unknown, field: string): HandoffEnd {
	if (!isRecord(value)) throw new Error(`${field} is missing`);
	return { node_id: nonEmpty(value.node_id, `${field}.node_id`), attempt_id: nonEmpty(value.attempt_id, `${field}.attempt_id`), instance_id: nonEmpty(value.instance_id, `${field}.instance_id`) };
}

export interface HandoffIdentityExpectation {
	run_id?: string;
	source_instance_id?: string;
	destination?: { node_id?: string; instance_id?: string; attempt_id?: string };
}

function assertHandoffIdentity(what: string, record: { run_id: string; source: { instance_id: string }; destination: HandoffEnd }, expected?: HandoffIdentityExpectation): void {
	if (!expected) return;
	if (expected.run_id !== undefined && record.run_id !== expected.run_id) {
		throw new Error(`${what} identity mismatch (run_id ${JSON.stringify(record.run_id)}, expected ${JSON.stringify(expected.run_id)})`);
	}
	if (expected.source_instance_id !== undefined && record.source.instance_id !== expected.source_instance_id) {
		throw new Error(`${what} identity mismatch (source ${JSON.stringify(record.source.instance_id)}, expected ${JSON.stringify(expected.source_instance_id)})`);
	}
	if (expected.destination?.instance_id !== undefined && record.destination.instance_id !== expected.destination.instance_id) {
		throw new Error(`${what} identity mismatch (destination instance ${JSON.stringify(record.destination.instance_id)}, expected ${JSON.stringify(expected.destination.instance_id)})`);
	}
	if (expected.destination?.node_id !== undefined && record.destination.node_id !== expected.destination.node_id) {
		throw new Error(`${what} identity mismatch (destination node ${JSON.stringify(record.destination.node_id)}, expected ${JSON.stringify(expected.destination.node_id)})`);
	}
	if (expected.destination?.attempt_id !== undefined && record.destination.attempt_id !== expected.destination.attempt_id) {
		throw new Error(`${what} identity mismatch (destination attempt ${JSON.stringify(record.destination.attempt_id)}, expected ${JSON.stringify(expected.destination.attempt_id)})`);
	}
}

/** What an offer must be bound to for a given destination to act on it. */
export interface OfferExpectation { run_id: string; source_instance_id: string; source_attempt_id?: string; destination: { node_id: string; instance_id: string; attempt_id?: string }; input_digest: string }
/** The first way the offer is not for this run, source, destination, attempt and input; undefined when it is. Shared by the destination's admission and the dispatcher's recovery. */
export function offerMismatch(found: HandoffOffer, expected: OfferExpectation): { kind: RejectionKind; reason: string } | undefined {
	if (found.run_id !== expected.run_id) return { kind: "run", reason: `the offer was made for run ${found.run_id}, not ${expected.run_id}` };
	if (found.source.instance_id !== expected.source_instance_id) return { kind: "sender", reason: `the offer is from ${found.source.instance_id}, not ${expected.source_instance_id}` };
	const destination = expected.destination;
	if (found.destination.instance_id !== destination.instance_id || found.destination.node_id !== destination.node_id) return { kind: "destination", reason: `the offer is addressed to destination node ${found.destination.node_id} (${found.destination.instance_id}), not ${destination.node_id} (${destination.instance_id})` };
	if (destination.attempt_id !== undefined && found.destination.attempt_id !== destination.attempt_id) return { kind: "attempt", reason: `the offer is for destination attempt ${found.destination.attempt_id}, not ${destination.attempt_id}` };
	if (found.source.attempt_id !== expected.source_attempt_id) return { kind: "attempt", reason: `the offer is for source attempt ${found.source.attempt_id}, but the saved result is from attempt ${expected.source_attempt_id ?? "(none)"}` };
	if (found.input_digest !== expected.input_digest) return { kind: "input", reason: `the saved input changed after it was offered (offered digest ${found.input_digest}, saved result ${expected.input_digest})` };
	const expectedId = handoffId({ run_id: expected.run_id, source_attempt_id: found.source.attempt_id, destination_node_id: destination.node_id, destination_attempt_id: found.destination.attempt_id, input_digest: expected.input_digest });
	if (found.handoff_id !== expectedId) return { kind: "conflict", reason: `the offer's handoff ID ${found.handoff_id} is not the one bound to this run, attempts and input (${expectedId})` };
	return undefined;
}

/** Validate a persisted offer at the read boundary. */
export function parseHandoffOffer(raw: unknown, expected?: HandoffIdentityExpectation): HandoffOffer {
	if (!isRecord(raw)) throw new Error("malformed handoff offer");
	checkVersion(raw.version, "handoff offer", false, "", READABLE_RECORD_VERSIONS);
	if (raw.state !== "offered" && raw.state !== "queued") throw new Error("malformed handoff offer (state)");
	if (raw.transport !== undefined && !["coms", "pane_fallback", "failed", "skipped"].includes(raw.transport as string)) {
		throw new Error("malformed handoff offer (transport)");
	}
	if (raw.transport_reason !== undefined && typeof raw.transport_reason !== "string") {
		throw new Error("malformed handoff offer (transport_reason)");
	}
	const source = end(raw.source, "source");
	const digest = nonEmpty(raw.input_digest, "input_digest");
	if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("malformed handoff offer (input_digest)");
	const parsed = { ...raw, source: { ...source, persona_name: nonEmpty((raw.source as Record<string, unknown>).persona_name, "source.persona_name") }, destination: end(raw.destination, "destination"), handoff_id: nonEmpty(raw.handoff_id, "handoff_id"), run_id: nonEmpty(raw.run_id, "run_id"), input_digest: digest, result_path: nonEmpty(raw.result_path, "result_path"), offered_at: nonEmpty(raw.offered_at, "offered_at") } as HandoffOffer;
	assertHandoffIdentity("handoff offer", parsed, expected);
	return parsed;
}

/** Validate a persisted acceptance. The original release's receipt (no version) is returned as is: it proves consumption, not which handoff. */
export function parseHandoffClaim(raw: unknown, expected?: HandoffIdentityExpectation): HandoffClaim | LegacyHandoffClaim {
	if (!isRecord(raw)) throw new Error("malformed handoff acceptance");
	if (raw.version === undefined) {
		if (typeof raw.task_id !== "string" || typeof raw.predecessor !== "string") throw new Error("malformed handoff acceptance");
		if (expected?.run_id !== undefined && raw.task_id !== expected.run_id) {
			throw new Error(`handoff acceptance identity mismatch (task_id ${JSON.stringify(raw.task_id)}, expected ${JSON.stringify(expected.run_id)})`);
		}
		if (expected?.source_instance_id !== undefined && raw.predecessor !== expected.source_instance_id) {
			throw new Error(`handoff acceptance identity mismatch (predecessor ${JSON.stringify(raw.predecessor)}, expected ${JSON.stringify(expected.source_instance_id)})`);
		}
		return raw as unknown as LegacyHandoffClaim;
	}
	checkVersion(raw.version, "handoff acceptance", false, "", READABLE_RECORD_VERSIONS);
	if (raw.state !== "accepted" || raw.offer !== "matched") throw new Error("malformed handoff acceptance (state)");
	const source = end(raw.source, "source");
	const digest = nonEmpty(raw.input_digest, "input_digest");
	if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("malformed handoff acceptance (input_digest)");
	const parsed = { ...raw, source: { ...source, session_id: nonEmpty((raw.source as Record<string, unknown>).session_id, "source.session_id") }, destination: end(raw.destination, "destination"), handoff_id: nonEmpty(raw.handoff_id, "handoff_id"), run_id: nonEmpty(raw.run_id, "run_id"), input_digest: digest, accepted_at: nonEmpty(raw.accepted_at, "accepted_at") } as HandoffClaim;
	assertHandoffIdentity("handoff acceptance", parsed, expected);
	return parsed;
}
/**
 * Admission evidence for the bound fallback that disagrees with the committed escalation: an offer or acceptance that the protocol's own parsers reject,
 * names another handoff or identity, a legacy receipt, or an acceptance whose input digest differs from the offer's. Such evidence never proves admission
 * and never permits replay or release; it can only leave the escalation uncertain. Settled escalations (completed or failed) are not re-judged.
 */
export function contradictoryAdmissionReason(dir: string, plan: ReviewPlan | undefined, esc: EscalationRecord): string | undefined {
	if (escalationSettled(esc.phase)) return undefined;
	const attempt = attemptKey(plan, esc.fallback_instance_id, esc.fallback_attempt);
	const expected: HandoffIdentityExpectation = {
		run_id: esc.run_id,
		source_instance_id: esc.reviewer,
		destination: { instance_id: esc.fallback_instance_id, attempt_id: attempt },
	};
	return contradictoryOfferClaimReason({
		phase: esc.phase,
		handoffId: esc.handoff_id,
		offerPath: handoffOfferPath(dir, attempt, esc.reviewer),
		claimPath: handoffClaimPath(dir, attempt, esc.reviewer),
		parseOffer: raw => parseHandoffOffer(raw, expected),
		parseClaim: raw => {
			const claim = parseHandoffClaim(raw, expected);
			return isLegacyClaim(claim) ? { legacy: true } : { handoff_id: claim.handoff_id, input_digest: claim.input_digest };
		},
		labelPrefix: "Fallback",
		noun: "escalation",
	});
}

/** Contradictory or interrupted admission evidence for a node-failure succession record. */
export function contradictoryNodeSuccessionReason(dir: string, hasReviewPlan: boolean, record: SuccessionRecord): string | undefined {
	const key = successionOutcomeKey(record, hasReviewPlan);
	const expected: HandoffIdentityExpectation = {
		run_id: record.run_id,
		source_instance_id: record.predecessor_instance_id,
		destination: { node_id: record.node_id, instance_id: record.successor_instance_id, attempt_id: record.successor_attempt_id },
	};
	return contradictoryOfferClaimReason({
		phase: record.phase,
		handoffId: record.handoff_id,
		offerPath: handoffOfferPath(dir, key, record.predecessor_instance_id),
		claimPath: handoffClaimPath(dir, key, record.predecessor_instance_id),
		parseOffer: raw => parseHandoffOffer(raw, expected),
		parseClaim: raw => {
			const claim = parseHandoffClaim(raw, expected);
			return isLegacyClaim(claim) ? { legacy: true } : { handoff_id: claim.handoff_id, input_digest: claim.input_digest };
		},
		labelPrefix: "Succession",
		noun: "succession",
	});
}

/** Why an unsettled node-failure succession must fail closed as uncertain. */
export function uncertainNodeSuccessionReason(dir: string, hasReviewPlan: boolean, record: SuccessionRecord, runLockHeld: boolean): string | undefined {
	const key = successionOutcomeKey(record, hasReviewPlan);
	return contradictoryNodeSuccessionReason(dir, hasReviewPlan, record)
		?? interruptedSuccessionReason(
			dir,
			record.successor_instance_id,
			record.phase,
			runLockHeld,
			existsSync(handoffClaimPath(dir, key, record.predecessor_instance_id)),
			{ prevLabel: "previous agent", targetLabel: "successor" },
		);
}

/** Publish the durable handoff offer whose source is the committed node-failure succession record. */
export function writeNodeSuccessionOffer(dir: string, hasReviewPlan: boolean, record: SuccessionRecord, now = new Date().toISOString()): HandoffOffer {
	const key = successionOutcomeKey(record, hasReviewPlan);
	const offer: HandoffOffer = {
		version: 1,
		handoff_id: record.handoff_id,
		run_id: record.run_id,
		state: "offered",
		source: {
			node_id: record.node_id,
			persona_name: record.predecessor_persona,
			attempt_id: record.predecessor_attempt_id,
			instance_id: record.predecessor_instance_id,
		},
		destination: {
			node_id: record.node_id,
			attempt_id: record.successor_attempt_id,
			instance_id: record.successor_instance_id,
		},
		input_digest: record.input_digest,
		result_path: successionRecordPath(dir, record.root_instance_id, record.sequence),
		offered_at: now,
		offered_by: "dispatcher",
	};
	const path = handoffOfferPath(dir, key, record.predecessor_instance_id);
	if (publishExclusive(path, JSON.stringify(offer, null, 2) + "\n")) return offer;
	const existing = parseHandoffOffer(readJson<unknown>(path));
	if (existing.handoff_id !== offer.handoff_id) {
		throw new Error(`A different handoff (${existing.handoff_id}) was already offered to ${record.successor_instance_id}; refusing to replace it with ${offer.handoff_id}`);
	}
	return existing;
}

/** Wake-up notification text for a node-failure succession offer. */
export function nodeSuccessionNotification(token: string, runId: string, offer: HandoffOffer): string {
	return [
		`bootstrap-handoff:${token}:${offer.source.instance_id}`,
		`handoff-id: ${offer.handoff_id}`,
		`input-digest: ${offer.input_digest}`,
		`Run: ${runId}. Succession destination attempt: ${offer.destination.attempt_id}. Source record: ${offer.result_path}`,
		`Read and claim the offered succession handoff for ${offer.destination.attempt_id} before working.`,
	].join("\n");
}

export type NodeSuccessionOfferDecision =
	| { outcome: "proceed"; offer: HandoffOffer; record: SuccessionRecord; input_digest: string }
	| { outcome: "duplicate"; claim: HandoffClaim | LegacyHandoffClaim }
	| { outcome: "reject"; rejection: HandoffRejection };

/** Deterministic input digest for a failure/unreachable-triggered persona-fallback offer (ADR 0003). */
export function escalationFailureInputDigest(esc: Pick<EscalationRecord, "version" | "run_id" | "reviewer" | "target" | "fallback_instance_id" | "fallback_attempt" | "trigger_kind" | "trigger_instance_id" | "trigger_builder_attempt_id">): string {
	return sha256Text(canonicalJson({
		version: esc.version,
		run_id: esc.run_id,
		reviewer: esc.reviewer,
		target: esc.target,
		fallback_instance_id: esc.fallback_instance_id,
		fallback_attempt: esc.fallback_attempt,
		trigger_kind: esc.trigger_kind ?? "failure",
		trigger_instance_id: esc.trigger_instance_id ?? esc.target,
		trigger_builder_attempt_id: esc.trigger_builder_attempt_id ?? `${esc.target}.1`,
	}));
}

/** Publish the durable handoff offer whose source is the committed failure/unreachable EscalationRecord. */
export function writeEscalationFailureOffer(
	dir: string,
	loop: ReviewLoop,
	esc: EscalationRecord,
	now = new Date().toISOString(),
): HandoffOffer {
	const sourceInstance = esc.trigger_instance_id ?? esc.target;
	const sourceAttemptId = esc.trigger_builder_attempt_id ?? `${esc.target}.1`;
	const fbAttemptId = `${esc.fallback_instance_id}.${esc.fallback_attempt}`;
	const offer: HandoffOffer = {
		version: 1,
		handoff_id: esc.handoff_id,
		run_id: esc.run_id,
		state: "offered",
		source: {
			node_id: loop.on_reject,
			persona_name: readRootWorkerConfigSafe(dir, loop.target)?.persona_name ?? loop.target,
			attempt_id: sourceAttemptId,
			instance_id: sourceInstance,
		},
		destination: {
			node_id: loop.on_reject,
			attempt_id: fbAttemptId,
			instance_id: esc.fallback_instance_id,
		},
		input_digest: escalationFailureInputDigest(esc),
		result_path: escalationPath(dir, esc.reviewer),
		offered_at: now,
		offered_by: "dispatcher",
	};
	const path = handoffOfferPath(dir, fbAttemptId, sourceInstance);
	if (publishExclusive(path, JSON.stringify(offer, null, 2) + "\n")) return offer;
	const existing = parseHandoffOffer(readJson<unknown>(path));
	if (existing.handoff_id !== offer.handoff_id) {
		throw new Error(`A different handoff (${existing.handoff_id}) was already offered to ${esc.fallback_instance_id}; refusing to replace it with ${offer.handoff_id}`);
	}
	return existing;
}

/** Wake-up notification text for a failure/unreachable-triggered persona-fallback offer. */
export function escalationFailureNotification(token: string, runId: string, offer: HandoffOffer): string {
	return [
		`bootstrap-handoff:${token}:${offer.source.instance_id}`,
		`handoff-id: ${offer.handoff_id}`,
		`input-digest: ${offer.input_digest}`,
		`Run: ${runId}. Persona fallback destination attempt: ${offer.destination.attempt_id}. Source record: ${offer.result_path}`,
		`Read and claim the offered persona-fallback handoff for ${offer.destination.attempt_id} before working.`,
	].join("\n");
}

export type EscalationFailureOfferDecision =
	| { outcome: "proceed"; offer: HandoffOffer; record: EscalationRecord; input_digest: string }
	| { outcome: "duplicate"; claim: HandoffClaim | LegacyHandoffClaim }
	| { outcome: "reject"; rejection: HandoffRejection };

/**
 * Validate a failure/unreachable-triggered persona-fallback offer strictly against its committed
 * EscalationRecord (ADR 0003). No reviewer wrote an offer because the builder exhausted without approval.
 */
export function evaluateEscalationFailureOffer(input: { config: WorkerConfig; loop: ReviewLoop; content: string }): EscalationFailureOfferDecision {
	const { config, loop, content } = input;
	let esc: EscalationRecord | undefined;
	try {
		esc = readEscalation(config.session_dir, config.task_id, loop);
	} catch (error) {
		return reject("offer", "integrity", `the committed escalation record is unusable: ${errorMessage(error)}`) as EscalationFailureOfferDecision;
	}
	if (!esc || (esc.trigger_kind !== "failure" && esc.trigger_kind !== "unreachable")) {
		return reject("offer", "integrity", `there is no failure/unreachable escalation record for ${config.instance_id}`) as EscalationFailureOfferDecision;
	}
	const sourceInstance = esc.trigger_instance_id ?? esc.target;
	if (!content.includes(`bootstrap-handoff:${config.token}:${sourceInstance}`)) {
		return reject("run", "notification", `the notification is not for this run's escalation handoff from ${sourceInstance} (token mismatch)`) as EscalationFailureOfferDecision;
	}
	const notified = parseNotification(content);
	const key = `${esc.fallback_instance_id}.${esc.fallback_attempt}`;
	const offerFile = handoffOfferPath(config.session_dir, key, sourceInstance);
	const claimFile = handoffClaimPath(config.session_dir, key, sourceInstance);
	let claim: HandoffClaim | LegacyHandoffClaim | undefined;
	try {
		if (existsSync(claimFile)) {
			claim = parseHandoffClaim(readJson<unknown>(claimFile), {
				run_id: config.task_id,
				source_instance_id: sourceInstance,
				destination: { instance_id: config.instance_id, node_id: config.node_id, attempt_id: config.attempt_id },
			});
		}
	} catch (error) {
		return reject("conflict", "integrity", `the recorded acceptance is unusable: ${errorMessage(error)}; it was not reset`) as EscalationFailureOfferDecision;
	}
	if (claim) {
		const accepted = isLegacyClaim(claim) ? undefined : claim.handoff_id;
		const named = notified.handoff_id ?? esc.handoff_id;
		if (accepted && named && named !== accepted) {
			return reject("conflict", "notification", `handoff ${named} cannot be accepted: handoff ${accepted} was already accepted for ${config.instance_id}`, named) as EscalationFailureOfferDecision;
		}
		return { outcome: "duplicate", claim };
	}
	let offer: HandoffOffer | undefined;
	try {
		offer = existsSync(offerFile) ? parseHandoffOffer(readJson<unknown>(offerFile)) : undefined;
	} catch (error) {
		return reject("offer", "integrity", `the escalation handoff offer is unusable: ${errorMessage(error)}`) as EscalationFailureOfferDecision;
	}
	if (!offer) {
		return reject("offer", "notification", `there is no escalation handoff offer for ${config.instance_id}; the notification alone cannot authorize work`) as EscalationFailureOfferDecision;
	}
	if (esc.phase === "failed" || esc.phase === "uncertain" || esc.phase === "completed") {
		return reject("conflict", "integrity", `escalation record for ${esc.fallback_instance_id} is ${esc.phase} and cannot be claimed`, offer.handoff_id) as EscalationFailureOfferDecision;
	}
	const expectedDigest = escalationFailureInputDigest(esc);
	if (offer.run_id !== config.task_id || offer.handoff_id !== esc.handoff_id ||
		offer.destination.instance_id !== config.instance_id || offer.destination.attempt_id !== config.attempt_id ||
		offer.input_digest !== expectedDigest || offer.source.instance_id !== sourceInstance) {
		return reject("input", "integrity", `escalation handoff offer disagrees with committed escalation record for ${config.instance_id}`, offer.handoff_id) as EscalationFailureOfferDecision;
	}
	if (notified.handoff_id && notified.handoff_id !== offer.handoff_id) {
		return reject("offer", "notification", `notification names handoff ${notified.handoff_id}, but offer is ${offer.handoff_id}`, notified.handoff_id) as EscalationFailureOfferDecision;
	}
	return { outcome: "proceed", offer, record: esc, input_digest: expectedDigest };
}

/**
 * Validate a node-failure succession offer strictly against its committed SuccessionRecord (ADR 0003).
 * Does not read a predecessor result.json because the committed succession record IS the offer's source.
 */
export function evaluateNodeSuccessionOffer(input: { config: WorkerConfig; content: string }): NodeSuccessionOfferDecision {
	const { config, content } = input;
	const binding = config.succession;
	if (!binding) return reject("offer", "integrity", "worker config has no succession binding") as NodeSuccessionOfferDecision;
	if (!content.includes(`bootstrap-handoff:${config.token}:${binding.predecessor_instance_id}`)) {
		return reject("run", "notification", `the notification is not for this run's succession handoff from ${binding.predecessor_instance_id} (token mismatch)`) as NodeSuccessionOfferDecision;
	}
	const notified = parseNotification(content);
	const key = attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id));
	const offerFile = handoffOfferPath(config.session_dir, key, binding.predecessor_instance_id);
	const claimFile = handoffClaimPath(config.session_dir, key, binding.predecessor_instance_id);
	let claim: HandoffClaim | LegacyHandoffClaim | undefined;
	try {
		if (existsSync(claimFile)) {
			claim = parseHandoffClaim(readJson<unknown>(claimFile), {
				run_id: config.task_id,
				source_instance_id: binding.predecessor_instance_id,
				destination: { instance_id: config.instance_id, node_id: config.node_id, attempt_id: config.attempt_id },
			});
		}
	} catch (error) {
		return reject("conflict", "integrity", `the recorded acceptance is unusable: ${errorMessage(error)}; it was not reset`) as NodeSuccessionOfferDecision;
	}
	if (claim) {
		const accepted = isLegacyClaim(claim) ? undefined : claim.handoff_id;
		const named = notified.handoff_id ?? binding.handoff_id;
		if (accepted && named && named !== accepted) {
			return reject("conflict", "notification", `handoff ${named} cannot be accepted: handoff ${accepted} was already accepted for ${config.instance_id}`, named) as NodeSuccessionOfferDecision;
		}
		return { outcome: "duplicate", claim };
	}
	let offer: HandoffOffer | undefined;
	try {
		offer = existsSync(offerFile) ? parseHandoffOffer(readJson<unknown>(offerFile)) : undefined;
	} catch (error) {
		return reject("offer", "integrity", `the succession handoff offer is unusable: ${errorMessage(error)}`) as NodeSuccessionOfferDecision;
	}
	if (!offer) {
		return reject("offer", "notification", `there is no succession handoff offer for ${config.instance_id}; the notification alone cannot authorize work`) as NodeSuccessionOfferDecision;
	}
	let record: SuccessionRecord | undefined;
	try {
		record = readNodeSuccession(config.session_dir, config.task_id, binding.root_instance_id, binding.sequence);
	} catch (error) {
		return reject("offer", "integrity", `the committed succession record is unusable: ${errorMessage(error)}`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	if (!record) {
		return reject("offer", "integrity", `there is no committed succession record for ${binding.root_instance_id} sequence ${binding.sequence}`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	if (record.phase === "failed" || record.phase === "uncertain" || record.phase === "completed") {
		return reject("conflict", "integrity", `succession record for ${record.successor_instance_id} is ${record.phase} and cannot be claimed`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	if (record.node_id !== config.node_id ||
		record.predecessor_instance_id !== binding.predecessor_instance_id ||
		record.predecessor_attempt_id !== binding.predecessor_attempt_id ||
		record.successor_instance_id !== config.instance_id ||
		record.successor_attempt_id !== config.attempt_id ||
		record.handoff_id !== binding.handoff_id ||
		record.input_digest !== binding.input_digest) {
		return reject("conflict", "integrity", `succession binding disagrees with committed record for ${config.instance_id}`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	const expectedDigest = successionOfferDigest(record);
	if (expectedDigest !== record.input_digest) {
		return reject("input", "integrity", `committed succession record digest mismatch for ${config.instance_id}`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	const mismatch = offerMismatch(offer, {
		run_id: config.task_id,
		source_instance_id: record.predecessor_instance_id,
		source_attempt_id: record.predecessor_attempt_id,
		destination: { node_id: config.node_id, instance_id: config.instance_id, attempt_id: config.attempt_id },
		input_digest: record.input_digest,
	});
	if (mismatch) return reject(mismatch.kind, "integrity", mismatch.reason, offer.handoff_id) as NodeSuccessionOfferDecision;
	if (offer.handoff_id !== record.handoff_id) {
		return reject("conflict", "integrity", `succession offer handoff ${offer.handoff_id} does not match committed ${record.handoff_id}`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	if (notified.handoff_id !== undefined && notified.handoff_id !== offer.handoff_id) {
		return reject("conflict", "notification", `the notification names handoff ${notified.handoff_id}, but the offer is ${offer.handoff_id}`, notified.handoff_id) as NodeSuccessionOfferDecision;
	}
	if (notified.input_digest !== undefined && notified.input_digest !== offer.input_digest) {
		return reject("input", "notification", `the notification carries input digest ${notified.input_digest}, but the offer is for ${offer.input_digest}`, offer.handoff_id) as NodeSuccessionOfferDecision;
	}
	return { outcome: "proceed", offer, record, input_digest: record.input_digest };
}

/** Exclusively claim a validated node-failure succession offer before any model/tool work. */
export function claimNodeSuccessionOffer(
	config: WorkerConfig,
	proceed: Extract<NodeSuccessionOfferDecision, { outcome: "proceed" }>,
	senderSession = "succession",
	now = new Date().toISOString(),
): { outcome: "accepted"; claim: HandoffClaim } | { outcome: "duplicate"; claim: HandoffClaim | LegacyHandoffClaim } {
	const key = attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id));
	const path = handoffClaimPath(config.session_dir, key, proceed.offer.source.instance_id);
	const claim: HandoffClaim = {
		version: 1,
		handoff_id: proceed.offer.handoff_id,
		state: "accepted",
		run_id: config.task_id,
		source: {
			node_id: proceed.offer.source.node_id,
			attempt_id: proceed.offer.source.attempt_id,
			instance_id: proceed.offer.source.instance_id,
			session_id: senderSession,
		},
		destination: proceed.offer.destination,
		input_digest: proceed.input_digest,
		offer: "matched",
		accepted_at: now,
		delivered_by: "dispatcher",
	};
	if (publishExclusive(path, JSON.stringify(claim, null, 2) + "\n")) return { outcome: "accepted", claim };
	return { outcome: "duplicate", claim: parseHandoffClaim(readJson<unknown>(path)) };
}

/** Why an unsettled escalation must be treated as uncertain: contradictory admission evidence, or an interrupted transition (see interruptedEscalationReason). */
export function uncertainEscalationReason(dir: string, plan: ReviewPlan | undefined, esc: EscalationRecord, runLockHeld: boolean): string | undefined {
	const attempt = attemptKey(plan, esc.fallback_instance_id, esc.fallback_attempt);
	return contradictoryAdmissionReason(dir, plan, esc)
		?? interruptedEscalationReason(dir, esc, runLockHeld, existsSync(handoffClaimPath(dir, attempt, esc.reviewer)));
}

export const isLegacyClaim = (claim: HandoffClaim | LegacyHandoffClaim): claim is LegacyHandoffClaim => !("version" in claim);

export function isJoinClaim(raw: unknown): raw is JoinHandoffClaim {
	return isRecord(raw) && raw.kind === "join";
}

export function parseJoinHandoffClaim(raw: unknown, expected?: HandoffIdentityExpectation): JoinHandoffClaim {
	if (!isRecord(raw) || raw.kind !== "join") throw new Error("malformed join handoff acceptance");
	checkVersion(raw.version, "join handoff acceptance", false, "", READABLE_RECORD_VERSIONS);
	if (raw.state !== "accepted") throw new Error("malformed join handoff acceptance (state)");
	const run_id = nonEmpty(raw.run_id, "run_id");
	const destination = end(raw.destination, "destination");
	const accepted_at = nonEmpty(raw.accepted_at, "accepted_at");
	if (!Array.isArray(raw.handoff_ids) || raw.handoff_ids.length < 2) throw new Error("malformed join handoff acceptance (handoff_ids)");
	const handoff_ids = raw.handoff_ids.map((id, i) => nonEmpty(id, `handoff_ids[${i}]`));
	if (!Array.isArray(raw.sources) || raw.sources.length !== handoff_ids.length) throw new Error("malformed join handoff acceptance (sources)");
	const sources: JoinHandoffSource[] = raw.sources.map((src, i) => {
		if (!isRecord(src)) throw new Error(`malformed join handoff acceptance (sources[${i}])`);
		const digest = nonEmpty(src.input_digest, `sources[${i}].input_digest`);
		if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`malformed join handoff acceptance (sources[${i}].input_digest)`);
		return {
			node_id: nonEmpty(src.node_id, `sources[${i}].node_id`),
			attempt_id: nonEmpty(src.attempt_id, `sources[${i}].attempt_id`),
			instance_id: nonEmpty(src.instance_id, `sources[${i}].instance_id`),
			handoff_id: nonEmpty(src.handoff_id, `sources[${i}].handoff_id`),
			input_digest: digest,
			...(typeof src.session_id === "string" && src.session_id ? { session_id: src.session_id } : {}),
			...(src.delivered_by === "dispatcher" ? { delivered_by: "dispatcher" as const } : {}),
		};
	});
	if (expected?.run_id !== undefined && run_id !== expected.run_id) {
		throw new Error(`join handoff acceptance identity mismatch (run_id ${JSON.stringify(run_id)}, expected ${JSON.stringify(expected.run_id)})`);
	}
	if (expected?.destination?.instance_id !== undefined && destination.instance_id !== expected.destination.instance_id) {
		throw new Error(`join handoff acceptance identity mismatch (destination instance ${JSON.stringify(destination.instance_id)}, expected ${JSON.stringify(expected.destination.instance_id)})`);
	}
	if (expected?.destination?.node_id !== undefined && destination.node_id !== expected.destination.node_id) {
		throw new Error(`join handoff acceptance identity mismatch (destination node ${JSON.stringify(destination.node_id)}, expected ${JSON.stringify(expected.destination.node_id)})`);
	}
	if (expected?.destination?.attempt_id !== undefined && destination.attempt_id !== expected.destination.attempt_id) {
		throw new Error(`join handoff acceptance identity mismatch (destination attempt ${JSON.stringify(destination.attempt_id)}, expected ${JSON.stringify(expected.destination.attempt_id)})`);
	}
	if (expected?.source_instance_id !== undefined && !sources.some(s => s.instance_id === expected.source_instance_id)) {
		throw new Error(`join handoff acceptance identity mismatch (source ${JSON.stringify(expected.source_instance_id)} not in sources)`);
	}
	return { version: 1, kind: "join", state: "accepted", run_id, destination, handoff_ids, sources, accepted_at };
}

export function parseHandoffRejections(raw: unknown): HandoffRejection[] {
	if (!isRecord(raw) || !Array.isArray(raw.rejections)) throw new Error("malformed handoff rejections");
	checkVersion(raw.version, "handoff rejections", false, "", READABLE_RECORD_VERSIONS);
	return raw.rejections.map(entry => {
		if (!isRecord(entry) || typeof entry.reason !== "string" || typeof entry.kind !== "string") throw new Error("malformed handoff rejections");
		return entry as unknown as HandoffRejection;
	});
}

/** One redelivery attempt by the dispatcher. Transport is never acceptance. */
export interface HandoffRetry { seq: number; at: string; sender_session: string; transport: "pending" | "in_progress" | "acknowledged" | "pane_fallback" | "skipped" | "failed"; acknowledged_at?: string; error?: string }
/** The dispatcher's redeliveries of one logical handoff. Written only by the dispatcher, under the run lock. */
export interface HandoffRecovery {
	version: 1;
	run_id: string;
	handoff_id: string;
	input_digest: string;
	source: string;
	destination: string;
	retries: HandoffRetry[];
}
export function parseHandoffRecovery(raw: unknown): HandoffRecovery {
	if (!isRecord(raw)) throw new Error("malformed handoff recovery record");
	checkVersion(raw.version, "handoff recovery record", false, "", READABLE_RECORD_VERSIONS);
	if (!Array.isArray(raw.retries)) throw new Error("malformed handoff recovery record (retries)");
	const retries = raw.retries.map(entry => {
		if (!isRecord(entry) || !Number.isInteger(entry.seq) || typeof entry.at !== "string" || typeof entry.sender_session !== "string" || !["pending", "in_progress", "acknowledged", "pane_fallback", "skipped", "failed"].includes(entry.transport as string)) throw new Error("malformed handoff recovery record (retry)");
		return entry as unknown as HandoffRetry;
	});
	return { ...raw, handoff_id: nonEmpty(raw.handoff_id, "handoff_id"), run_id: nonEmpty(raw.run_id, "run_id"), input_digest: nonEmpty(raw.input_digest, "input_digest"), source: nonEmpty(raw.source, "source"), destination: nonEmpty(raw.destination, "destination"), retries } as HandoffRecovery;
}
/** Whether the dispatcher recorded a redelivery of exactly this handoff from exactly this Coms session. Unreadable evidence authorizes nothing. */
function recoverySends(config: WorkerConfig, senderSession: string | undefined, handoffId: string | undefined, sourceInstance = config.predecessor): boolean {
	if (!senderSession || !handoffId || !sourceInstance) return false;
	const path = handoffRecoveryPath(config.session_dir, attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id)), handoffSourceScope(config, sourceInstance));
	try {
		if (!existsSync(path)) return false;
		const record = parseHandoffRecovery(readJson<unknown>(path));
		return record.run_id === config.task_id && record.destination === config.instance_id && record.source === sourceInstance && record.handoff_id === handoffId
			&& record.retries.some(retry => retry.sender_session === senderSession);
	} catch { return false; }
}

// ---- source side ----

/**
 * Offer the saved result to the destination. Idempotent: a retry of the same logical handoff (same run, source attempt, destination and input)
 * finds the existing offer; an offer that disagrees with what is being offered now is refused, never overwritten.
 */
export function offerHandoff(
	config: WorkerConfig,
	completion: WorkerCompletion,
	resultFile: string,
	now = new Date().toISOString(),
	offeredBy?: "dispatcher",
	destinationInstance = config.successor!,
	sourceScope = config.topology === "graph" || config.review_plan ? config.instance_id : undefined,
	destinationAttempt = 1,
): HandoffOffer {
	const destLoop = reviewLoopFor(config.review_plan, destinationInstance);
	const destInputPath = taskInputPath(config.session_dir, attemptKey(config.review_plan, destinationInstance));
	const fallbackTargetInput = !existsSync(destInputPath) && isFallbackInstance(destLoop, destinationInstance)
		? taskInputPath(config.session_dir, attemptKey(config.review_plan, destLoop!.target))
		: destInputPath;
	const input = parseTaskInput(readJson<unknown>(fallbackTargetInput), {
		run_id: config.task_id,
		instance_id: fallbackTargetInput === destInputPath ? destinationInstance : destLoop!.target,
	});
	const destination: HandoffEnd = { node_id: input.identity.node_id, attempt_id: config.review_plan ? `${destinationInstance}.${destinationAttempt}` : input.identity.attempt_id, instance_id: destinationInstance };
	const digest = inputDigest(completion.result);
	const offer: HandoffOffer = {
		version: 1,
		handoff_id: handoffId({ run_id: config.task_id, source_attempt_id: config.attempt_id!, destination_node_id: destination.node_id, destination_attempt_id: destination.attempt_id, input_digest: digest }),
		run_id: config.task_id, state: "offered",
		source: { node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.attempt_id!, instance_id: config.instance_id },
		destination, input_digest: digest, result_path: resultFile, offered_at: now,
		...(offeredBy ? { offered_by: offeredBy } : {}),
	};
	const path = handoffOfferPath(config.session_dir, attemptKey(config.review_plan, destinationInstance, destinationAttempt), sourceScope);
	if (publishExclusive(path, JSON.stringify(offer, null, 2) + "\n")) return offer;
	const existing = parseHandoffOffer(readJson<unknown>(path));
	if (existing.handoff_id !== offer.handoff_id) throw new Error(`A different handoff (${existing.handoff_id}) was already offered to ${destinationInstance}; refusing to replace it with ${offer.handoff_id}`);
	return existing;
}

/** Wake-up transport acknowledged delivery (Coms or pane fallback). Transport only: this is not acceptance. Written by the source alone, and never moves a queued offer back. */
export function markHandoffQueued(
	config: WorkerConfig,
	offer: HandoffOffer,
	now = new Date().toISOString(),
	sourceScope = config.topology === "graph" || config.review_plan ? offer.source.instance_id : undefined,
	transport: "coms" | "pane_fallback" = "coms",
): HandoffOffer {
	if (offer.state === "queued") return offer;
	const { transport_reason: _clearedReason, ...rest } = offer;
	const queued: HandoffOffer = { ...rest, state: "queued", queued_at: now, transport };
	atomicJson(handoffOfferPath(config.session_dir, attemptKey(config.review_plan, offer.destination.instance_id, attemptNumber(offer.destination.attempt_id)), sourceScope), queued);
	return queued;
}

/** Record why an offered handoff was not queued (fallback skipped or transport failed). Never overwrites a queued offer. */
export function recordHandoffTransportOutcome(
	config: WorkerConfig,
	offer: HandoffOffer,
	outcome: { transport: "failed" | "skipped"; reason: string },
	sourceScope = config.topology === "graph" || config.review_plan ? offer.source.instance_id : undefined,
): HandoffOffer {
	if (offer.state === "queued") return offer;
	const updated: HandoffOffer = { ...offer, transport: outcome.transport, transport_reason: outcome.reason };
	atomicJson(handoffOfferPath(config.session_dir, attemptKey(config.review_plan, offer.destination.instance_id, attemptNumber(offer.destination.attempt_id)), sourceScope), updated);
	return updated;
}

/** Best effort: if writing fails, retain the offer identity for the delivery diagnostics. */
export function tryRecordHandoffTransportOutcome(
	config: WorkerConfig,
	offer: HandoffOffer | undefined,
	outcome: { transport: "failed" | "skipped"; reason: string },
	sourceScope?: string,
): HandoffOffer | undefined {
	if (!offer) return undefined;
	try { return recordHandoffTransportOutcome(config, offer, outcome, sourceScope); }
	catch { return offer; }
}

/** The wake-up message: the original marker first (what receivers key on), then the handoff it is about. The destination still verifies it against the durable offer. */
export function handoffNotification(config: WorkerConfig, offer: HandoffOffer | undefined, resultFile: string, failed: boolean): string {
	const destinationAttempt = offer ? attemptNumber(offer.destination.attempt_id) : 1;
	if (offer && destinationAttempt > 1) {
		return `bootstrap-handoff:${config.token}:${config.instance_id}\n` +
			`handoff-id: ${offer.handoff_id}\ninput-digest: ${offer.input_digest}\n` +
			`Run: ${config.task_id}. Destination attempt: ${offer.destination.attempt_id}. Predecessor (${offer.source.attempt_id}) result reference: ${resultFile}\n` +
			(failed ? "The chain is aborted." : `New attempt ${offer.destination.attempt_id}: treat earlier attempts as history, act on the durable predecessor input, and call bootstrap_complete for ${offer.destination.attempt_id}.`);
	}
	return `bootstrap-handoff:${config.token}:${config.instance_id}\n` +
		(offer ? `handoff-id: ${offer.handoff_id}\ninput-digest: ${offer.input_digest}\n` : "") +
		`Run: ${config.task_id}. Predecessor result reference: ${resultFile}\n` +
		(failed ? "The chain is aborted." : "Perform your assigned task using the durable predecessor input, then call bootstrap_complete.");
}

/** An accepted offer proves delivery even if the source never received the transport acknowledgement. */
export function reviewDeliveryClaimed(dir: string, completion: WorkerCompletion, routes: Array<{ instance: string; attempt: number }>): boolean {
	const source = completion.identity;
	if (!source || !routes.length) return false;
	const digest = inputDigest(completion.result);
	const sourceRoot = resolveLadderRootInstance(dir, source.run_id, source.instance_id);
	return routes.every(({ instance, attempt }) => {
		const destinationKey = attemptKey(completion.review_plan, instance, attempt);
		const destinationAttemptId = `${instance}.${attempt}`;
		const file = handoffClaimPath(dir, destinationKey, sourceRoot);
		try {
			const claim = parseHandoffClaim(readJson<unknown>(file), {
				run_id: source.run_id, source_instance_id: sourceRoot,
				destination: { instance_id: instance, attempt_id: destinationAttemptId },
			});
			return !isLegacyClaim(claim) && claim.source.attempt_id === source.attempt_id &&
				claim.input_digest === digest;
		} catch {
			try {
				const joinClaim = parseJoinHandoffClaim(readJson<unknown>(handoffClaimPath(dir, destinationKey)), {
					run_id: source.run_id,
					destination: { instance_id: instance, attempt_id: destinationAttemptId },
				});
				return joinClaim.sources.some(s =>
					s.instance_id === sourceRoot && s.attempt_id === source.attempt_id && s.input_digest === digest,
				);
			} catch { return false; }
		}
	});
}

// ---- destination side ----

/** The fields a handoff notification may carry. Everything in it is a claim to be checked against the durable offer, never an authority. */
export function parseNotification(content: string): { handoff_id?: string; input_digest?: string } {
	return { handoff_id: /^handoff-id: (\S+)$/m.exec(content)?.[1], input_digest: /^input-digest: (\S+)$/m.exec(content)?.[1] };
}

const PANE_WAKE_PATTERN = /^\[BOOTSTRAP_WAKE handoff=([^\s\]]+)\]$/;
const HC_ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * Strip at most one `<hc from="..." [reach="..."]>...</hc>` note wrapper around a wake-up line.
 * Generous about quoted attribute values, strict about tag/quote structure, and never trusts or executes attributes.
 */
function stripSingleHcWakeWrapper(text: string): string | undefined {
	if (!text.startsWith("<hc") || (text[3] !== " " && text[3] !== "\t")) return undefined;
	if (!text.endsWith("</hc>")) return undefined;
	let i = 3;
	let hasFrom = false;
	const seenAttrs = new Set<string>();
	const endLimit = text.length - "</hc>".length;
	while (i < endLimit) {
		while (i < endLimit && (text[i] === " " || text[i] === "\t")) i++;
		if (i >= endLimit) return undefined;
		if (text[i] === ">") {
			if (!hasFrom) return undefined;
			const inner = text.slice(i + 1, endLimit);
			return inner;
		}
		const nameStart = i;
		while (i < endLimit && text[i] !== "=" && text[i] !== " " && text[i] !== "\t" && text[i] !== ">") {
			if (text[i] === "\n" || text[i] === "\r" || text[i] === "\0" || text[i] === "<" || text[i] === '"' || text[i] === "'") return undefined;
			i++;
		}
		const attrName = text.slice(nameStart, i);
		if (!HC_ATTR_NAME.test(attrName) || seenAttrs.has(attrName)) return undefined;
		seenAttrs.add(attrName);
		if (text[i] !== "=") return undefined;
		i++;
		if (text[i] !== '"') return undefined;
		i++;
		const closeQuote = text.indexOf('"', i);
		if (closeQuote === -1 || closeQuote >= endLimit) return undefined;
		const attrVal = text.slice(i, closeQuote);
		if (/[\r\n\0]/.test(attrVal)) return undefined;
		if (attrName === "from") hasFrom = true;
		i = closeQuote + 1;
		if (i < endLimit && text[i] !== " " && text[i] !== "\t" && text[i] !== ">") return undefined;
	}
	return undefined;
}

/** Format the exact single-line pane wake-up `[BOOTSTRAP_WAKE handoff=<handoff_id>]`. */
export function formatPaneWakeLine(handoffId: string): string {
	return `[BOOTSTRAP_WAKE handoff=${handoffId}]`;
}
/**
 * Match the exact single-line wake-up `[BOOTSTRAP_WAKE handoff=<handoff_id>]`, either bare or inside
 * at most one `<hc from="..." [reach="..."]>...</hc>` wrapper. Anything else returns `undefined`.
 */
export function parsePaneWakeLine(text: string): string | undefined {
	const bare = PANE_WAKE_PATTERN.exec(text)?.[1];
	if (bare) return bare;
	const unwrapped = stripSingleHcWakeWrapper(text);
	return unwrapped !== undefined ? PANE_WAKE_PATTERN.exec(unwrapped)?.[1] : undefined;
}

/** Validate that a parsed offer targets this run, expected source, destination node/instance/attempt, and optional handoff ID. */
export function validateOfferIdentity(
	offer: HandoffOffer,
	config: Pick<WorkerConfig, "task_id" | "instance_id" | "node_id" | "attempt_id">,
	expectedSource: string,
	expectedHandoffId?: string,
): { kind: RejectionKind; reason: string } | undefined {
	if (offer.run_id !== config.task_id) return { kind: "run", reason: `the offer was made for run ${offer.run_id}, not ${config.task_id}` };
	if (offer.source.instance_id !== expectedSource) return { kind: "sender", reason: `the offer is from ${offer.source.instance_id}, not ${expectedSource}` };
	if (offer.destination.instance_id !== config.instance_id || offer.destination.node_id !== config.node_id) {
		return { kind: "destination", reason: `the offer is addressed to destination node ${offer.destination.node_id} (${offer.destination.instance_id}), not ${config.node_id} (${config.instance_id})` };
	}
	if (config.attempt_id !== undefined && offer.destination.attempt_id !== config.attempt_id) {
		return { kind: "attempt", reason: `the offer is for destination attempt ${offer.destination.attempt_id}, not ${config.attempt_id}` };
	}
	if (expectedHandoffId !== undefined && offer.handoff_id !== expectedHandoffId) {
		return { kind: "conflict", reason: `pane wake-up names handoff ${expectedHandoffId}, but the offer is ${offer.handoff_id}` };
	}
	return undefined;
}

export type PendingReleaseOfferScan =
	| { status: "none" }
	| { status: "wake"; sourceInstanceId: string; offer: HandoffOffer }
	| { status: "mismatch"; sourceInstanceId: string; offer: HandoffOffer; rejection: { kind: RejectionKind; reason: string } }
	| { status: "corrupt"; sourceInstanceId: string; reason: string; isJoin: boolean };

/**
 * Inspect already-written, unclaimed durable offers addressed to `config`'s current attempt when crossing the release barrier.
 * Joins wake only once every inbound edge has an offer on disk (preserving missing-notification timeouts when later branches lag).
 */
export function findPendingReleaseOffer(
	config: WorkerConfig,
	sources: string[],
	options: { revising?: boolean } = {},
): PendingReleaseOfferScan {
	if (!config.handoff_protocol || sources.length === 0) return { status: "none" };
	const ownLoopCfg = reviewLoopFor(config.review_plan, config.succession?.root_instance_id ?? config.instance_id);
	const destKey = attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id));
	const isJoin = !options.revising && sources.length > 1;
	if (isJoin) {
		if (existsSync(handoffClaimPath(config.session_dir, destKey))) return { status: "none" };
		const offerFiles: Array<{ src: string; file: string }> = [];
		for (const src of sources) {
			const srcLoop = reviewLoopFor(config.review_plan, src);
			if (srcLoop && srcLoop !== ownLoopCfg && !readFinalization(config.session_dir, config.task_id, srcLoop, src)) {
				return { status: "none" };
			}
			const file = handoffOfferPath(config.session_dir, destKey, src);
			if (!existsSync(file)) return { status: "none" };
			offerFiles.push({ src, file });
		}
		let firstParseError: { src: string; error: unknown } | undefined;
		for (const entry of offerFiles) {
			try {
				const offer = parseHandoffOffer(readJson<unknown>(entry.file));
				const mismatch = validateOfferIdentity(offer, config, entry.src);
				if (mismatch) {
					return { status: "mismatch", sourceInstanceId: entry.src, offer, rejection: mismatch };
				}
				return { status: "wake", sourceInstanceId: entry.src, offer };
			} catch (error) {
				firstParseError ??= { src: entry.src, error };
			}
		}
		if (firstParseError) {
			return { status: "corrupt", sourceInstanceId: firstParseError.src, reason: `the handoff offer is unusable: ${errorMessage(firstParseError.error)}`, isJoin: true };
		}
		return { status: "none" };
	}
	const src = sources[0]!;
	const srcLoop = config.succession && !options.revising ? undefined : reviewLoopFor(config.review_plan, src);
	if (!config.succession && !options.revising && srcLoop && srcLoop !== ownLoopCfg && !readFinalization(config.session_dir, config.task_id, srcLoop, src)) {
		return { status: "none" };
	}
	const scope = handoffSourceScope(config, src);
	if (existsSync(handoffClaimPath(config.session_dir, destKey, scope))) return { status: "none" };
	const offerFile = handoffOfferPath(config.session_dir, destKey, scope);
	if (!existsSync(offerFile)) return { status: "none" };
	try {
		const offer = parseHandoffOffer(readJson<unknown>(offerFile));
		const mismatch = validateOfferIdentity(offer, config, src);
		if (mismatch) return { status: "mismatch", sourceInstanceId: src, offer, rejection: mismatch };
		return { status: "wake", sourceInstanceId: src, offer };
	} catch (error) {
		return { status: "corrupt", sourceInstanceId: src, reason: `the handoff offer is unusable: ${errorMessage(error)}`, isJoin: false };
	}
}

export type HandoffDecision =
	/** Nothing refuses this handoff and nobody has claimed it yet. `offer` is absent for a configuration without the durable protocol. */
	| { outcome: "proceed"; offer?: HandoffOffer; input_digest: string; predecessor: WorkerCompletion; delivered_by?: "dispatcher" }
	/** The handoff was already accepted (by this worker, a concurrent one, or an earlier incarnation): the replay changes nothing. */
	| { outcome: "duplicate"; claim: HandoffClaim | LegacyHandoffClaim }
	| { outcome: "reject"; rejection: HandoffRejection };

const reject = (kind: RejectionKind, severity: RejectionSeverity, reason: string, handoff_id?: string): HandoffDecision =>
	({ outcome: "reject", rejection: { at: new Date().toISOString(), kind, severity, reason, ...(handoff_id ? { handoff_id } : {}) } });

function readClaim(config: WorkerConfig, expected: HandoffIdentityExpectation): HandoffClaim | LegacyHandoffClaim | undefined {
	const path = handoffClaimPath(config.session_dir, attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id)), handoffSourceScope(config));
	return existsSync(path) ? parseHandoffClaim(readJson<unknown>(path), expected) : undefined;
}

/**
 * Decide, from durable records, whether this destination may accept the notified handoff. Checks, in order: who sent it, whether it was already
 * accepted (a harmless replay), and, for a worker speaking the durable protocol, that the offer is for this run, this source and this destination
 * (node and attempt) and that the saved input still has the offered digest. `loadPredecessor` is called only for a notification that passed the
 * sender check. Nothing is written: claiming is a separate step.
 */
export function evaluateHandoff(input: { config: WorkerConfig; expectedSession: string; senderSession?: string; ignoreSender?: boolean; content: string; loadPredecessor: () => WorkerCompletion }): HandoffDecision {
	const { config, expectedSession, senderSession, ignoreSender, content } = input;
	if (!content.includes(`bootstrap-handoff:${config.token}:${config.predecessor}`)) return reject("run", "notification", `the notification is not for this run's handoff from ${config.predecessor} (token mismatch)`);
	const notified = parseNotification(content);
	// The predecessor's own session notifies, or the dispatcher does, for the one handoff it recorded redelivering (recovery.ts).
	// For a pane wake-up, sender identity is omitted and replaced by the durable offer match (ADR 0003).
	const viaDispatcher = !ignoreSender && senderSession !== expectedSession && recoverySends(config, senderSession, notified.handoff_id);
	if (!ignoreSender && senderSession !== expectedSession && !viaDispatcher) return reject("sender", "notification", `the sender is not the recorded session of ${config.predecessor}`);
	const offerFile = handoffOfferPath(config.session_dir, attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id)), handoffSourceScope(config));
	let offer: HandoffOffer | undefined;
	let offerProblem: HandoffDecision | undefined;
	if (config.handoff_protocol) {
		try { offer = existsSync(offerFile) ? parseHandoffOffer(readJson<unknown>(offerFile)) : undefined; }
		catch (error) { offerProblem = reject("offer", "integrity", `the handoff offer is unusable: ${errorMessage(error)}`); }
		if (!offer && !offerProblem) offerProblem = reject("offer", "notification", `there is no handoff offer for ${config.instance_id}; the notification alone cannot authorize work`);
	}
	let claim: HandoffClaim | LegacyHandoffClaim | undefined;
	try {
		claim = readClaim(config, {
			run_id: config.task_id,
			source_instance_id: config.predecessor,
			destination: { instance_id: config.instance_id, node_id: config.node_id, attempt_id: config.attempt_id },
		});
	}
	catch (error) { return reject("conflict", "integrity", `the recorded acceptance is unusable: ${errorMessage(error)}; it was not reset`); }
	if (claim) {
		const accepted = isLegacyClaim(claim) ? undefined : claim.handoff_id;
		const named = notified.handoff_id ?? offer?.handoff_id;
		if (accepted && named && named !== accepted) return reject("conflict", "notification", `handoff ${named} cannot be accepted: handoff ${accepted} was already accepted for ${config.instance_id}`, named);
		return { outcome: "duplicate", claim };
	}
	if (config.handoff_protocol && offerProblem) return offerProblem;
	const predecessor = input.loadPredecessor();
	const digest = inputDigest(predecessor.result);
	if (!config.handoff_protocol) return { outcome: "proceed", input_digest: digest, predecessor, ...(viaDispatcher ? { delivered_by: "dispatcher" as const } : {}) };
	const found = offer!;
	const mismatch = offerMismatch(found, { run_id: config.task_id, source_instance_id: config.predecessor!, source_attempt_id: predecessor.identity?.attempt_id, destination: { node_id: config.node_id, instance_id: config.instance_id, attempt_id: config.attempt_id! }, input_digest: digest });
	if (mismatch) return reject(mismatch.kind, "integrity", mismatch.reason, found.handoff_id);
	if (notified.handoff_id !== undefined && notified.handoff_id !== found.handoff_id) return reject("conflict", "notification", `the notification names handoff ${notified.handoff_id}, but the offer is ${found.handoff_id}`, notified.handoff_id);
	if (notified.input_digest !== undefined && notified.input_digest !== found.input_digest) return reject("input", "notification", `the notification carries input digest ${notified.input_digest}, but the offer is for ${found.input_digest}`, found.handoff_id);
	try {
		validateBoundReviewCompletion(config.review_plan, config.predecessor!, predecessor);
	} catch (error) {
		return reject("input", "integrity", errorMessage(error), found.handoff_id);
	}
	return { outcome: "proceed", offer: found, input_digest: digest, predecessor, ...(viaDispatcher ? { delivered_by: "dispatcher" as const } : {}) };
}

/**
 * Claim the handoff: publish the acceptance exclusively (link(2)), so of any number of racing notifications, in this process or others, exactly one
 * wins and the rest get that winner's evidence back. Call it after every check that could refuse the work and before any model work or side effect.
 */
export function claimHandoff(config: WorkerConfig, proceed: Extract<HandoffDecision, { outcome: "proceed" }>, senderSession: string, now = new Date().toISOString()): { outcome: "accepted"; claim: HandoffClaim | LegacyHandoffClaim } | { outcome: "duplicate"; claim: HandoffClaim | LegacyHandoffClaim } | { outcome: "rejected"; reason: string; claim?: undefined } {
	const attempt = attemptNumber(config.attempt_id);
	const loop = reviewLoopFor(config.review_plan, config.succession?.root_instance_id ?? config.instance_id);
	const review = loop?.reviewer === (config.succession?.root_instance_id ?? config.instance_id) ? loop : undefined;
	const sourceAttemptId = proceed.predecessor.identity?.attempt_id;
	const derivedBuilder = review && (
		review.builder_ladder_tries !== undefined || Boolean(review.fallback?.model_ladder?.length)
			? resolveIncomingBuilderAttempt(config.session_dir, config.task_id, review, config.predecessor ?? "", sourceAttemptId)
			: undefined
	);
	const builder = review ? (derivedBuilder ?? reviewedBuilderAttempt(config.session_dir, config.task_id, review, attempt)) : undefined;
	if (review) {
		if (!builder) return { outcome: "rejected", reason: "no builder is assigned to this review" };
		if ((config.predecessor === review.target || isFallbackInstance(review, config.predecessor ?? "")) &&
			(config.predecessor !== builder.instance || (sourceAttemptId && attemptNumber(sourceAttemptId) !== builder.attempt))) {
			return { outcome: "rejected", reason: "handoff source does not match the builder assigned to this review" };
		}
	}
	if (loop && attempt > 1) {
		const transition = claimRevisionTransition(config.session_dir, config.task_id, loop, config.instance_id, attempt - 1, attempt);
		if (transition.outcome === "rejected") return transition;
	}
	const path = handoffClaimPath(config.session_dir, attemptKey(config.review_plan, config.instance_id, attempt), handoffSourceScope(config));
	const claim: HandoffClaim | LegacyHandoffClaim = config.handoff_protocol
		? {
			version: 1, handoff_id: proceed.offer!.handoff_id, state: "accepted", run_id: config.task_id,
			source: { node_id: proceed.offer!.source.node_id, attempt_id: proceed.offer!.source.attempt_id, instance_id: proceed.offer!.source.instance_id, session_id: senderSession }, destination: proceed.offer!.destination,
			input_digest: proceed.input_digest, offer: "matched", accepted_at: now,
			...(proceed.delivered_by ? { delivered_by: proceed.delivered_by } : {}),
		}
		: { task_id: config.task_id, token: config.token, predecessor: config.predecessor!, sender_session: senderSession };
	if (review && builder) recordReviewedBuilderAttempt(config.session_dir, config.task_id, review, attempt, builder, Boolean(config.factory_managed));
	if (publishExclusive(path, JSON.stringify(claim, null, 2) + "\n")) return { outcome: "accepted", claim };
	return { outcome: "duplicate", claim: parseHandoffClaim(readJson<unknown>(path)) };
}

export interface JoinEdgeReady {
	sourceInstanceId: string;
	offer?: HandoffOffer;
	input_digest: string;
	predecessor: WorkerCompletion;
	session_id?: string;
	delivered_by?: "dispatcher";
}

export type JoinHandoffDecision =
	| { outcome: "proceed"; edges: JoinEdgeReady[] }
	| { outcome: "wait"; pendingSources: string[] }
	| { outcome: "duplicate"; claim: JoinHandoffClaim }
	| { outcome: "reject"; sourceInstanceId: string; rejection: HandoffRejection };

/**
 * Validate an inbound notification for a join node against the named source, and check whether all inbound edges
 * have valid offers and saved results ready to be claimed together.
 */
export function evaluateJoinHandoff(input: {
	config: WorkerConfig;
	inboundInstances: string[];
	sourceInstanceId: string;
	expectedSession: string;
	senderSession?: string;
	ignoreSender?: boolean;
	content: string;
	loadPredecessor: (sourceInstanceId: string) => WorkerCompletion | undefined;
	sessionOf: (sourceInstanceId: string) => string | undefined;
}): JoinHandoffDecision {
	const { config, inboundInstances, sourceInstanceId, expectedSession, senderSession, ignoreSender, content } = input;
	if (!content.includes(`bootstrap-handoff:${config.token}:${sourceInstanceId}`)) {
		return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "run", severity: "notification", reason: `the notification is not for this run's handoff from ${sourceInstanceId} (token mismatch)` } };
	}
	const notified = parseNotification(content);
	const viaDispatcher = !ignoreSender && senderSession !== expectedSession && recoverySends(config, senderSession, notified.handoff_id, sourceInstanceId);
	if (!ignoreSender && senderSession !== expectedSession && !viaDispatcher) {
		return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "sender", severity: "notification", reason: `the sender is not the recorded session of ${sourceInstanceId}` } };
	}
	const destKey = attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id));
	const joinClaimFile = handoffClaimPath(config.session_dir, destKey);
	if (existsSync(joinClaimFile)) {
		try {
			const claim = parseJoinHandoffClaim(readJson<unknown>(joinClaimFile), {
				run_id: config.task_id,
				destination: { instance_id: config.instance_id, node_id: config.node_id, attempt_id: config.attempt_id },
			});
			return { outcome: "duplicate", claim };
		} catch (error) {
			return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "conflict", severity: "integrity", reason: `the recorded acceptance is unusable: ${errorMessage(error)}; it was not reset` } };
		}
	}
	const notifyOfferFile = handoffOfferPath(config.session_dir, destKey, sourceInstanceId);
	if (config.handoff_protocol) {
		let notifyOffer: HandoffOffer | undefined;
		try { notifyOffer = existsSync(notifyOfferFile) ? parseHandoffOffer(readJson<unknown>(notifyOfferFile)) : undefined; }
		catch (error) {
			return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "offer", severity: "integrity", reason: `the handoff offer is unusable: ${errorMessage(error)}` } };
		}
		if (!notifyOffer) {
			return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "offer", severity: "notification", reason: `there is no handoff offer for ${config.instance_id} from ${sourceInstanceId}; the notification alone cannot authorize work` } };
		}
		if (notified.handoff_id !== undefined && notified.handoff_id !== notifyOffer.handoff_id) {
			return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "conflict", severity: "notification", reason: `the notification names handoff ${notified.handoff_id}, but the offer is ${notifyOffer.handoff_id}`, handoff_id: notified.handoff_id } };
		}
		if (notified.input_digest !== undefined && notified.input_digest !== notifyOffer.input_digest) {
			return { outcome: "reject", sourceInstanceId, rejection: { at: new Date().toISOString(), kind: "input", severity: "notification", reason: `the notification carries input digest ${notified.input_digest}, but the offer is for ${notifyOffer.input_digest}`, handoff_id: notifyOffer.handoff_id } };
		}
	}

	const edges: JoinEdgeReady[] = [];
	const pendingSources: string[] = [];
	for (const src of inboundInstances) {
		const predecessor = input.loadPredecessor(src);
		if (!predecessor) { pendingSources.push(src); continue; }
		const digest = inputDigest(predecessor.result);
		if (!config.handoff_protocol) {
			edges.push({ sourceInstanceId: src, input_digest: digest, predecessor, session_id: input.sessionOf(src), ...(src === sourceInstanceId && viaDispatcher ? { delivered_by: "dispatcher" as const } : {}) });
			continue;
		}
		const offerFile = handoffOfferPath(config.session_dir, destKey, src);
		let offer: HandoffOffer | undefined;
		try { offer = existsSync(offerFile) ? parseHandoffOffer(readJson<unknown>(offerFile)) : undefined; }
		catch (error) {
			return { outcome: "reject", sourceInstanceId: src, rejection: { at: new Date().toISOString(), kind: "offer", severity: "integrity", reason: `the handoff offer from ${src} is unusable: ${errorMessage(error)}` } };
		}
		if (!offer) { pendingSources.push(src); continue; }
		const mismatch = offerMismatch(offer, {
			run_id: config.task_id,
			source_instance_id: src,
			source_attempt_id: predecessor.identity?.attempt_id,
			destination: { node_id: config.node_id, instance_id: config.instance_id, attempt_id: config.attempt_id! },
			input_digest: digest,
		});
		if (mismatch) {
			return { outcome: "reject", sourceInstanceId: src, rejection: { at: new Date().toISOString(), kind: mismatch.kind, severity: "integrity", reason: mismatch.reason, handoff_id: offer.handoff_id } };
		}
		try {
			validateBoundReviewCompletion(config.review_plan, src, predecessor);
		} catch (error) {
			return { outcome: "reject", sourceInstanceId: src, rejection: { at: new Date().toISOString(), kind: "input", severity: "integrity", reason: errorMessage(error), handoff_id: offer.handoff_id } };
		}
		edges.push({
			sourceInstanceId: src,
			offer,
			input_digest: digest,
			predecessor,
			session_id: input.sessionOf(src),
			...(src === sourceInstanceId && viaDispatcher ? { delivered_by: "dispatcher" as const } : {}),
		});
	}
	if (pendingSources.length > 0) return { outcome: "wait", pendingSources };
	return { outcome: "proceed", edges };
}

/** Atomically publish the single exclusive join claim listing all claimed inbound handoff IDs. */
export function claimJoinHandoff(config: WorkerConfig, edges: JoinEdgeReady[], now = new Date().toISOString()): { outcome: "accepted"; claim: JoinHandoffClaim } | { outcome: "duplicate"; claim: JoinHandoffClaim } {
	const path = handoffClaimPath(config.session_dir, attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id)));
	const sources: JoinHandoffSource[] = edges.map(edge => ({
		node_id: edge.offer?.source.node_id ?? edge.predecessor.identity?.node_id ?? edge.sourceInstanceId,
		attempt_id: edge.offer?.source.attempt_id ?? edge.predecessor.identity?.attempt_id ?? edge.sourceInstanceId,
		instance_id: edge.sourceInstanceId,
		handoff_id: edge.offer?.handoff_id ?? handoffId({
			run_id: config.task_id,
			source_attempt_id: edge.predecessor.identity?.attempt_id ?? edge.sourceInstanceId,
			destination_node_id: config.node_id,
			destination_attempt_id: config.attempt_id ?? config.instance_id,
			input_digest: edge.input_digest,
		}),
		input_digest: edge.input_digest,
		...(edge.session_id ? { session_id: edge.session_id } : {}),
		...(edge.delivered_by ? { delivered_by: edge.delivered_by } : {}),
	}));
	const destination: HandoffEnd = edges[0]?.offer?.destination ?? {
		node_id: config.node_id,
		attempt_id: config.attempt_id ?? config.instance_id,
		instance_id: config.instance_id,
	};
	const claim: JoinHandoffClaim = {
		version: 1,
		kind: "join",
		state: "accepted",
		run_id: config.task_id,
		destination,
		handoff_ids: sources.map(s => s.handoff_id),
		sources,
		accepted_at: now,
	};
	if (publishExclusive(path, JSON.stringify(claim, null, 2) + "\n")) return { outcome: "accepted", claim };
	return { outcome: "duplicate", claim: parseJoinHandoffClaim(readJson<unknown>(path)) };
}

const MAX_RECORDED_REJECTIONS = 10;
/** Record a rejection on the edge-scoped rejections file. */
export function recordHandoffRejection(config: WorkerConfig, rejection: HandoffRejection, sourceInstance?: string): void {
	const path = handoffRejectionsPath(config.session_dir, attemptKey(config.review_plan, config.instance_id, attemptNumber(config.attempt_id)), handoffSourceScope(config, sourceInstance));
	let earlier: HandoffRejection[] = [];
	if (existsSync(path)) {
		try { earlier = parseHandoffRejections(readJson<unknown>(path)); }
		catch (error) {
			if (errorMessage(error).includes("Unsupported ")) throw error;
		}
	}
	atomicJson(path, { version: 1, rejections: [...earlier, rejection].slice(-MAX_RECORDED_REJECTIONS) });
}

/** A reservation permits the next iteration. A claim or a terminal admission record advances the destination. */
export function latestReviewAttempt(input: {
	dir: string;
	runId: string;
	plan: ReviewPlan;
	instance: string;
	node: string;
	predecessor?: string;
}): { number: number; source?: string; sourceAttempt?: number } {
	const { dir, runId, plan, instance, node, predecessor } = input;
	const rootInstance = resolveLadderRootInstance(dir, runId, instance);
	const loop = reviewLoopFor(plan, rootInstance);
	let current: { number: number; source?: string; sourceAttempt?: number } = { number: 1, source: predecessor, sourceAttempt: predecessor ? 1 : undefined };
	if (!loop) return current;
	if (isFallbackInstance(loop, rootInstance)) {
		const esc = readEscalation(dir, runId, loop);
		const fbAttempt = esc?.fallback_attempt ?? fallbackAttemptNumber(loop);
		const isFailureTrigger = esc?.trigger_kind === "failure" || esc?.trigger_kind === "unreachable";
		const src = isFailureTrigger ? (esc!.trigger_instance_id ?? loop.target) : loop.reviewer;
		const srcAtt = isFailureTrigger
			? attemptNumber(esc!.trigger_builder_attempt_id)
			: (esc?.trigger_attempt ?? (loop.max_revisions + 1));
		current = { number: fbAttempt, source: src, sourceAttempt: srcAtt };
		if (!loop.fallback?.model_ladder?.length) return current;
		const maxFb = fbAttempt + fallbackTriesOf(loop.fallback) - 1;
		for (let number = fbAttempt + 1; number <= maxFb; number++) {
			const actor = resolveLadderAttemptRecord(dir, runId, rootInstance, number, true).instance_id;
			const attemptId = `${actor}.${number}`;
			if (existsSync(handoffClaimPath(dir, attemptId, loop.reviewer))) {
				const priorRev = revisionSourceForAttempt(dir, runId, loop, actor, number, loop.reviewer);
				current = { number, source: priorRev.predecessor, sourceAttempt: priorRev.predecessor_attempt };
			} else {
				break;
			}
		}
		return current;
	}
	if (predecessor && loop.members.includes(predecessor)) {
		const first = revisionSourceForAttempt(dir, runId, loop, instance, 1, predecessor);
		current = { number: 1, source: first.predecessor, sourceAttempt: first.predecessor_attempt };
	}
	const memberLadder = loop.member_ladders?.includes(rootInstance);
	if (rootInstance !== loop.target && !predecessor && !memberLadder) return current;
	const esc = loop.fallback?.instance_id ? readEscalation(dir, runId, loop) : undefined;
	const hasFallbackPass = rootInstance === loop.reviewer && Boolean(esc);
	const maxAttempt = hasFallbackPass ? fallbackMaxReviewAttempt(loop, esc) : loop.max_revisions + 1;
	for (let number = 2; number <= maxAttempt; number++) {
		const actor = memberLadder ? resolveLadderAttemptRecord(dir, runId, rootInstance, number, true).instance_id : instance;
		const attemptId = `${actor}.${number}`;
		// The first turn of a replacement claims its committed succession offer. Later
		// iterations use the ordinary inbound handoff and validate it below.
		if (memberLadder && actor !== rootInstance) {
			const binding = readRootWorkerConfigSafe(dir, actor)?.succession;
			if (binding && attemptNumber(binding.predecessor_attempt_id) === number &&
				existsSync(handoffClaimPath(dir, attemptId, binding.predecessor_instance_id))) {
				const claim = parseHandoffClaim(readJson<unknown>(handoffClaimPath(dir, attemptId, binding.predecessor_instance_id)), {
					run_id: runId, source_instance_id: binding.predecessor_instance_id, destination: { instance_id: actor, node_id: node, attempt_id: attemptId },
				});
				if (isLegacyClaim(claim) || binding.handoff_id !== claim.handoff_id || binding.predecessor_attempt_id !== claim.source.attempt_id ||
					!attemptAuthorized(dir, runId, loop, actor, number)) throw new Error(`Invalid succession claim for ${attemptId}`);
				current = { number };
				continue;
			}
		}
		const terminal = existsSync(dispositionPath(dir, attemptId)) || existsSync(join(dir, `${attemptId}.error.json`));
		if (rootInstance === loop.target && !terminal && !existsSync(handoffClaimPath(dir, attemptId, loop.reviewer))) break;
		let { predecessor: source, predecessor_attempt: sourceAttempt } = revisionSourceForAttempt(dir, runId, loop, actor, number, predecessor);
		if (!source && loop.builder_ladder_tries !== undefined && rootInstance !== loop.target && predecessor === loop.target) {
			const predClaim = handoffClaimPath(dir, attemptId, predecessor);
			if (existsSync(predClaim)) {
				source = predecessor;
			}
		}
		if (!source) {
			if (terminal && rootInstance !== loop.target && attemptAuthorized(dir, runId, loop, instance, number)) {
				current = { number };
			}
			break;
		}
		const path = handoffClaimPath(dir, attemptId, source);
		if (!existsSync(path)) {
			if (terminal && attemptAuthorized(dir, runId, loop, instance, number)) {
				current = { number, source, sourceAttempt };
			}
			break;
		}
		if (!attemptAuthorized(dir, runId, loop, instance, number)) throw new Error(`Claim for unreserved attempt ${attemptId}`);
		const claim = parseHandoffClaim(readJson<unknown>(path), {
			run_id: runId, source_instance_id: source, destination: { instance_id: actor, node_id: node, attempt_id: attemptId },
		});
		if (loop.builder_ladder_tries !== undefined && rootInstance !== loop.target && source === loop.target && !isLegacyClaim(claim) && !readReviewPairing(dir, runId, loop, number)) {
			sourceAttempt = attemptNumber(claim.source.attempt_id);
		}
		const expectedSourceAttemptId = resolveLadderAttemptRecord(dir, runId, source, sourceAttempt!, true).attempt_id;
		if (isLegacyClaim(claim) || claim.source.attempt_id !== expectedSourceAttemptId) {
			throw new Error(`Invalid revision handoff claim for ${attemptId}`);
		}
		current = { number, source, sourceAttempt };
	}
	return current;
}

/** Resolve a launch entry to the same attempt the worker restores on reload. */
export function currentAttempt(manifest: BootstrapManifest, entry: AgentLaunch) {
	const inbound = inboundEdgesOf(entry);
	return manifest.review_plan && !manifest.session_dir_removed ? latestReviewAttempt({
		dir: manifest.session_dir, runId: manifest.task_id, plan: manifest.review_plan,
		instance: entry.instance_id, node: entry.node_id, predecessor: inbound.length === 1 ? inbound[0] : undefined,
	}) : undefined;
}

// ---- dispatcher side: what the durable records say about one handoff ----

/**
 * One handoff as recorded. `queued` means only that Coms acknowledged the notification; `accepted` is the destination's own claim; `rejected` means
 * the destination refused the handoff itself. None of these says whether the destination then ran or finished (that is its execution record).
 */
export interface HandoffView {
	handoff_id?: string;
	state: "none" | "offered" | "queued" | "accepted" | "rejected";
	/** Instance IDs. */
	source: string;
	destination: string;
	input_digest?: string;
	offered_at?: string;
	queued_at?: string;
	accepted_at?: string;
	/** Transport outcome recorded on the offer (`coms`, `pane_fallback`, `failed`, or `skipped`). */
	transport?: HandoffTransport;
	transport_reason?: string;
	/** Accepted by the previous release's receipt, which recorded no handoff ID or digest. */
	legacy?: true;
	/** The acceptance followed a redelivery by the dispatcher rather than the source's own notification. */
	delivered_by?: "dispatcher";
	/** Redeliveries the dispatcher made (delivery only; acceptance is `state`). */
	recovery?: { attempts: number; last_transport: HandoffRetry["transport"]; last_at: string };
	/** Recent refusals, newest last. */
	rejections: HandoffRejection[];
	/** Evidence that does not add up (unreadable or unsupported records, an acceptance that disagrees with the offer or the saved input). */
	problems: string[];
	/** Set in-memory when an undelivered outbound edge cannot be delivered because the destination or run was cancelled. */
	not_delivered_reason?: string;
}

/** The records for the handoff into `destination` from `source`, or undefined when nothing was ever offered, accepted or refused. Never throws: one bad record is a problem on the view. */
export function describeHandoff(sessionDir: string, source: string, destination: string, expected?: HandoffIdentityExpectation & { version?: number }, sourceScope?: string, destinationInstance = destination): HandoffView | undefined {
	const problems: string[] = [];
	const read = <T>(path: string, parse: (raw: unknown) => T): T | undefined => {
		if (!existsSync(path)) return undefined;
		try { return parse(readJson<unknown>(path)); } catch (error) { problems.push(errorMessage(error)); return undefined; }
	};
	const identity: HandoffIdentityExpectation = {
		...expected,
		source_instance_id: expected?.source_instance_id ?? source,
		destination: { ...expected?.destination, instance_id: expected?.destination?.instance_id ?? destinationInstance },
	};
	const offer = read(handoffOfferPath(sessionDir, destination, sourceScope), raw => parseHandoffOffer(raw, identity));
	const edgeClaimFile = handoffClaimPath(sessionDir, destination, sourceScope);
	const joinClaimFile = sourceScope ? handoffClaimPath(sessionDir, destination) : undefined;
	let claim = read(edgeClaimFile, raw => parseHandoffClaim(raw, identity));
	let joinSource: JoinHandoffSource | undefined;
	let joinAcceptedAt: string | undefined;
	let joinRunId: string | undefined;
	if (!claim && joinClaimFile && existsSync(joinClaimFile)) {
		const joinClaim = read(joinClaimFile, raw => parseJoinHandoffClaim(raw, identity));
		if (joinClaim) {
			joinSource = joinClaim.sources.find(s => s.instance_id === source);
			if (joinSource) {
				joinAcceptedAt = joinClaim.accepted_at;
				joinRunId = joinClaim.run_id;
			}
		}
	}
	const rejections = read(handoffRejectionsPath(sessionDir, destination, sourceScope), parseHandoffRejections) ?? [];
	const claimedFile = existsSync(edgeClaimFile) || (joinSource !== undefined);
	const recovery = read(handoffRecoveryPath(sessionDir, destination, sourceScope), parseHandoffRecovery);
	if (!offer && !claim && !joinSource && !rejections.length && !problems.length && !claimedFile && !recovery) return undefined;
	const modern = claim && !isLegacyClaim(claim) ? claim : undefined;
	const acceptedHandoffId = modern?.handoff_id ?? joinSource?.handoff_id;
	const acceptedDigest = modern?.input_digest ?? joinSource?.input_digest;
	const acceptedRunId = modern?.run_id ?? joinRunId;
	const acceptedAt = modern?.accepted_at ?? joinAcceptedAt;
	const deliveredBy = modern?.delivered_by ?? joinSource?.delivered_by;
	if (acceptedHandoffId && offer && acceptedHandoffId !== offer.handoff_id) problems.push(`the recorded acceptance is for handoff ${acceptedHandoffId}, but the offer is ${offer.handoff_id}`);
	if (acceptedDigest && acceptedRunId) {
		// The acceptance must still describe the input the source saved: proof that the successor took exactly that.
		try {
			const runId = expected?.run_id ?? acceptedRunId;
			const ladderSpeaker = resolveLadderNodeSpeaker(sessionDir, runId, source);
			const rootCfg = ladderSpeaker.state !== "not_ladder" && readRootWorkerConfigSafe(sessionDir, source);
			const plan = rootCfg ? rootCfg.review_plan : undefined;
			const srcLoop = reviewLoopFor(plan, source);
			const destLoop = reviewLoopFor(plan, resolveLadderRootInstance(sessionDir, runId, destinationInstance));
			if (srcLoop && srcLoop === destLoop) {
				// Inside a loop the receipt names the exact attempt, even after a later
				// iteration or ladder finalization has selected a different speaker.
				const attemptId = modern?.source.attempt_id ?? joinSource?.attempt_id;
				if (attemptId) {
					const actor = attemptId.slice(0, attemptId.lastIndexOf("."));
					if (resolveLadderRootInstance(sessionDir, runId, actor) !== source) {
						problems.push("the accepted attempt is not from the source model ladder");
					} else {
						const saved = parseCompletion(readJson<unknown>(resultPath(sessionDir, attemptId)), {
							run_id: runId, instance_id: actor, attempt_id: attemptId,
							...(expected?.version !== undefined ? { version: expected.version } : {}),
						});
						if (inputDigest(saved.result) !== acceptedDigest) problems.push("the accepted input digest does not match the saved result of the source");
					}
				}
			} else if (ladderSpeaker.state === "done") {
				const final = ladderSpeaker.final;
				const saved = parseCompletion(readJson<unknown>(resultPath(sessionDir, final.last_key)), {
					run_id: expected?.run_id ?? acceptedRunId,
					instance_id: final.last_instance_id,
					attempt_id: final.last_attempt_id,
					...(expected?.version !== undefined ? { version: expected.version } : {}),
				});
				if (inputDigest(saved.result) !== acceptedDigest) problems.push("the accepted input digest does not match the saved result of the source");
			} else if (ladderSpeaker.state === "waiting") {
				problems.push("the handoff was accepted before the source model ladder finished");
			} else {
				const sourceAttempt = destinationInstance !== destination ? modern?.source.attempt_id ?? joinSource?.attempt_id : undefined;
				const saved = parseCompletion(readJson<unknown>(resultPath(sessionDir, sourceAttempt ?? source)), {
					run_id: expected?.run_id ?? acceptedRunId, instance_id: source, attempt_id: sourceAttempt,
					...(expected?.version !== undefined ? { version: expected.version } : {}),
				});
				if (inputDigest(saved.result) !== acceptedDigest) problems.push("the accepted input digest does not match the saved result of the source");
			}
		} catch { /* the source's result is reported by its own node */ }
	}
	const state: HandoffView["state"] = (claim || joinSource) ? "accepted"
		: rejections.some(rejection => rejection.severity === "integrity") ? "rejected"
		: offer ? offer.state : "none";
	return {
		...(acceptedHandoffId ?? offer?.handoff_id ? { handoff_id: acceptedHandoffId ?? offer?.handoff_id } : {}),
		state, source, destination: destinationInstance,
		...(acceptedDigest ?? offer?.input_digest ? { input_digest: acceptedDigest ?? offer?.input_digest } : {}),
		...(offer ? { offered_at: offer.offered_at } : {}), ...(offer?.queued_at ? { queued_at: offer.queued_at } : {}),
		...(offer?.transport ? { transport: offer.transport } : {}),
		...(offer?.transport_reason ? { transport_reason: offer.transport_reason } : {}),
		...(acceptedAt ? { accepted_at: acceptedAt } : {}), ...(claim && isLegacyClaim(claim) ? { legacy: true as const } : {}),
		...(deliveredBy ? { delivered_by: deliveredBy } : {}),
		...(recovery?.retries.length ? { recovery: { attempts: recovery.retries.length, last_transport: recovery.retries.at(-1)!.transport, last_at: recovery.retries.at(-1)!.at } } : {}),
		rejections: rejections.slice(-3), problems,
	};
}

const DEFAULT_COMS_ACK_TIMEOUT_MS = 5000;
const MAX_COMS_ACK_TIMEOUT_MS = 2_147_483_647;
const COMS_LINE_CAP_BYTES = 256 * 1024;

function comsAckTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const parsed = Number(env.PI_COMS_ACK_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed > 0
		? Math.min(Math.floor(parsed), MAX_COMS_ACK_TIMEOUT_MS)
		: DEFAULT_COMS_ACK_TIMEOUT_MS;
}

/**
 * Send a prompt directly to a peer's Unix-socket Coms endpoint, matching Coms's framing,
 * ACK timeout (`PI_COMS_ACK_TIMEOUT_MS`), and `coms: unreachable:` / `coms: delivery unknown:` /
 * `coms: refused:` error contract. Used by command nodes and by independent-mode workers when
 * `coms_send` is inactive.
 */
export async function sendViaUnixComs(params: {
	comsDir: string;
	comsProject: string;
	senderSessionId: string;
	senderEndpoint: string;
	senderName: string;
	senderCwd: string;
	targetSessionOrInstance: string;
	targetEndpoint?: string;
	prompt: string;
	msgIdPrefix?: string;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
}): Promise<{ delivered: boolean; error?: string; msgId?: string }> {
	if (params.signal?.aborted) {
		return { delivered: false, error: "coms: unreachable: aborted" };
	}
	const agentsDir = join(params.comsDir, "projects", params.comsProject, "agents");
	let targetEndpoint: string | undefined;
	const directEntry = join(agentsDir, `${params.targetSessionOrInstance}.json`);
	if (existsSync(directEntry)) {
		try {
			targetEndpoint = readJson<{ endpoint?: string }>(directEntry).endpoint;
		} catch { /* fallback scan */ }
	}
	if (!targetEndpoint && existsSync(agentsDir)) {
		for (const file of readdirSync(agentsDir)) {
			if (!file.endsWith(".json")) continue;
			try {
				const rec = readJson<{ session_id?: string; name?: string; endpoint?: string }>(join(agentsDir, file));
				if (rec.session_id === params.targetSessionOrInstance || rec.name === params.targetSessionOrInstance) {
					targetEndpoint = rec.endpoint;
					break;
				}
			} catch { /* continue */ }
		}
	}
	targetEndpoint ??= params.targetEndpoint;
	if (!targetEndpoint || !existsSync(targetEndpoint)) {
		return { delivered: false, error: `coms: unreachable: Coms endpoint unavailable for ${params.targetSessionOrInstance}` };
	}
	const msgId = `${params.msgIdPrefix ?? "bs"}-${randomUUID()}`;
	const ackTimeout = comsAckTimeoutMs(params.env);
	return await new Promise(resolveSend => {
		const socket = createConnection(targetEndpoint!);
		let buf = Buffer.alloc(0);
		let connected = false;
		let settled = false;
		const onAbort = () => finish({
			delivered: false,
			error: connected ? "coms: delivery unknown: aborted" : "coms: unreachable: aborted",
		});
		const timer = setTimeout(() => {
			finish({ delivered: false, error: `coms: delivery unknown: acknowledgement not received within ${ackTimeout} ms` });
		}, ackTimeout);
		const finish = (res: { delivered: boolean; error?: string; msgId?: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			params.signal?.removeEventListener("abort", onAbort);
			try { socket.destroy(); } catch { /* ignore */ }
			resolveSend(res);
		};
		if (params.signal) {
			if (params.signal.aborted) {
				onAbort();
				return;
			}
			params.signal.addEventListener("abort", onAbort, { once: true });
		}
		socket.on("error", err => {
			const msg = errorMessage(err);
			finish({
				delivered: false,
				error: connected
					? `coms: delivery unknown: transport failed before acknowledgement: ${msg}`
					: `coms: unreachable: ${msg}`,
			});
		});
		socket.on("close", () => {
			if (!settled) {
				finish({
					delivered: false,
					error: connected
						? "coms: delivery unknown: connection closed before line received"
						: "coms: unreachable: connection closed before connect",
				});
			}
		});
		socket.on("data", chunk => {
			let offset = 0;
			while (!settled && offset < chunk.length) {
				const slice = chunk.subarray(offset);
				const nl = slice.indexOf(0x0a);
				const receivedBytes = buf.length + (nl >= 0 ? nl + 1 : slice.length);
				if (receivedBytes > COMS_LINE_CAP_BYTES) {
					finish({
						delivered: false,
						error: `coms: delivery unknown: frame too large: exceeds ${COMS_LINE_CAP_BYTES}-byte Coms frame limit`,
					});
					return;
				}
				if (nl < 0) {
					buf = Buffer.concat([buf, slice]);
					return;
				}
				const line = Buffer.concat([buf, slice.subarray(0, nl)]).toString("utf8").trim();
				buf = Buffer.alloc(0);
				offset += nl + 1;
				if (!line) continue;
				try {
					const parsed = JSON.parse(line) as { type?: string; error?: string };
					if (parsed.type === "ack") finish({ delivered: true, msgId });
					else if (parsed.type === "nack") finish({ delivered: false, error: `coms: refused: ${parsed.error || "rejected"}` });
					else finish({ delivered: false, error: `coms: delivery unknown: unexpected Coms response type ${String(parsed.type)}` });
				} catch (err) {
					finish({ delivered: false, error: `coms: delivery unknown: ${errorMessage(err)}` });
				}
				return;
			}
		});
		socket.on("connect", () => {
			connected = true;
			socket.write(JSON.stringify({
				type: "prompt",
				msg_id: msgId,
				sender_session: params.senderSessionId,
				sender_endpoint: params.senderEndpoint,
				sender_name: params.senderName,
				sender_cwd: params.senderCwd,
				hops: 0,
				timestamp: new Date().toISOString(),
				prompt: params.prompt,
			}) + "\n");
		});
	});
}
