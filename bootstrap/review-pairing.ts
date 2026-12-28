import { join } from "node:path";
import { resolveLadderAttemptRecord, resolveLadderRootInstance } from "./ladder-speaker.ts";
import { readNodeSuccessions } from "./succession-store.ts";
import { attemptNumber, fallbackAttemptNumber, lastFallbackAttemptNumber, type ReviewLoop } from "./review-plan.ts";
import { isRecord, pathEntryExists, publishExclusive, readRegularJsonNoSymlink, readStartupJson } from "./session-store.ts";

export interface BuilderAttempt {
	instance: string;
	attempt: number;
}

const pairingPath = (dir: string, loop: ReviewLoop, review: number) => join(dir, `${loop.reviewer}.${review}.review-pairing.json`);
const positiveAttempt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const loopUsesLadders = (loop: ReviewLoop): boolean =>
	loop.builder_ladder_tries !== undefined || Boolean(loop.fallback?.model_ladder?.length);

function readEscalationFallbackAttempt(dir: string, run: string, loop: ReviewLoop): number | undefined {
	if (!loop.fallback?.instance_id) return undefined;
	const path = join(dir, `${loop.reviewer}.escalation.json`);
	if (!pathEntryExists(path)) return undefined;
	try {
		const raw = readStartupJson<unknown>(path, "escalation record", 8192);
		if (isRecord(raw) && raw.run_id === run && raw.reviewer === loop.reviewer &&
			raw.target === loop.target && raw.fallback_instance_id === loop.fallback.instance_id &&
			positiveAttempt(raw.fallback_attempt)) {
			return raw.fallback_attempt;
		}
	} catch { /* validated strictly by readEscalation */ }
	return undefined;
}

const plannedBuilder = (loop: ReviewLoop, review: number, dir?: string, run?: string): string => {
	if (loopUsesLadders(loop) && dir && run) {
		const fbStart = readEscalationFallbackAttempt(dir, run, loop);
		if (fbStart !== undefined && review >= fbStart && loop.fallback?.instance_id) {
			return loop.fallback.instance_id;
		}
		return loop.target;
	}
	return review === fallbackAttemptNumber(loop) ? loop.fallback?.instance_id ?? loop.target : loop.target;
};

function readPairing(dir: string, run: string, loop: ReviewLoop, review: number): BuilderAttempt | undefined {
	const path = pairingPath(dir, loop, review);
	if (!pathEntryExists(path)) return;
	const raw = readStartupJson<unknown>(path, "review pairing", 4096);
	if (!isRecord(raw) || raw.version !== 1 || raw.run_id !== run || raw.reviewer !== loop.reviewer || raw.review_attempt !== review ||
		!isRecord(raw.builder) || raw.builder.instance !== plannedBuilder(loop, review, dir, run) || !positiveAttempt(raw.builder.attempt)) {
		throw new Error(`Invalid review pairing for ${loop.reviewer}.${review}`);
	}
	return { instance: raw.builder.instance, attempt: raw.builder.attempt };
}

const sameBuilderAttempt = (a: BuilderAttempt | undefined, b: BuilderAttempt) => a?.instance === b.instance && a.attempt === b.attempt;
const lastReview = (loop: ReviewLoop) => loop.fallback?.instance_id ? lastFallbackAttemptNumber(loop) : loop.max_revisions + 1;

export function explicitReviewForBuilder(dir: string, run: string, loop: ReviewLoop, builder: BuilderAttempt): number | undefined {
	for (let review = 1; review <= lastReview(loop); review++) {
		if (sameBuilderAttempt(readPairing(dir, run, loop, review), builder)) return review;
	}
}

export function readReviewPairing(dir: string, run: string, loop: ReviewLoop, review: number): BuilderAttempt | undefined {
	return readPairing(dir, run, loop, review);
}

/** Without a record, use the old lockstep assignment only if another review has not already claimed it. */
export function reviewedBuilderAttempt(dir: string, run: string, loop: ReviewLoop, review: number): BuilderAttempt | undefined {
	const recorded = readPairing(dir, run, loop, review);
	if (recorded) return recorded;
	const implied = { instance: plannedBuilder(loop, review, dir, run), attempt: review };
	if (explicitReviewForBuilder(dir, run, loop, implied) === undefined) return implied;
}

/** Use when a saved review must have judged a builder (rather than a prospective iteration). */
export function requireReviewedBuilderAttempt(dir: string, run: string, loop: ReviewLoop, review: number): BuilderAttempt {
	const builder = reviewedBuilderAttempt(dir, run, loop, review);
	if (!builder) throw new Error(`Missing builder assignment for ${loop.reviewer}.${review}`);
	return builder;
}

/** Freeze the assignment before claiming the review's input. This record does not authorize work; only the handoff claim does. */
export function recordReviewedBuilderAttempt(dir: string, run: string, loop: ReviewLoop, review: number, builder: BuilderAttempt, durable = false): void {
	if (!positiveAttempt(review) || review > lastReview(loop) || !positiveAttempt(builder.attempt) || builder.instance !== plannedBuilder(loop, review, dir, run)) {
		throw new Error(`Invalid review pairing for ${loop.reviewer}.${review}`);
	}
	const owner = explicitReviewForBuilder(dir, run, loop, builder);
	if (owner !== undefined && owner !== review) throw new Error(`Builder ${builder.instance}.${builder.attempt} is already assigned to ${loop.reviewer}.${owner}`);
	if (publishExclusive(pairingPath(dir, loop, review), JSON.stringify({ version: 1, run_id: run, reviewer: loop.reviewer, review_attempt: review, builder }) + "\n", durable)) return;
	const saved = readPairing(dir, run, loop, review);
	if (saved?.instance !== builder.instance || saved.attempt !== builder.attempt) {
		throw new Error(`Conflicting review pairing for ${loop.reviewer}.${review}`);
	}
}

