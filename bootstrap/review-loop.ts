import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DELEGATE_VERSION } from "./delegate-evidence.ts";
import type { HostNodeRef } from "./host-backend.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import { attemptKey, attemptNumber, ESCALATION_ACTIVE_PHASES, escalationSettled, fallbackAttemptNumber, fallbackTriesOf, isFallbackInstance, lastFallbackAttemptNumber, reviewLoopFor, type EscalationPhase, type ReviewLoop, type ReviewPlan } from "./review-plan.ts";
export { attemptKey, attemptNumber, escalationSettled, fallbackAttemptNumber, fallbackInstanceForTarget, fallbackTriesOf, isFallbackInstance, lastFallbackAttemptNumber, reviewLoopFor, type EscalationPhase, type PlannedFallback, type ReviewLoop, type ReviewPlan } from "./review-plan.ts";
import { explicitReviewForBuilder, readReviewPairing, requireReviewedBuilderAttempt, resolveIncomingBuilderAttempt, reviewAttemptForBuilder, reviewedBuilderAttempt, reviewMemberAttempt, reviewMemberInputAttempt, type BuilderAttempt } from "./review-pairing.ts";
import { readRootWorkerConfigSafe, resolveBuilderAttemptRecord, resolveLadderAttemptRecord, resolveLadderNodeSpeaker, resolveLadderRootInstance } from "./ladder-speaker.ts";
import { interruptedSuccessionReason, readNodeSuccessions, successionRootInstances } from "./succession-store.ts";
import { validateStructuredReviewResult } from "./structured-review.ts";
import { decideAdmission, type AdmissionDecision, type NodeExecution } from "./outcomes.ts";
import { atomicJson, COMMAND_VERSION, CONSTRAINTS_VERSION, dispositionPath, dispositionRecord, errorMessage, expectedResultVersion, isRecord, KNOWLEDGE_VERSION, LANE_VERSION, pathEntryExists, readRegularJsonNoSymlink, parseCompletion, parseDisposition, parseWorkerReady, processAlive, publishExclusive, readJson, readyPath, resolveRecordVersion, resultPath, withRunLock, withSyncRunLock, type AgentLaunch, type BootstrapResult, type CompletionIdentity, type NodeKind, type Topology, type WorkerConfig } from "./session-store.ts";

export const ESCALATION_VERSION = 1;
export const ESCALATION_LADDER_VERSION = 2;

export type EscalationTriggerKind = "rejection" | "failure" | "unreachable";

export interface EscalationRecord {
	version: typeof ESCALATION_VERSION | typeof ESCALATION_LADDER_VERSION;
	run_id: string;
	reviewer: string;
	target: string;
	fallback_instance_id: string;
	fallback_persona: string;
	fallback_model?: string;
	fallback_model_ladder?: ResolvedModelRung[];
	fallback_tries?: number;
	trigger_kind?: EscalationTriggerKind;
	trigger_instance_id?: string;
	trigger_builder_attempt_id?: string;
	trigger_attempt: number;
	fallback_attempt: number;
	phase: EscalationPhase;
	handoff_id: string;
	committed_at: string;
	updated_at: string;
	host_ref?: HostNodeRef;
	tab_id?: string;
	pane_id?: string;
	terminal_id?: string;
	error?: string;
	/** Set only by verified manager recovery after releasing any checkout hold for an uncertain escalation. */
	checkout_hold_settled?: boolean;
}

export const loopUsesLadders = (loop: ReviewLoop): boolean =>
	loop.builder_ladder_tries !== undefined || Boolean(loop.fallback?.model_ladder?.length);

export const fallbackMaxReviewAttempt = (loop: ReviewLoop, esc?: Pick<EscalationRecord, "fallback_attempt">): number =>
	loop.fallback?.instance_id
		? (esc ? esc.fallback_attempt + fallbackTriesOf(loop.fallback) - 1 : lastFallbackAttemptNumber(loop))
		: loop.max_revisions + 1;

export const escalationPath = (dir: string, reviewer: string) => join(dir, `${reviewer}.escalation.json`);

/** Detect an escalation left mid-transition by a dead dispatcher without starting a second writer. */
export function interruptedEscalationReason(
	dir: string,
	esc: Pick<EscalationRecord, "fallback_instance_id" | "phase">,
	runLockHeld: boolean,
	claimExists: boolean,
): string | undefined {
	return interruptedSuccessionReason(dir, esc.fallback_instance_id, esc.phase, runLockHeld, claimExists, {
		prevLabel: "original builder",
		targetLabel: "fallback",
	});
}

const VALID_ESCALATION_PHASES = new Set<EscalationPhase>(ESCALATION_ACTIVE_PHASES);

export function syntheticFallbackLaunch(
	taskId: string,
	plan: ReviewPlan | undefined,
	target: AgentLaunch,
	loop: ReviewLoop,
	escalation: Pick<EscalationRecord, "fallback_instance_id" | "fallback_persona" | "fallback_model" | "fallback_attempt" | "phase" | "host_ref" | "tab_id" | "pane_id" | "terminal_id">,
): AgentLaunch {
	return {
		...target,
		instance_id: escalation.fallback_instance_id,
		attempt_id: attemptKey(plan, escalation.fallback_instance_id, escalation.fallback_attempt),
		persona_name: escalation.fallback_persona,
		label: `${taskId}:${escalation.fallback_instance_id}`,
		expected_coms_name: escalation.fallback_instance_id,
		expected_model: escalation.fallback_model ?? target.expected_model,
		predecessor: loop.reviewer,
		successor: loop.reviewer,
		status: escalation.phase === "failed" ? "closed" : "launch_submitted",
		tab_id: escalation.tab_id,
		pane_id: escalation.pane_id,
		terminal_id: escalation.terminal_id,
		host_ref: escalation.host_ref,
		error: undefined,
	};
}

/** Read and validate a persisted loop escalation record against the bound fallback loop. */
export function readEscalation(dir: string, run: string, loop: ReviewLoop): EscalationRecord | undefined {
	const path = escalationPath(dir, loop.reviewer);
	if (!pathEntryExists(path)) return undefined;
	const raw = readReviewRecord(path, "escalation record");
	if (!loop.fallback?.instance_id) {
		throw new Error(`Unexpected escalation record for loop without bound fallback (${basename(path)})`);
	}
	const usesLadder = loopUsesLadders(loop);
	const commonValid = isRecord(raw) && raw.run_id === run &&
		raw.reviewer === loop.reviewer && raw.target === loop.target &&
		raw.fallback_instance_id === loop.fallback.instance_id &&
		raw.fallback_persona === loop.fallback.persona &&
		(loop.fallback.model !== undefined ? raw.fallback_model === loop.fallback.model : true) &&
		typeof raw.phase === "string" && VALID_ESCALATION_PHASES.has(raw.phase as EscalationPhase) &&
		typeof raw.handoff_id === "string" && Boolean(raw.handoff_id) &&
		typeof raw.committed_at === "string" && typeof raw.updated_at === "string" &&
		(raw.checkout_hold_settled === undefined || typeof raw.checkout_hold_settled === "boolean");
	if (!commonValid) {
		throw new Error(`Invalid or unsupported escalation record (${basename(path)})`);
	}
	if (raw.version === ESCALATION_VERSION) {
		if (usesLadder || raw.trigger_attempt !== loop.max_revisions + 1 || raw.fallback_attempt !== fallbackAttemptNumber(loop)) {
			throw new Error(`Invalid or unsupported escalation record (${basename(path)})`);
		}
		return raw as unknown as EscalationRecord;
	}
	if (raw.version === ESCALATION_LADDER_VERSION) {
		const kind = raw.trigger_kind;
		const validKind = kind === "rejection" || kind === "failure" || kind === "unreachable";
		const trig = raw.trigger_attempt;
		const fbAtt = raw.fallback_attempt;
		const validTrig = typeof trig === "number" && Number.isInteger(trig) &&
			trig >= (kind === "rejection" ? 1 : 0) && trig <= loop.max_revisions + 1;
		const validFbAtt = validTrig && typeof fbAtt === "number" && Number.isInteger(fbAtt) && fbAtt === (trig as number) + 1;
		const validFbTries = raw.fallback_tries === fallbackTriesOf(loop.fallback);
		const validLadder = loop.fallback.model_ladder === undefined
			? raw.fallback_model_ladder === undefined
			: JSON.stringify(raw.fallback_model_ladder) === JSON.stringify(loop.fallback.model_ladder);
		const validOptStr = (v: unknown) => v === undefined || (typeof v === "string" && v.length > 0);
		if (!usesLadder || !validKind || !validTrig || !validFbAtt || !validFbTries || !validLadder ||
			!validOptStr(raw.trigger_instance_id) || !validOptStr(raw.trigger_builder_attempt_id)) {
			throw new Error(`Invalid or unsupported escalation record (${basename(path)})`);
		}
		return raw as unknown as EscalationRecord;
	}
	throw new Error(`Invalid or unsupported escalation record (${basename(path)})`);
}

