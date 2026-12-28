import { join } from "node:path";
import { fallbackAttemptNumber, type ReviewLoop } from "./review-plan.ts";
import { isRecord, pathEntryExists, publishExclusive, readJson, readStartupJson } from "./session-store.ts";

export interface BuilderAttempt {
	instance: string;
	attempt: number;
}

const pairingPath = (dir: string, loop: ReviewLoop, review: number) => join(dir, `${loop.reviewer}.${review}.review-pairing.json`);
const positiveAttempt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const plannedBuilder = (loop: ReviewLoop, review: number) =>
	review === fallbackAttemptNumber(loop) ? loop.fallback?.instance_id ?? loop.target : loop.target;

function readPairing(dir: string, run: string, loop: ReviewLoop, review: number): BuilderAttempt | undefined {
	const path = pairingPath(dir, loop, review);
	if (!pathEntryExists(path)) return;
	const raw = readStartupJson<unknown>(path, "review pairing", 4096);
	if (!isRecord(raw) || raw.version !== 1 || raw.run_id !== run || raw.reviewer !== loop.reviewer || raw.review_attempt !== review ||
		!isRecord(raw.builder) || raw.builder.instance !== plannedBuilder(loop, review) || !positiveAttempt(raw.builder.attempt)) {
		throw new Error(`Invalid review pairing for ${loop.reviewer}.${review}`);
	}
	return { instance: raw.builder.instance, attempt: raw.builder.attempt };
}

const sameBuilderAttempt = (a: BuilderAttempt | undefined, b: BuilderAttempt) => a?.instance === b.instance && a.attempt === b.attempt;
const lastReview = (loop: ReviewLoop) => loop.fallback?.instance_id ? fallbackAttemptNumber(loop) : loop.max_revisions + 1;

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
	const implied = { instance: plannedBuilder(loop, review), attempt: review };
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
	if (!positiveAttempt(review) || review > lastReview(loop) || !positiveAttempt(builder.attempt) || builder.instance !== plannedBuilder(loop, review)) {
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
	if (!ownPairing && plannedBuilder(loop, builder.attempt) === builder.instance) return builder.attempt;
}

/** Middle nodes still use the loop iteration number. The original builder is parked at the trigger after a fallback. */
export function reviewMemberAttempt(dir: string, run: string, loop: ReviewLoop, review: number, member: string): number | undefined {
	if (member !== loop.target && member !== loop.fallback?.instance_id) return review;
	const builder = reviewedBuilderAttempt(dir, run, loop, review);
	if (builder?.instance === member) return builder.attempt;
	if (member === loop.target && loop.fallback?.instance_id && review === fallbackAttemptNumber(loop)) {
		return reviewedBuilderAttempt(dir, run, loop, loop.max_revisions + 1)?.attempt;
	}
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
	let curInst = sourceInstance;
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
		const targetPrefix = `${curInst}.${curAtt}.from-`;
		let foundPrev: { instance: string; attempt: number } | undefined;
		for (const candidate of loop.members) {
			if (candidate === curInst || candidate === loop.reviewer) continue;
			const claimFile = join(dir, `${targetPrefix}${candidate}.handoff.json`);
			if (!pathEntryExists(claimFile)) continue;
			try {
				const raw = readJson<unknown>(claimFile);
				if (isRecord(raw) && raw.run_id === run && isRecord(raw.source) && typeof raw.source.attempt_id === "string") {
					const n = parseAttNum(raw.source.attempt_id);
					if (n !== undefined) {
						foundPrev = { instance: candidate, attempt: n };
						break;
					}
				}
			} catch { /* ignore unreadable claim */ }
		}
		if (!foundPrev) return undefined;
		curInst = foundPrev.instance;
		curAtt = foundPrev.attempt;
	}
}