/** Locate the review for a builder on the legacy bounded iteration axis. Explicit assignments take precedence over implied ones. */
export function reviewAttemptForBuilder(dir: string, run: string, loop: ReviewLoop, builder: BuilderAttempt): number | undefined {
	const explicit = explicitReviewForBuilder(dir, run, loop, builder);
	if (explicit !== undefined) return explicit;
	const ownPairing = readPairing(dir, run, loop, builder.attempt);
	if (!ownPairing && plannedBuilder(loop, builder.attempt, dir, run) === builder.instance) return builder.attempt;
}

/** Middle nodes still use the loop iteration number. The original builder is parked at the trigger after a fallback. */
export function reviewMemberAttempt(dir: string, run: string, loop: ReviewLoop, review: number, member: string): number | undefined {
	if (member !== loop.target && member !== loop.fallback?.instance_id) return review;
	const builder = reviewedBuilderAttempt(dir, run, loop, review);
	if (builder?.instance === member) return builder.attempt;
	if (member === loop.target && loop.fallback?.instance_id) {
		const fbStart = loopUsesLadders(loop) ? readEscalationFallbackAttempt(dir, run, loop) : fallbackAttemptNumber(loop);
		if (fbStart !== undefined && review >= fbStart && fbStart > 1) {
			return reviewedBuilderAttempt(dir, run, loop, fbStart - 1)?.attempt;
		}
	}
}

/** Locate the original upstream handoff; a failure retry has its own succession receipt instead. */
export function reviewMemberInputAttempt(dir: string, run: string, member: string, iteration: number, source: string, allowOffer = false): string | undefined {
	let { instance_id: speaker } = resolveLadderAttemptRecord(dir, run, member, iteration, true);
	for (const rec of readNodeSuccessions(dir, run, member).reverse()) {
		if (rec.successor_instance_id === speaker && attemptNumber(rec.successor_attempt_id) === iteration) speaker = rec.predecessor_instance_id;
	}
	const key = `${speaker}.${iteration}`;
	const claimFile = join(dir, `${key}.from-${source}.handoff.json`);
	const offerFile = join(dir, `${key}.from-${source}.handoff-offer.json`);
	const file = pathEntryExists(claimFile) ? claimFile : allowOffer && pathEntryExists(offerFile) ? offerFile : undefined;
	if (!file) return undefined;
	const raw = readRegularJsonNoSymlink<unknown>(file, "review member upstream handoff");
	if (isRecord(raw) && raw.run_id === run && isRecord(raw.destination) && raw.destination.instance_id === speaker && raw.destination.attempt_id === key &&
		isRecord(raw.source) && raw.source.instance_id === source && typeof raw.source.attempt_id === "string") return raw.source.attempt_id;
	throw new Error(`Invalid upstream handoff for ${key} from ${source}`);
}

/**
 * Derive the builder attempt that an incoming handoff to the reviewer carries,
 * walking accepted handoff claims backwards across middle loop members when needed.
 */
export function resolveIncomingBuilderAttempt(
	dir: string,
	run: string,
	loop: ReviewLoop,
	sourceInstance: string,
	sourceAttemptId: string | undefined,
): BuilderAttempt | undefined {
	const parseAttNum = (id: string | undefined): number | undefined => {
		if (!id) return undefined;
		const part = id.split(".").at(-1);
		const n = Number(part);
		return positiveAttempt(n) ? n : undefined;
	};
	let curInst = resolveLadderRootInstance(dir, run, sourceInstance);
	let curAtt = parseAttNum(sourceAttemptId);
	const visited = new Set<string>();
	for (;;) {
		if (curInst === loop.target) {
			return curAtt !== undefined ? { instance: loop.target, attempt: curAtt } : undefined;
		}
		if (loop.fallback?.instance_id && curInst === loop.fallback.instance_id) {
			return curAtt !== undefined ? { instance: loop.fallback.instance_id, attempt: curAtt } : undefined;
		}
		if (!loop.members.includes(curInst) || curAtt === undefined || visited.has(curInst)) return undefined;
		visited.add(curInst);
		// Walk backward along accepted handoff claims inside this loop.
		let foundPrev: { instance: string; attempt: number } | undefined;
		for (const candidate of loop.members) {
			if (candidate === curInst || candidate === loop.reviewer) continue;
			try {
				const n = parseAttNum(reviewMemberInputAttempt(dir, run, curInst, curAtt, candidate));
				if (n !== undefined) {
					foundPrev = { instance: candidate, attempt: n };
					break;
				}
			} catch { /* ignore unreadable claim */ }
		}
		if (!foundPrev) return undefined;
		curInst = foundPrev.instance;
		curAtt = foundPrev.attempt;
	}
}