function readReviewRecord(path: string, label: string): unknown {
	try {
		return readRegularJsonNoSymlink<unknown>(path, label);
	} catch (error) {
		throw new Error(`Invalid or unsupported ${label} (${basename(path)}): ${errorMessage(error)}`);
	}
}

function resolveReviewResultVersion(dir: string, topology?: Topology, recordVersion?: number): number | undefined {
	const fromRecord = resolveRecordVersion({ version: recordVersion });
	if (fromRecord !== undefined) return fromRecord;
	let resolved = topology;
	const manifestFile = join(dir, "manifest.json");
	if (existsSync(manifestFile)) {
		try {
			const raw = readJson<{ version?: number; topology?: Topology; factory_knowledge?: unknown; learned_constraints?: unknown; lanes?: unknown; pane_manifest?: ReadonlyArray<{ kind?: NodeKind }> }>(manifestFile);
			const fromManifest = resolveRecordVersion({
				version: raw.version,
				hasKnowledge: raw.factory_knowledge !== undefined,
				hasConstraints: raw.learned_constraints !== undefined,
				hasLanes: raw.lanes !== undefined,
				hasCommand: raw.pane_manifest?.some(e => e.kind === "command"),
			});
			if (fromManifest !== undefined) return fromManifest;
			if (resolved === undefined && (raw.topology === "chain" || raw.topology === "graph")) {
				resolved = raw.topology;
			}
		} catch { /* ignore unreadable manifest */ }
	}
	return resolved ? expectedResultVersion({ topology: resolved, review_plan: { loops: [] } }) : undefined;
}

export function reviewVerdict(loop: ReviewLoop, result: BootstrapResult): "approve" | "reject" | undefined {
	if (result.status !== "success") return;
	const value = result.outputs?.[loop.field];
	let verdict: "approve" | "reject";
	if (value === loop.approve) verdict = "approve";
	else if (value === loop.reject) verdict = "reject";
	else throw new Error("Successful review has no validated verdict");
	if (loop.structured_review) {
		validateStructuredReviewResult(loop, result, verdict);
	}
	return verdict;
}

/** Highest loop iteration that is currently authorized (1, or highest contiguous reserved revision). */
export function currentLoopIteration(dir: string, run: string, loop: ReviewLoop): number {
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	const maxAllowed = fallbackMaxReviewAttempt(loop, esc);
	let current = esc ? esc.fallback_attempt : 1;
	const start = esc ? esc.fallback_attempt + 1 : 2;
	for (let n = start; n <= maxAllowed; n++) {
		try {
			if (revisionReserved(dir, run, loop, n)) current = n;
			else break;
		} catch {
			break;
		}
	}
	return current;
}

/** Routes persisted review results can take. A rejected review needs a durable reservation to send feedback. */
export function reviewRoutes(dir: string, identity: CompletionIdentity, plan: ReviewPlan, result: BootstrapResult, outbound: string[]) {
	const rootInstance = resolveLadderRootInstance(dir, identity.run_id, identity.instance_id);
	const loop = reviewLoopFor(plan, rootInstance);
	const attempt = attemptNumber(identity.attempt_id);
	if (!loop) return outbound.map(instance => ({ instance, attempt: 1 }));
	if (result.status === "failure") return [];
	if (loop.reviewer !== rootInstance) {
		const isFallback = isFallbackInstance(loop, rootInstance);
		const isBuilder = rootInstance === loop.target || isFallback;
		const iteration = isBuilder
			? (isFallback
				? (explicitReviewForBuilder(dir, identity.run_id, loop, { instance: rootInstance, attempt })
					?? (loop.fallback?.model_ladder?.length ? currentLoopIteration(dir, identity.run_id, loop) : reviewAttemptForBuilder(dir, identity.run_id, loop, { instance: rootInstance, attempt })))
				: loop.builder_ladder_tries !== undefined
					? (explicitReviewForBuilder(dir, identity.run_id, loop, { instance: loop.target, attempt })
						?? currentLoopIteration(dir, identity.run_id, loop))
					: reviewAttemptForBuilder(dir, identity.run_id, loop, { instance: loop.target, attempt }))
			: attempt;
		if (iteration === undefined) return [];
		if (isFallback) {
			return [loopMemberRoute(dir, identity.run_id, loop.reviewer, iteration)];
		}
		return outbound.flatMap(instance => loop.members.includes(instance)
			? [loopMemberRoute(dir, identity.run_id, instance, iteration)]
			: attempt === 1 ? [{ instance, attempt: 1 }] : []);
	}
	const verdict = reviewVerdict(loop, result);
	if (verdict === "approve") return outbound.map(instance => ({ instance, attempt: 1 }));
	if (verdict === "reject" && loop.fallback?.instance_id) {
		const esc = readEscalation(dir, identity.run_id, loop);
		if (esc && attempt === esc.trigger_attempt && esc.trigger_kind !== "failure" && esc.trigger_kind !== "unreachable") {
			return [{ instance: loop.fallback.instance_id, attempt: esc.fallback_attempt }];
		}
	}
	if (verdict === "reject" && revisionReserved(dir, identity.run_id, loop, attempt + 1) && (loopUsesLadders(loop) || !revisionLimit(loop, attempt + 1))) {
		return [reviewFeedbackDestination(dir, identity.run_id, loop, attempt)];
	}
	return [];
}

function loopMemberRoute(dir: string, run: string, root: string, attempt: number) {
	return { instance: resolveLadderAttemptRecord(dir, run, root, attempt, true).instance_id, attempt };
}

const reservePath = (dir: string, loop: ReviewLoop, attempt: number) =>
	join(dir, `${loop.reviewer}.${attempt}.revision.json`);

export function revisionReserved(dir: string, run: string, loop: ReviewLoop, attempt: number): boolean {
	const path = reservePath(dir, loop, attempt);
	if (!pathEntryExists(path)) return false;
	const raw = readReviewRecord(path, "revision reservation");
	if (!isRecord(raw) || raw.version !== 1 || raw.run_id !== run || raw.reviewer !== loop.reviewer || raw.attempt !== attempt) {
		throw new Error(`Invalid or unsupported revision reservation (${basename(path)})`);
	}
	return true;
}

function revisionLimit(loop: ReviewLoop, attempt: number): string | undefined {
	if (attempt > loop.max_revisions + 1) return `Review loop exhausted its revision limit (${loop.target} → ${loop.reviewer})`;
}

export type RevisionLimit = "loop_limit" | "run_budget";
export interface RevisionCapacity {
	loop_revisions_remaining: number;
	run_attempts_remaining: number;
	attempts_per_iteration: number;
	remaining_iterations: number;
	on_exhausted: ReviewLoop["on_exhausted"];
	blocked_by?: RevisionLimit;
}

/** Return whether `attempt` of `instance` is authorized by an ordinary reservation or a committed escalation. */
export function attemptAuthorized(dir: string, run: string, loop: ReviewLoop, instance: string, attempt: number): boolean {
	const rootInstance = resolveLadderRootInstance(dir, run, instance);
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	if (isFallbackInstance(loop, rootInstance)) {
		if (!esc) return false;
		if (attempt === esc.fallback_attempt) return true;
		if (attempt > esc.fallback_attempt && attempt <= fallbackMaxReviewAttempt(loop, esc)) {
			const priorReview = explicitReviewForBuilder(dir, run, loop, { instance: rootInstance, attempt: attempt - 1 });
			if (priorReview !== undefined && revisionReserved(dir, run, loop, priorReview + 1)) return true;
			try {
				const chain = readNodeSuccessions(dir, run, rootInstance);
				if (chain.some(rec => attemptNumber(rec.successor_attempt_id) === attempt)) return true;
			} catch { /* ignore unreadable chain */ }
		}
		return false;
	}
	if (rootInstance === loop.target && attempt > 1) {
		const priorReview = loop.builder_ladder_tries !== undefined
			? explicitReviewForBuilder(dir, run, loop, { instance: loop.target, attempt: attempt - 1 })
			: reviewAttemptForBuilder(dir, run, loop, { instance: loop.target, attempt: attempt - 1 });
		return priorReview !== undefined && priorReview <= loop.max_revisions && revisionReserved(dir, run, loop, priorReview + 1);
	}
	if (esc && rootInstance === loop.reviewer) {
		if (attempt === esc.fallback_attempt) return true;
		if (attempt > esc.fallback_attempt && attempt <= fallbackMaxReviewAttempt(loop, esc)) {
			return revisionReserved(dir, run, loop, attempt);
		}
	}
	if (attempt <= loop.max_revisions + 1) {
		return loop.members.includes(rootInstance) && revisionReserved(dir, run, loop, attempt);
	}
	return false;
}

/** An active builder revision may fail before it is assigned to a review. Its feedback reservation still identifies the iteration. */
export function reviewIterationForBuilder(dir: string, run: string, loop: ReviewLoop, builder: BuilderAttempt): number | undefined {
	const recorded = explicitReviewForBuilder(dir, run, loop, builder);
	if (recorded !== undefined) return recorded;
	if (builder.instance === loop.target && builder.attempt > 1) {
		const previous = reviewAttemptForBuilder(dir, run, loop, { ...builder, attempt: builder.attempt - 1 });
		if (previous !== undefined && previous <= loop.max_revisions && revisionReserved(dir, run, loop, previous + 1)) return previous + 1;
	}
	return reviewAttemptForBuilder(dir, run, loop, builder);
}

export function reviewFeedbackDestination(dir: string, run: string, loop: ReviewLoop, review: number) {
	const builder = requireReviewedBuilderAttempt(dir, run, loop, review);
	const resolved = builder.instance === loop.target || isFallbackInstance(loop, builder.instance)
		? resolveBuilderAttemptRecord(dir, run, builder.instance, builder.attempt, true)
		: undefined;
	return { instance: resolved?.instance_id ?? builder.instance, attempt: builder.attempt + 1 };
}

/** Resolve expected predecessor identity and attempt when starting a loop member or fallback worker. */
export function revisionSourceForAttempt(
	dir: string,
	run: string,
	loop: ReviewLoop,
	instance: string,
	nextAttempt: number,
	defaultPredecessor: string | undefined,
): { predecessor: string | undefined; predecessor_attempt: number } {
	const rootInstance = resolveLadderRootInstance(dir, run, instance);
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	if (isFallbackInstance(loop, rootInstance)) {
		if (!esc || nextAttempt <= esc.fallback_attempt) {
			if (esc?.trigger_kind === "failure" || esc?.trigger_kind === "unreachable") {
				return {
					predecessor: esc.trigger_instance_id ?? loop.target,
					predecessor_attempt: attemptNumber(esc.trigger_builder_attempt_id),
				};
			}
			return { predecessor: loop.reviewer, predecessor_attempt: esc?.trigger_attempt ?? (loop.max_revisions + 1) };
		}
		const previousReview = explicitReviewForBuilder(dir, run, loop, { instance: rootInstance, attempt: nextAttempt - 1 });
		if (previousReview === undefined) throw new Error(`Missing review of ${rootInstance}.${nextAttempt - 1}`);
		return { predecessor: loop.reviewer, predecessor_attempt: previousReview };
	}
	if (rootInstance === loop.target && nextAttempt > 1) {
		const previousReview = loop.builder_ladder_tries !== undefined
			? explicitReviewForBuilder(dir, run, loop, { instance: loop.target, attempt: nextAttempt - 1 })
			: reviewAttemptForBuilder(dir, run, loop, { instance: loop.target, attempt: nextAttempt - 1 });
		if (previousReview === undefined) throw new Error(`Missing review of ${loop.target}.${nextAttempt - 1}`);
		return { predecessor: loop.reviewer, predecessor_attempt: previousReview };
	}
	if (rootInstance !== instance && !defaultPredecessor) defaultPredecessor = readRootWorkerConfigSafe(dir, rootInstance)?.predecessor;
	const fallbackReview = rootInstance === loop.reviewer && esc !== undefined && nextAttempt >= esc.fallback_attempt;
	if (defaultPredecessor === loop.target || fallbackReview) {
		if (fallbackReview && loop.fallback?.model_ladder?.length && !readReviewPairing(dir, run, loop, nextAttempt)) {
			const input = reviewMemberInputAttempt(dir, run, rootInstance, nextAttempt, loop.fallback!.instance_id!, true);
			if (input) return { predecessor: loop.fallback!.instance_id!, predecessor_attempt: attemptNumber(input) };
		}
		if (!fallbackReview && loop.builder_ladder_tries !== undefined && !readReviewPairing(dir, run, loop, nextAttempt)) {
			const input = reviewMemberInputAttempt(dir, run, rootInstance, nextAttempt, loop.target, true);
			if (input) return { predecessor: loop.target, predecessor_attempt: attemptNumber(input) };
		}
		const builder = reviewedBuilderAttempt(dir, run, loop, nextAttempt);
		if (!builder) return { predecessor: undefined, predecessor_attempt: nextAttempt };
		if (fallbackReview || builder.instance === defaultPredecessor) return { predecessor: builder.instance, predecessor_attempt: builder.attempt };
	}
	return { predecessor: defaultPredecessor, predecessor_attempt: nextAttempt };
}

function computeBudgetState(dir: string, run: string, plan: ReviewPlan, loopForStrictCheck: ReviewLoop | undefined, attemptForStrictCheck: number, strict: boolean) {
	let reserved = plan.node_count;
	let protectedFallback = 0;
	let committedFallback = 0;
	const files = strict ? readdirSync(dir) : [];
	for (const candidate of plan.loops) {
		const escalation = readEscalation(dir, run, candidate);
		const finalized = Boolean(readFinalizeRecord(dir, run, candidate, candidate.reviewer));
		const fbTries = fallbackTriesOf(candidate.fallback);
		const maxScan = fallbackMaxReviewAttempt(candidate, escalation);
		const prefix = `${candidate.reviewer}.`;
		const suffix = ".revision.json";
		if (strict && files.some(name => {
			if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
			const n = name.slice(prefix.length, -suffix.length);
			return !/^[1-9]\d*$/.test(n) || Number(n) < 2 || Number(n) > maxScan;
		})) throw new Error(`Out-of-plan revision reservation for ${candidate.reviewer}`);
		let gap = false;
		let fbReviewRevisions = 0;
		for (let n = 2; n <= maxScan; n++) {
			if (escalation && n === escalation.fallback_attempt) {
				// The escalation record itself pays for the fallback's first pair.
				// If a pre-escalation rejection already reserved this slot and the builder then failed
				// before another review ran, still count the builder attempt spent under that reservation.
				if (revisionReserved(dir, run, candidate, n)) {
					reserved += 1;
				}
				gap = false;
				continue;
			}
			const isFbRevision = Boolean(escalation && n > escalation.fallback_attempt);
			if (!revisionReserved(dir, run, candidate, n)) {
				const hasWork = strict && candidate.members.some(instance => {
					if (isFbRevision && instance === candidate.target) return false;
					const memberAttempt = reviewMemberAttempt(dir, run, candidate, n, instance);
					if (memberAttempt === undefined) return false;
					// A ladder builder's failure retry is paid for by its succession record (no review_revision),
					// not by a review revision slot; only count work if an explicit review pairing claims it.
					if (instance === candidate.target && candidate.builder_ladder_tries !== undefined && !readReviewPairing(dir, run, candidate, n)) {
						try {
							const paidBySuccession = readNodeSuccessions(dir, run, instance).some(
								rec => rec.review_revision === undefined && attemptNumber(rec.successor_attempt_id) === memberAttempt,
							);
							if (paidBySuccession) return false;
						} catch { /* unreadable chain fails closed below */ }
					}
					const fileInst = resolveLadderAttemptRecord(dir, run, instance, memberAttempt, true).instance_id;
					if (!files.some(name => name.startsWith(`${fileInst}.${memberAttempt}.`) && /(?:handoff(?:-offer|-claim)?|result|outcome-claim|disposition)\.json$/.test(name))) return false;
					return instance !== candidate.target || reviewIterationForBuilder(dir, run, candidate, { instance, attempt: memberAttempt }) === n;
				});
				if (!hasWork || !revisionReserved(dir, run, candidate, n)) {
					if (hasWork || (strict && candidate === loopForStrictCheck && n <= attemptForStrictCheck)) throw new Error(`Missing revision reservation for ${candidate.reviewer}.${n}`);
					gap = true;
					continue;
				}
			}
			if (strict && gap) throw new Error(`Noncontiguous revision reservations for ${candidate.reviewer}.${n}`);
			if (isFbRevision) {
				reserved += 2;
				fbReviewRevisions += 1;
			} else {
				reserved += candidate.members.length;
			}
		}
		if (strict && candidate.fallback?.instance_id) {
			const fbInst = candidate.fallback.instance_id;
			const escAttempt = escalation?.fallback_attempt ?? fallbackAttemptNumber(candidate);
			const hasEscWork = files.some(name =>
				name.startsWith(`${fbInst}.`) && /(?:handoff(?:-offer|-claim)?|result|outcome-claim|disposition)\.json$/.test(name) ||
				name.startsWith(`${candidate.reviewer}.${escAttempt}.`) && /(?:handoff(?:-offer|-claim)?|result|outcome-claim|disposition)\.json$/.test(name),
			);
			if (hasEscWork && !escalation) {
				throw new Error(`Missing escalation record for ${candidate.reviewer}.${escAttempt}`);
			}
		}
		if (escalation) {
			let fbFailureSuccessions = 0;
			try {
				fbFailureSuccessions = readNodeSuccessions(dir, run, escalation.fallback_instance_id)
					.filter(rec => rec.review_revision === undefined).length;
			} catch { /* ignore unreadable chain here */ }
			committedFallback += 2 * (1 + fbReviewRevisions);
			reserved += 2;
			if (!finalized && fbTries > 1) {
				const fbUsed = 2 * (1 + fbReviewRevisions) + fbFailureSuccessions;
				protectedFallback += Math.max(0, 2 * fbTries - fbUsed);
			}
		} else if (candidate.fallback && !finalized) {
			protectedFallback += 2 * fbTries;
		}
	}
	// Count node-failure successions across the run (ladder retries share the same run-wide budget).
	// Successions with `review_revision` are already paid for by `<reviewer>.<rev>.revision.json`.
	for (const rootId of successionRootInstances(dir)) {
		try {
			reserved += readNodeSuccessions(dir, run, rootId).filter(rec => rec.review_revision === undefined).length;
		} catch {
			// Corrupt succession chains fail closed elsewhere; do not throw during status summaries.
		}
	}
	if (strict && reserved > plan.max_total_attempts) throw new Error("Revision reservations exceed the bound run attempt budget");
	return { reserved, protectedFallback, committedFallback };
}

/** Return budget breakdown for status and reporting (separating reservations from committed/protected fallback capacity). */
export function reviewBudgetSummary(dir: string, run: string, plan: ReviewPlan) {
	const { reserved, protectedFallback, committedFallback } = computeBudgetState(dir, run, plan, undefined, 1, false);
	return {
		max_total_attempts: plan.max_total_attempts,
		reserved_attempts: reserved,
		protected_fallback_attempts: protectedFallback,
		committed_fallback_attempts: committedFallback,
		available_attempts: Math.max(0, plan.max_total_attempts - reserved - protectedFallback),
	};
}

export function revisionCapacity(
	dir: string,
	run: string,
	plan: ReviewPlan,
	loop: ReviewLoop,
	attempt: number,
	strict = false,
	options?: { builderTriesRemaining?: number },
): RevisionCapacity {
	const { reserved, protectedFallback } = computeBudgetState(dir, run, plan, loop, attempt, strict);
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	const inFallback = Boolean(esc && attempt >= esc.fallback_attempt);
	// Inside an escalated fallback, the fallback's own protected pairs are available to it rather than blocking it.
	const run_attempts_remaining = Math.max(0, plan.max_total_attempts - reserved - (inFallback ? 0 : protectedFallback));
	const loop_revisions_remaining = options?.builderTriesRemaining !== undefined
		? Math.max(0, options.builderTriesRemaining)
		: inFallback
			? Math.max(0, fallbackMaxReviewAttempt(loop, esc) - attempt)
			: Math.max(0, loop.max_revisions + 1 - attempt);
	const attempts_per_iteration = loop.members.length;
	const remaining_iterations = Math.min(loop_revisions_remaining, Math.floor(run_attempts_remaining / attempts_per_iteration));
	const blocked_by = loop_revisions_remaining === 0 ? "loop_limit" : remaining_iterations === 0 ? "run_budget" : undefined;
	return { loop_revisions_remaining, run_attempts_remaining, attempts_per_iteration, remaining_iterations, on_exhausted: loop.on_exhausted, ...(blocked_by ? { blocked_by } : {}) };
}

export function revisionExhaustionReason(loop: ReviewLoop, limit: RevisionLimit): string {
	return limit === "loop_limit" ? revisionLimit(loop, fallbackAttemptNumber(loop))! : "Run attempt budget exhausted";
}

/** Reserve a whole loop iteration before offering any part of it. Retries reuse the same reservation. */
export async function reserveRevision(dir: string, run: string, plan: ReviewPlan, loop: ReviewLoop, attempt: number, strict = false, options?: { builderTriesRemaining?: number }): Promise<string | undefined> {
	const limit = loopUsesLadders(loop) ? undefined : revisionLimit(loop, attempt);
	if (limit && !strict) return limit;
	return withRunLock(join(dir, "review-budget"), async () =>
		withSyncRunLock(loopLock(dir, loop), () => {
			if (readFinalization(dir, run, loop, loop.reviewer)) return;
			const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
			const capacity = revisionCapacity(dir, run, plan, loop, attempt - 1, strict, options);
			if (revisionReserved(dir, run, loop, attempt)) return;
			if (esc && attempt > fallbackMaxReviewAttempt(loop, esc)) {
				return revisionExhaustionReason(loop, "loop_limit");
			}
			if (esc && attempt > esc.fallback_attempt && attempt <= fallbackMaxReviewAttempt(loop, esc)) {
				// Fallback revisions are paid for by the fallback's reserved/protected capacity, not unreserved budget.
				const { reserved } = computeBudgetState(dir, run, plan, loop, attempt - 1, strict);
				if (options?.builderTriesRemaining !== undefined && options.builderTriesRemaining <= 0) {
					return revisionExhaustionReason(loop, "loop_limit");
				}
				if (plan.max_total_attempts - reserved < 2) {
					return revisionExhaustionReason(loop, "run_budget");
				}
				publishExclusive(reservePath(dir, loop, attempt), JSON.stringify({ version: 1, run_id: run, reviewer: loop.reviewer, attempt }) + "\n", strict);
				return;
			}
			if (capacity.blocked_by) return revisionExhaustionReason(loop, capacity.blocked_by);
			publishExclusive(reservePath(dir, loop, attempt), JSON.stringify({ version: 1, run_id: run, reviewer: loop.reviewer, attempt }) + "\n", strict);
		}),
	);
}

/** Atomically commit a planned fallback escalation when caller already holds the `review-budget` lock. */
export function commitEscalationLocked(
	dir: string,
	run: string,
	plan: ReviewPlan,
	loop: ReviewLoop,
	attempt: number,
	handoffId: string,
	strict = false,
	options?: {
		triggerKind?: EscalationTriggerKind;
		triggerInstanceId?: string;
		triggerBuilderAttemptId?: string;
	},
): { record?: EscalationRecord; exhausted?: string } {
	const usesLadder = loopUsesLadders(loop);
	const triggerKind: EscalationTriggerKind = options?.triggerKind ?? "rejection";
	if (!loop.fallback?.instance_id) {
		return { exhausted: revisionLimit(loop, attempt + 1) ?? "Escalation not allowed" };
	}
	if (usesLadder) {
		const minTrigger = triggerKind === "rejection" ? 1 : 0;
		if (!Number.isInteger(attempt) || attempt < minTrigger || attempt > loop.max_revisions + 1) {
			return { exhausted: revisionLimit(loop, attempt + 1) ?? "Escalation not allowed" };
		}
	} else if (attempt !== loop.max_revisions + 1 || triggerKind !== "rejection") {
		return { exhausted: revisionLimit(loop, attempt + 1) ?? "Escalation not allowed" };
	}
	return withSyncRunLock(loopLock(dir, loop), () => {
		if (readFinalization(dir, run, loop, loop.reviewer)) return {};
		const existing = readEscalation(dir, run, loop);
		if (existing) {
			if (existing.trigger_attempt === attempt && existing.handoff_id === handoffId) {
				return { record: existing };
			}
			throw new Error(`Conflicting escalation record for ${loop.reviewer}`);
		}
		const { reserved } = computeBudgetState(dir, run, plan, loop, attempt, strict);
		if (plan.max_total_attempts - reserved < 2) {
			return { exhausted: revisionExhaustionReason(loop, "run_budget") };
		}
		const now = new Date().toISOString();
		const record: EscalationRecord = usesLadder
			? {
				version: ESCALATION_LADDER_VERSION,
				run_id: run,
				reviewer: loop.reviewer,
				target: loop.target,
				fallback_instance_id: loop.fallback!.instance_id!,
				fallback_persona: loop.fallback!.persona,
				...(loop.fallback!.model !== undefined ? { fallback_model: loop.fallback!.model } : {}),
				...(loop.fallback!.model_ladder ? { fallback_model_ladder: loop.fallback!.model_ladder.map(r => ({ ...r })) } : {}),
				fallback_tries: fallbackTriesOf(loop.fallback),
				trigger_kind: triggerKind,
				...(options?.triggerInstanceId ? { trigger_instance_id: options.triggerInstanceId } : {}),
				...(options?.triggerBuilderAttemptId ? { trigger_builder_attempt_id: options.triggerBuilderAttemptId } : {}),
				trigger_attempt: attempt,
				fallback_attempt: attempt + 1,
				phase: "committed",
				handoff_id: handoffId,
				committed_at: now,
				updated_at: now,
			}
			: {
				version: ESCALATION_VERSION,
				run_id: run,
				reviewer: loop.reviewer,
				target: loop.target,
				fallback_instance_id: loop.fallback!.instance_id!,
				fallback_persona: loop.fallback!.persona,
				...(loop.fallback!.model !== undefined ? { fallback_model: loop.fallback!.model } : {}),
				trigger_attempt: attempt,
				fallback_attempt: attempt + 1,
				phase: "committed",
				handoff_id: handoffId,
				committed_at: now,
				updated_at: now,
			};
		publishExclusive(escalationPath(dir, loop.reviewer), JSON.stringify(record, null, 2) + "\n", strict);
		return { record };
	});
}

/** Atomically commit the single planned fallback escalation pass (reserving 2 attempts once) under the budget & loop locks. */
export async function commitEscalation(
	dir: string,
	run: string,
	plan: ReviewPlan,
	loop: ReviewLoop,
	attempt: number,
	handoffId: string,
	strict = false,
	options?: {
		triggerKind?: EscalationTriggerKind;
		triggerInstanceId?: string;
		triggerBuilderAttemptId?: string;
	},
): Promise<{ record?: EscalationRecord; exhausted?: string }> {
	return withRunLock(join(dir, "review-budget"), async () =>
		commitEscalationLocked(dir, run, plan, loop, attempt, handoffId, strict, options),
	);
}

/** Update an existing committed escalation record's phase, Host handles, or error under the loop lock. */
export function updateEscalation(
	dir: string,
	run: string,
	loop: ReviewLoop,
	updater: (current: EscalationRecord) => Partial<EscalationRecord>,
): EscalationRecord {
	return withSyncRunLock(loopLock(dir, loop), () => {
		const current = readEscalation(dir, run, loop);
		if (!current) throw new Error(`Missing escalation record for ${loop.reviewer}`);
		const patch = updater(current);
		const next: EscalationRecord = {
			...current,
			...patch,
			version: current.version,
			run_id: current.run_id,
			reviewer: current.reviewer,
			target: current.target,
			fallback_instance_id: current.fallback_instance_id,
			fallback_persona: current.fallback_persona,
			trigger_attempt: current.trigger_attempt,
			fallback_attempt: current.fallback_attempt,
			handoff_id: current.handoff_id,
			committed_at: current.committed_at,
			updated_at: new Date().toISOString(),
		};
		atomicJson(escalationPath(dir, loop.reviewer), next);
		return next;
	});
}

interface Finalization {
	version: 1 | 2;
	/** A non-successful iteration settled while no whole revision fit. Not a rejection verdict. */
	settled_capacity?: RevisionLimit;
	run_id: string;
	instance_id: string;
	attempt_id: string;
	finalized_by: string;
	exhausted?: { state: "needs_attention" | "failed"; reason: string };
}

export function finalizedReviewRejection(
	loop: ReviewLoop, finalization: Finalization | undefined, node_id: string, result: BootstrapResult | undefined,
): Finalization["exhausted"] {
	if (finalization?.instance_id !== loop.reviewer) return;
	if (finalization.exhausted) return finalization.exhausted;
	if (result?.status === "success" && result.outputs?.[loop.field] === loop.reject) {
		return { state: "failed", reason: `${node_id} rejected the work and the review loop was finalized: ${result.summary}` };
	}
}

/** A finalized decision without approval closes its forward edges under every dependency policy. */
export function blockedReviewForwardEdge(
	loop: ReviewLoop, finalization: Finalization | undefined, node_id: string,
	execution: NodeExecution | undefined, result?: BootstrapResult,
): Extract<AdmissionDecision, { outcome: "blocked" }> | undefined {
	if (finalization?.instance_id !== loop.reviewer || !execution) return;
	const rejection = finalizedReviewRejection(loop, finalization, node_id, result);
	if (rejection) return { admit: false, outcome: "blocked", reason: rejection.reason, causes: [{ node_id, ...rejection }] };
	if (execution.state === "partial") {
		const reason = `${node_id} reported a partial result: ${execution.reason ?? "review was inconclusive"}`;
		return { admit: false, outcome: "blocked", reason, causes: [{ node_id, state: "partial", reason: execution.reason ?? reason }] };
	}
	const decision = decideAdmission({ policy: "require_success", predecessor: { node_id, execution } });
	if (!decision.admit && decision.outcome === "blocked") return decision;
}

export const finalizePath = (dir: string, instance: string) => join(dir, `${instance}.finalize.json`);
const transitionPath = (dir: string, instance: string, fromAttempt: number) => join(dir, `${instance}.${fromAttempt}.transition.json`);

interface LoopTransition {
	version: 1;
	run_id: string;
	instance_id: string;
	from_attempt: number;
	winner: "revision" | "finalized";
	next_attempt?: number;
}

export function readLoopTransition(dir: string, run: string, instance: string, fromAttempt: number): LoopTransition | undefined {
	const path = transitionPath(dir, instance, fromAttempt);
	if (!existsSync(path)) return;
	const raw = readReviewRecord(path, "loop transition record");
	if (!isRecord(raw) || raw.version !== 1 || raw.run_id !== run || raw.instance_id !== instance ||
		raw.from_attempt !== fromAttempt || (raw.winner !== "revision" && raw.winner !== "finalized") ||
		(raw.winner === "revision" && raw.next_attempt !== fromAttempt + 1)) {
		throw new Error(`Invalid or unsupported loop transition record (${basename(path)})`);
	}
	return raw as unknown as LoopTransition;
}

const loopLock = (dir: string, loop: ReviewLoop) => join(dir, `${loop.reviewer}.review`);

/** A failure replacement may claim only its still-open, already-reserved iteration. */
export function claimLoopMemberSuccession<T>(dir: string, run: string, loop: ReviewLoop, instance: string, attempt: number, claim: () => T): T {
	return withSyncRunLock(loopLock(dir, loop), () => {
		if (readFinalization(dir, run, loop, loop.reviewer) ||
			(attempt > 1 && !attemptAuthorized(dir, run, loop, instance, attempt)) ||
			resolveLadderAttemptRecord(dir, run, resolveLadderRootInstance(dir, run, instance), attempt, true).instance_id !== instance) {
			throw new Error("Loop iteration is finalized or no longer assigned to this replacement");
		}
		return claim();
	});
}

/** Claims and finalization serialize across the whole loop, including claims by different members. */
export function claimRevisionTransition(dir: string, run: string, loop: ReviewLoop, instance: string, fromAttempt: number, nextAttempt: number): { outcome: "proceed" } | { outcome: "rejected"; reason: string } {
	return withSyncRunLock(loopLock(dir, loop), () => {
		if (readFinalization(dir, run, loop, loop.reviewer) || readFinalization(dir, run, loop, instance)) {
			return { outcome: "rejected", reason: "node finalized" };
		}
		if (isFallbackInstance(loop, resolveLadderRootInstance(dir, run, instance))) {
			const esc = readEscalation(dir, run, loop);
			if (!esc) {
				return { outcome: "rejected", reason: "missing committed escalation" };
			}
			if (nextAttempt === esc.fallback_attempt) return { outcome: "proceed" };
		}
		const record: LoopTransition = { version: 1, run_id: run, instance_id: instance, from_attempt: fromAttempt, winner: "revision", next_attempt: nextAttempt };
		if (publishExclusive(transitionPath(dir, instance, fromAttempt), JSON.stringify(record) + "\n")) return { outcome: "proceed" };
		const prior = readLoopTransition(dir, run, instance, fromAttempt);
		if (prior?.winner === "revision" && prior.next_attempt === nextAttempt) return { outcome: "proceed" };
		return { outcome: "rejected", reason: "node finalized" };
	});
}

export function deadLoopMembers(
	dir: string,
	loop: ReviewLoop,
	roster: ReadonlyArray<Pick<AgentLaunch, "instance_id" | "node_id"> & Partial<Pick<AgentLaunch, "status">>>,
	excludeInstance?: string,
): Array<{ instance_id: string; node_id: string }> {
	const dead: Array<{ instance_id: string; node_id: string }> = [];
	const run = readRootWorkerConfigSafe(dir, loop.target)?.task_id ?? "";
	const escalated = Boolean(loop.fallback?.instance_id && existsSync(escalationPath(dir, loop.reviewer)));
	const candidates = escalated
		? [...loop.members.filter(id => id !== loop.target), loop.fallback!.instance_id!]
		: loop.members;
	for (const memberId of candidates) {
		if (memberId === excludeInstance || (excludeInstance && resolveLadderRootInstance(dir, run, excludeInstance) === memberId)) continue;
		const fallbackMember = isFallbackInstance(loop, memberId);
		const rosterEntry = roster.find(item => item.instance_id === (fallbackMember ? loop.target : memberId));
		if (!rosterEntry) continue;
		const nodeId = fallbackMember ? loop.on_reject : rosterEntry.node_id;
		// An unfinished ladder is managed by the dispatcher, not the dead parked-agent path.
		const speaker = resolveLadderNodeSpeaker(dir, run, memberId);
		if (speaker.state === "waiting") continue;
		if (speaker.state === "not_ladder" && !fallbackMember && rosterEntry.status === "closed") {
			dead.push({ instance_id: memberId, node_id: nodeId });
			continue;
		}
		const readyFile = readyPath(dir, speaker.state === "done" ? speaker.final.last_instance_id : memberId);
		if (existsSync(readyFile)) {
			try {
				if (!processAlive(parseWorkerReady(readJson<unknown>(readyFile)))) {
					dead.push({ instance_id: memberId, node_id: nodeId });
				}
			} catch { /* unreadable ready file is handled elsewhere */ }
		}
	}
	return dead;
}

function readFinalizeRecord(dir: string, run: string, loop: ReviewLoop, instance: string): Finalization | undefined {
	const path = finalizePath(dir, instance);
	if (!pathEntryExists(path)) return;
	const raw = readReviewRecord(path, "finalization record");
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	const maxAllowed = loop.fallback?.instance_id && (instance === loop.reviewer || isFallbackInstance(loop, instance))
		? fallbackMaxReviewAttempt(loop, esc)
		: loop.max_revisions + 1;
	const isFallbackFailedByDispatcher = Boolean(
		isRecord(raw) && raw.finalized_by === "dispatcher" && isRecord(raw.exhausted) && raw.exhausted.state === "failed" &&
		loop.fallback?.instance_id !== undefined &&
		esc !== undefined && attemptNumber(String(raw.attempt_id)) >= esc.fallback_attempt &&
		attemptNumber(String(raw.attempt_id)) <= fallbackMaxReviewAttempt(loop, esc),
	);
	if (!isRecord(raw) || (raw.version !== 1 && raw.version !== 2) || raw.run_id !== run || raw.instance_id !== instance ||
		(raw.version === 1 ? raw.settled_capacity !== undefined : (raw.settled_capacity !== "loop_limit" && raw.settled_capacity !== "run_budget") || instance !== loop.reviewer || raw.exhausted !== undefined) ||
		(typeof raw.finalized_by !== "string" || (!loop.members.includes(raw.finalized_by) && raw.finalized_by !== "dispatcher")) ||
		!Array.from({ length: maxAllowed }, (_, i) => `${instance}.${i + 1}`).includes(String(raw.attempt_id)) ||
		(raw.exhausted !== undefined && (!isRecord(raw.exhausted) ||
			(raw.exhausted.state !== loop.on_exhausted && !(raw.finalized_by === "dispatcher" && raw.exhausted.state === "needs_attention") &&
				!isFallbackFailedByDispatcher) ||
			typeof raw.exhausted.reason !== "string" || instance !== loop.reviewer))) {
		throw new Error(`Invalid or unsupported finalization record (${basename(path)})`);
	}
	return raw as unknown as Finalization;
}

function finishedAttempt(dir: string, instance: string, attempt: number, run: string): boolean {
	const key = resolveLadderAttemptRecord(dir, run, instance, attempt, true).key;
	return existsSync(resultPath(dir, key)) || existsSync(dispositionPath(dir, key));
}

function recoverTransitionFinalization(dir: string, run: string, loop: ReviewLoop, instance: string, attempt: number, topology?: Topology, recordVersion?: number): Finalization {
	const attempt_id = `${instance}.${attempt}`;
	let reason: string | undefined;
	// Older workers wrote the transition first. Their saved decision and reservations recover
	// the exhaustion cause even if the finalize record was never published.
	const actor = resolveLadderAttemptRecord(dir, run, instance, attempt, true);
	if (instance === loop.reviewer && existsSync(resultPath(dir, actor.key))) {
		const version = resolveReviewResultVersion(dir, topology, recordVersion);
		const saved = parseCompletion(readJson<unknown>(resultPath(dir, actor.key)), { run_id: run, instance_id: actor.instance_id, attempt_id: actor.attempt_id, ...(version !== undefined ? { version } : {}) });
		if (reviewVerdict(loop, saved.result) === "reject") {
			reason = revisionLimit(loop, attempt + 1) ??
				(saved.review_plan && !revisionReserved(dir, run, loop, attempt + 1) ? "Run attempt budget exhausted" : undefined);
		}
	}
	return {
		version: 1, run_id: run, instance_id: instance, attempt_id, finalized_by: loop.reviewer,
		...(reason ? { exhausted: { state: loop.on_exhausted, reason } } : {}),
	};
}

export function readFinalization(dir: string, run: string, loop: ReviewLoop, instance: string, topology?: Topology, recordVersion?: number): Finalization | undefined {
	let finalizedAttempt: number | undefined;
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	const maxAttempt = fallbackMaxReviewAttempt(loop, esc);
	for (let n = 1; n <= maxAttempt; n++) {
		if (readLoopTransition(dir, run, instance, n)?.winner === "finalized") finalizedAttempt = n;
	}
	const own = readFinalizeRecord(dir, run, loop, instance);
	if (own) return own;
	const decision = instance !== loop.reviewer && readFinalizeRecord(dir, run, loop, loop.reviewer);
	if (decision) {
		const attempt = attemptNumber(decision.attempt_id);
		const memberAttempt = instance === loop.target
			? (ladderTargetFallbackAttempt(dir, run, loop, attempt) ?? reviewMemberAttempt(dir, run, loop, attempt, instance))
			: reviewMemberAttempt(dir, run, loop, attempt, instance);
		if (memberAttempt !== undefined && finishedAttempt(dir, instance, memberAttempt, run) && readLoopTransition(dir, run, instance, memberAttempt)?.winner !== "revision") {
			return { version: 1, run_id: run, instance_id: instance, attempt_id: `${instance}.${memberAttempt}`, finalized_by: decision.finalized_by };
		}
	}
	if (finalizedAttempt !== undefined) return recoverTransitionFinalization(dir, run, loop, instance, finalizedAttempt, topology, recordVersion);
}

export function attemptStarted(dir: string, instance: string, attempt: number, entries = readdirSync(dir)): boolean {
	return entries.some(name => name.startsWith(`${instance}.${attempt}.`) && name.endsWith(".handoff.json")) ||
		existsSync(resultPath(dir, `${instance}.${attempt}`)) ||
		existsSync(dispositionPath(dir, `${instance}.${attempt}`));
}

/** Whether `attempt` of `instance` has been claimed or started (excludes unclaimed inbound offers). */
export function attemptClaimedOrStarted(dir: string, instance: string, attempt: number, entries = readdirSync(dir)): boolean {
	return entries.some(name => name.startsWith(`${instance}.${attempt}.`) && name.endsWith(".handoff.json")) ||
		existsSync(join(dir, `${instance}.${attempt}.progress.json`)) ||
		existsSync(resultPath(dir, `${instance}.${attempt}`)) ||
		existsSync(dispositionPath(dir, `${instance}.${attempt}`));
}

function revisionAhead(dir: string, run: string, loop: ReviewLoop, attempt: number): string | undefined {
	const entries = readdirSync(dir);
	const hasNextRevision = loop.builder_ladder_tries === undefined || (
		attempt + 1 <= loop.max_revisions + 1 && revisionReserved(dir, run, loop, attempt + 1)
	);
	for (const instance of loop.members) {
		if (instance === loop.target && !hasNextRevision) continue;
		const memberAttempt = reviewMemberAttempt(dir, run, loop, attempt, instance);
		if (memberAttempt === undefined) continue;
		const fileInst = resolveLadderAttemptRecord(dir, run, instance, memberAttempt + 1, true).instance_id;
		if (attemptStarted(dir, fileInst, memberAttempt + 1, entries)) return instance;
	}
	const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
	if (esc && loop.fallback?.instance_id && attempt === esc.trigger_attempt &&
		attemptStarted(dir, loop.fallback.instance_id, esc.fallback_attempt, entries)) {
		return loop.fallback.instance_id;
	}
}

function publishTransition(dir: string, run: string, instance: string, from_attempt: number, winner: LoopTransition["winner"]): void {
	const record: LoopTransition = {
		version: 1, run_id: run, instance_id: instance, from_attempt, winner,
		...(winner === "revision" ? { next_attempt: from_attempt + 1 } : {}),
	};
	if (!publishExclusive(transitionPath(dir, instance, from_attempt), JSON.stringify(record) + "\n") &&
		readLoopTransition(dir, run, instance, from_attempt)?.winner !== winner) {
		throw new Error(`Conflicting review transition for ${instance}.${from_attempt}`);
	}
}

/** When a ladder loop has no review pairing and no middle-node claim for `attempt`, read the latest attempt from the ladder's own records. */
function ladderTargetFallbackAttempt(dir: string, run: string, loop: ReviewLoop, attempt: number): number | undefined {
	if (loop.builder_ladder_tries === undefined || readReviewPairing(dir, run, loop, attempt)) return undefined;
	for (const mid of loop.members.slice(1, -1).reverse()) {
		const resolved = resolveIncomingBuilderAttempt(dir, run, loop, mid, `${mid}.${attempt}`);
		if (resolved?.instance === loop.target) return resolved.attempt;
	}
	try {
		const chain = readNodeSuccessions(dir, run, loop.target);
		const lastSeg = chain.at(-1);
		const inst = lastSeg ? lastSeg.successor_instance_id : loop.target;
		const start = lastSeg ? attemptNumber(lastSeg.successor_attempt_id) : 1;
		let latest = start;
		const maxScan = start + (loop.builder_ladder_tries ?? loop.max_revisions + 1) + 2;
		for (let n = start + 1; n <= maxScan; n++) {
			const key = `${inst}.${n}`;
			const hasArt = existsSync(resultPath(dir, key))
				|| existsSync(dispositionPath(dir, key))
				|| existsSync(join(dir, `${key}.error.json`))
				|| existsSync(join(dir, `${key}.from-${loop.reviewer}.handoff.json`));
			if (!hasArt) break;
			latest = n;
		}
		return latest;
	} catch {
		return undefined;
	}
}

function finalizeReviewLocked(dir: string, run: string, loop: ReviewLoop, attempt: number, reason: string | undefined, author: string, force: boolean, exhaustedState?: "needs_attention" | "failed", allowAhead = false, managed?: { plan: ReviewPlan; nonSuccess: boolean }, terminalReviewerLadder = false): void {
	let decision = readFinalization(dir, run, loop, loop.reviewer);
	if (decision && attemptNumber(decision.attempt_id) !== attempt) return;
	const ahead = revisionAhead(dir, run, loop, attempt);
	if (ahead) {
		if (allowAhead && !decision) {
			// A dead parked member makes the in-flight revision uncompletable; finalize the reviewer's attempt anyway.
		} else if (force && !decision) return;
		else throw new Error(`Cannot finalize ${ahead}: revision attempt ${attempt + 1} is running`);
	}
	const builder = reviewedBuilderAttempt(dir, run, loop, attempt);
	const isFallbackAttempt = Boolean(builder && isFallbackInstance(loop, builder.instance));
	const activeMembers = isFallbackAttempt ? [builder!.instance, loop.reviewer] : loop.members;
	const ladderTargetFallback = ladderTargetFallbackAttempt(dir, run, loop, attempt);
	const memberAttempt = (instance: string) =>
		instance === loop.target && ladderTargetFallback !== undefined
			? ladderTargetFallback
			: reviewMemberAttempt(dir, run, loop, attempt, instance);
	if (!decision && !force) {
		for (const instance of activeMembers) {
			const n = memberAttempt(instance);
			if (n === undefined) throw new Error(`Cannot finalize ${instance}: no attempt assigned to review ${attempt}`);
			if (!finishedAttempt(dir, instance, n, run)) throw new Error(`Cannot finalize ${instance}: attempt ${n} is still running`);
		}
	}
	// A dispatcher-settled reviewer ladder can run out without a saved verdict or result.
	if (!decision && !terminalReviewerLadder && !finishedAttempt(dir, loop.reviewer, attempt, run)) return;
	for (const instance of activeMembers) {
		const prior = readFinalization(dir, run, loop, instance);
		if (prior && attemptNumber(prior.attempt_id) !== memberAttempt(instance)) throw new Error(`Node ${instance} was already finalized`);
	}
	if (isFallbackAttempt) {
		const priorTarget = readFinalization(dir, run, loop, loop.target);
		if (priorTarget && attemptNumber(priorTarget.attempt_id) !== memberAttempt(loop.target)) {
			throw new Error(`Node ${loop.target} was already finalized`);
		}
	}
	const settled_capacity = !decision && managed?.nonSuccess ? revisionCapacity(dir, run, managed.plan, loop, attempt, true).blocked_by : undefined;
	decision ??= {
		version: settled_capacity ? 2 : 1, ...(settled_capacity ? { settled_capacity } : {}),
		run_id: run, instance_id: loop.reviewer, attempt_id: `${loop.reviewer}.${attempt}`, finalized_by: author,
		...(reason ? { exhausted: { state: exhaustedState ?? loop.on_exhausted, reason } } : {}),
	};
	// The decision record commits the loop to one attempt. The lock excludes revision
	// claims until then, and readers can recover member finalizations from it afterwards.
	publishExclusive(finalizePath(dir, loop.reviewer), JSON.stringify(decision) + "\n", Boolean(managed));
	const finalizeMemberInstance = (instance: string, memberAttempt: number | undefined, writeTransitionFromPrevious: boolean) => {
		if (memberAttempt === undefined || !finishedAttempt(dir, instance, memberAttempt, run)) return;
		if (writeTransitionFromPrevious && memberAttempt > 1) publishTransition(dir, run, instance, memberAttempt - 1, "revision");
		if (readLoopTransition(dir, run, instance, memberAttempt)?.winner !== "revision") {
			publishTransition(dir, run, instance, memberAttempt, "finalized");
		}
		if (instance === loop.reviewer) return;
		if (readLoopTransition(dir, run, instance, memberAttempt)?.winner === "revision") return;
		const record: Finalization = {
			version: 1, run_id: run, instance_id: instance, attempt_id: `${instance}.${memberAttempt}`,
			finalized_by: author === "dispatcher" ? author : decision!.finalized_by,
		};
		publishExclusive(finalizePath(dir, instance), JSON.stringify(record) + "\n");
	};
	for (const instance of activeMembers) {
		finalizeMemberInstance(instance, memberAttempt(instance), !(isFallbackAttempt && isFallbackInstance(loop, instance)));
	}
	if (isFallbackAttempt) {
		finalizeMemberInstance(loop.target, memberAttempt(loop.target), true);
	}
}

export function finalizeReview(dir: string, run: string, loop: ReviewLoop, attempt: number, reason?: string, author = loop.reviewer, options?: { force?: boolean; allowAhead?: boolean; exhaustedState?: "needs_attention" | "failed"; managed?: { plan: ReviewPlan; nonSuccess: boolean } }): void {
	if (author !== "dispatcher" && !loop.members.includes(author)) throw new Error(`Invalid finalization author ${author}`);
	withSyncRunLock(loopLock(dir, loop), () => finalizeReviewLocked(dir, run, loop, attempt, reason, author, options?.force ?? false, options?.exhaustedState, options?.allowAhead ?? false, options?.managed));
}

/** Finalize a non-reviewer loop member on its completed attempt after the reviewer already finalized an earlier attempt. */
export function finalizeMemberAfterDecision(dir: string, run: string, loop: ReviewLoop, instance: string, attempt: number, author: string): boolean {
	if (instance === loop.reviewer || !loop.members.includes(instance)) return false;
	return withSyncRunLock(loopLock(dir, loop), () => {
		if (readFinalizeRecord(dir, run, loop, instance)) return true;
		if (readLoopTransition(dir, run, instance, attempt)?.winner === "revision") return false;
		if (attemptClaimedOrStarted(dir, instance, attempt + 1)) return false;
		const attempt_id = `${instance}.${attempt}`;
		const actor = resolveLadderAttemptRecord(dir, run, instance, attempt, true);
		const memberKey = actor.key;
		const resFile = resultPath(dir, memberKey);
		const dispFile = dispositionPath(dir, memberKey);
		if (!existsSync(resFile)) {
			if (!existsSync(dispFile)) return false;
			const disp = parseDisposition(readJson<unknown>(dispFile), { run_id: run, instance_id: actor.instance_id, attempt_id: memberKey });
			if (disp.state === "needs_attention") return false;
		}
		if (attempt > 1) publishTransition(dir, run, instance, attempt - 1, "revision");
		if (readLoopTransition(dir, run, instance, attempt)?.winner !== "revision") {
			publishTransition(dir, run, instance, attempt, "finalized");
		}
		const record: Finalization = {
			version: 1, run_id: run, instance_id: instance, attempt_id,
			finalized_by: author,
		};
		publishExclusive(finalizePath(dir, instance), JSON.stringify(record) + "\n");
		return true;
	});
}

/** Finish interrupted decision publication, or finalize completed attempts when cleanup ends an open loop. */
export function finishReviewFinalizations(dir: string, run: string, plan: ReviewPlan, topology?: Topology, recordVersion?: number): void {
	const version = resolveReviewResultVersion(dir, topology, recordVersion);
	for (const loop of plan.loops) {
		withSyncRunLock(loopLock(dir, loop), () => {
			const esc = loop.fallback?.instance_id ? readEscalation(dir, run, loop) : undefined;
			const hasEscalation = Boolean(esc);
			const trackedInstances = hasEscalation ? [...loop.members, loop.fallback!.instance_id!] : loop.members;
			if (trackedInstances.every(instance => readFinalizeRecord(dir, run, loop, instance))) return;
			const decision = readFinalization(dir, run, loop, loop.reviewer, topology, recordVersion);
			const maxAttempt = fallbackMaxReviewAttempt(loop, esc);
			let targetAttempt = decision ? attemptNumber(decision.attempt_id) : undefined;
			if (targetAttempt === undefined) {
				for (let n = 1; n <= maxAttempt; n++) {
					if (finishedAttempt(dir, loop.reviewer, n, run)) targetAttempt = n;
				}
				targetAttempt ??= 1;
			}
			const entries = readdirSync(dir);
			const ordered = [loop.reviewer, ...trackedInstances.filter(instance => instance !== loop.reviewer)];
			for (const instance of ordered) {
				if (readFinalizeRecord(dir, run, loop, instance)) continue;
				let attempt = instance === loop.target
					? (ladderTargetFallbackAttempt(dir, run, loop, targetAttempt) ?? reviewMemberAttempt(dir, run, loop, targetAttempt, instance))
					: reviewMemberAttempt(dir, run, loop, targetAttempt, instance);
				if (attempt === undefined) continue;
				if (instance !== loop.reviewer) {
					let cancelledOrBlockedAttempt: number | undefined;
					const upper = instance === loop.target ? loop.max_revisions + 1 : maxAttempt;
					for (let n = attempt + 1; n <= upper; n++) {
						const nextKey = resolveLadderAttemptRecord(dir, run, instance, n, true).key;
						if (existsSync(dispositionPath(dir, nextKey))) cancelledOrBlockedAttempt = n;
					}
					if (cancelledOrBlockedAttempt !== undefined) {
						attempt = cancelledOrBlockedAttempt;
					} else if (attempt + 1 <= upper) {
						const nextInst = resolveLadderAttemptRecord(dir, run, instance, attempt + 1, true).instance_id;
						if (attemptStarted(dir, nextInst, attempt + 1, entries) && !finishedAttempt(dir, instance, attempt + 1, run)) {
							continue;
						}
					}
				}
				const attempt_id = `${instance}.${attempt}`;
				const { key: memberKey, instance_id: memberInst } = resolveLadderAttemptRecord(dir, run, instance, attempt, true);
				const resPath = resultPath(dir, memberKey);
				const dispPath = dispositionPath(dir, memberKey);
				if (existsSync(resPath)) {
					parseCompletion(readJson<unknown>(resPath), { run_id: run, instance_id: memberInst, attempt_id: memberKey, ...(version !== undefined ? { version } : {}) });
				} else if (existsSync(dispPath)) {
					parseDisposition(readJson<unknown>(dispPath), { run_id: run, instance_id: memberInst, attempt_id: memberKey });
				} else {
					continue;
				}
				const record: Finalization = {
					version: 1, run_id: run, instance_id: instance, attempt_id,
					finalized_by: "dispatcher",
				};
				publishExclusive(finalizePath(dir, instance), JSON.stringify(record) + "\n");
				if (!isFallbackInstance(loop, instance) && attempt > 1) publishTransition(dir, run, instance, attempt - 1, "revision");
				if (readLoopTransition(dir, run, instance, attempt)?.winner !== "revision") {
					publishTransition(dir, run, instance, attempt, "finalized");
				}
			}
		});
	}
}

type ReviewActor = Pick<WorkerConfig, "session_dir" | "task_id" | "review_plan" | "instance_id" | "node_id" | "attempt_id" | "factory_managed"> & {
	roster?: ReadonlyArray<Pick<AgentLaunch, "instance_id" | "node_id" | "persona_name">>;
};

type BlockedAdmission = Extract<AdmissionDecision, { outcome: "blocked" }>;

/** A definitive failure or disposition prevents the remaining members of this chain iteration from starting. */
export function settleReviewFailure(
	config: ReviewActor,
	execution: NodeExecution,
	firstBlock?: BlockedAdmission,
	options?: { suppressCapacityEscalation?: boolean; terminalReviewerLadder?: boolean },
): void {
	const { session_dir: dir, task_id: run } = config;
	const actorRoot = resolveLadderRootInstance(dir, run, config.instance_id);
	const loop = reviewLoopFor(config.review_plan, actorRoot);
	if (!loop) return;
	const localAttempt = attemptNumber(config.attempt_id);
	const isFbActor = isFallbackInstance(loop, actorRoot);
	const attempt = actorRoot === loop.target || isFbActor
		? (isFbActor
			? (explicitReviewForBuilder(dir, run, loop, { instance: actorRoot, attempt: localAttempt })
				?? (loop.fallback?.model_ladder?.length ? currentLoopIteration(dir, run, loop) : reviewIterationForBuilder(dir, run, loop, { instance: actorRoot, attempt: localAttempt })))
			: loop.builder_ladder_tries !== undefined
				? (explicitReviewForBuilder(dir, run, loop, { instance: loop.target, attempt: localAttempt })
					?? currentLoopIteration(dir, run, loop))
				: reviewIterationForBuilder(dir, run, loop, { instance: loop.target, attempt: localAttempt }))
		: localAttempt;
	if (attempt === undefined) return;
	withSyncRunLock(loopLock(dir, loop), () => {
		if (!readFinalization(dir, run, loop, loop.reviewer)) {
			if (revisionAhead(dir, run, loop, attempt)) return;
			const isFallbackActor = isFbActor;
			const selfIdx = isFallbackActor ? loop.members.indexOf(loop.target) : loop.members.indexOf(actorRoot);
			const entries = readdirSync(dir);
			const upstreamBlock = firstBlock ?? decideAdmission({ policy: "require_success", predecessor: { node_id: config.node_id, execution } });
			if (!isFallbackActor) {
				for (const instance of loop.members.slice(0, selfIdx)) {
					const memberAttempt = reviewMemberAttempt(dir, run, loop, attempt, instance);
					if (memberAttempt === undefined || finishedAttempt(dir, instance, memberAttempt, run)) continue;
					const { instance_id: memberInst, key } = resolveLadderAttemptRecord(dir, run, instance, memberAttempt, true);
					let working = false;
					const progressFile = join(dir, `${memberInst}.progress.json`);
					if (existsSync(progressFile)) {
						try {
							const progress = readJson<unknown>(progressFile);
							working = isRecord(progress) && progress.state === "working" && progress.attempt_id === key;
						} catch { /* ignore unreadable progress */ }
					}
					const startedAttempt = working ||
						(memberAttempt > 1 && readLoopTransition(dir, run, memberInst, memberAttempt - 1)?.winner === "revision") ||
						attemptStarted(dir, memberInst, memberAttempt, entries);
					if (startedAttempt) continue;
					const member = config.roster?.find(item => item.instance_id === instance);
					if (!member) throw new Error(`Missing review loop member ${instance} from the roster`);
					if (!upstreamBlock.admit && upstreamBlock.outcome === "blocked") {
						const record = dispositionRecord({ ...member, instance_id: memberInst, attempt_id: key, task_id: run }, "blocked", upstreamBlock.reason, upstreamBlock.causes, new Date().toISOString());
						publishExclusive(dispositionPath(dir, key), JSON.stringify(record, null, 2) + "\n", Boolean(config.factory_managed));
					}
				}
			}
			let predecessor = { node_id: config.node_id, execution };
			for (const instance of loop.members.slice(selfIdx + 1)) {
				const member = config.roster?.find(item => item.instance_id === instance);
				if (!member) throw new Error(`Missing review loop member ${instance} from the roster`);
				const { instance_id: memberInst, key } = resolveLadderAttemptRecord(dir, run, instance, attempt, true);
				const blocked = firstBlock ?? decideAdmission({ policy: "require_success", predecessor });
				firstBlock = undefined;
				if (blocked.admit || blocked.outcome !== "blocked") return;
				if (!existsSync(resultPath(dir, key))) {
					const record = dispositionRecord({ ...member, instance_id: memberInst, attempt_id: key, task_id: run }, "blocked", blocked.reason, blocked.causes, new Date().toISOString());
					publishExclusive(dispositionPath(dir, key), JSON.stringify(record, null, 2) + "\n", Boolean(config.factory_managed));
				}
				predecessor = { node_id: member.node_id, execution: { state: "blocked", reason: blocked.reason, causes: blocked.causes } };
			}
		}
		finalizeReviewLocked(dir, run, loop, attempt, undefined, loop.reviewer, true, undefined, false,
			config.factory_managed ? { plan: config.review_plan!, nonSuccess: execution.state !== "cancelled" && !options?.suppressCapacityEscalation } : undefined,
			options?.terminalReviewerLadder === true && actorRoot === loop.reviewer && loop.member_ladders?.includes(actorRoot) === true);
	});
}
