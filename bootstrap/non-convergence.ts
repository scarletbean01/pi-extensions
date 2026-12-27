/**
 * Report-only non-convergence diagnostic for structured review loops (review-loop ticket 08).
 *
 * It implements the rule the operator agreed in `.scratch/review-loop-improvements/stall-evidence.md` §4. Per consecutive pair of structured
 * rejections it yields exactly one of `suspected_stall`, `progress`, `undetermined`; only `suspected_stall` is ever surfaced, as a
 * **non-convergence suspicion** with reasons the operator can inspect. It is a suspicion, never a Verdict, route, stop, charge or Run outcome:
 * nothing in routing, admission, ownership, timing or attempt spend reads it, and any failure to read evidence yields no suspicion.
 *
 * Repository state source (delegated decision 1, named): the **common-check after-snapshots**. For an attempt, the state of a check is the
 * file → digest map of the `after_snapshot` of that check's latest verification record for the attempt. Two attempts are compared over the
 * checks recorded in both, and are the same state only when every such check's scope-limited snapshot is identical. Nothing new is persisted.
 * A record whose snapshot is incomplete, legacy (version 2), unknown-scope or changed while the check ran establishes no state.
 *
 * Accepted v1 caveat: progress is pass/fail-transition-based. No structured failure count is persisted, so a count-only improvement
 * (12 → 1 failing tests while the check still fails) reads `undetermined`. Free text and model extraction are never used to fake counts.
 */
import { createHash } from "node:crypto";
import type { StructuredReviewFinding } from "./structured-review.ts";
import { attemptKey, type ReviewLoop, type ReviewPlan } from "./review-plan.ts";
import { reviewedBuilderAttempt } from "./review-pairing.ts";
import { readVerificationRecords, VERIFICATION_RECORD_VERSION, type VerificationRecord } from "./verification.ts";

export type StallClassification = "suspected_stall" | "progress" | "undetermined";

/** What one check established about one builder attempt. `state` is null when the record cannot establish repository state. */
export interface CheckEvidence {
	result: "pass" | "fail" | "error";
	scope_kind: "declared" | "conservative" | "unknown";
	scope: string[] | undefined;
	state: Record<string, string> | null;
}

/** Everything the rule reads about one attempt: the review's blocker files and the checks recorded for the builder attempt it judged. */
export interface AttemptEvidence {
	attempt: number;
	/** True when the review is a structured rejection (the loop's reject Verdict with findings). */
	structured_rejection: boolean;
	blocker_files: string[];
	checks: Map<string, CheckEvidence>;
}

export interface NonConvergenceSuspicion {
	from_attempt: number;
	to_attempt: number;
	/** The Blocker file(s) that recur in both reviews. */
	blocker_files: string[];
	/** `identical` to the previous attempt, or `returned` to an earlier attempt's state (named by `matches_attempt`). */
	state_relation: "identical" | "returned";
	matches_attempt: number;
	/** Short digest of the repeated common-check state. */
	state_digest: string;
	/** The checks whose scope-limited after-snapshots were compared. */
	compared_checks: string[];
	/** Every check recorded in both attempts (previous → next result), so any `fail` ↔ `error` change is visible. */
	check_outcomes: Array<{ check_id: string; before: "pass" | "fail" | "error"; after: "pass" | "fail" | "error" }>;
	reason: string;
}

export interface PairReading {
	from_attempt: number;
	to_attempt: number;
	classification: StallClassification;
	reason: string;
	suspicion?: NonConvergenceSuspicion;
}

const digestOfEntry = (entry: { kind?: string; sha256?: string; target?: string; executable?: boolean }): string =>
	[entry.kind ?? "file", entry.sha256 ?? (entry.target !== undefined ? `symlink:${entry.target}` : ""), entry.executable === undefined ? "" : entry.executable ? "x" : "-"].join(":");

/** The state a record establishes, or null when it establishes none (never guessed). */
function stateOfRecord(record: VerificationRecord): Record<string, string> | null {
	if (record.version !== VERIFICATION_RECORD_VERSION) return null;
	if (record.scope_kind === "unknown" || !record.after_snapshot?.complete || record.after_snapshot.scope_kind === "unknown") return null;
	if (record.changed_during_check?.length) return null;
	const state: Record<string, string> = {};
	for (const [path, entry] of Object.entries(record.after_snapshot.files)) state[path] = digestOfEntry(entry);
	return state;
}

/** The latest record per check decides the check's evidence for the attempt. */
export function checkEvidenceOf(records: VerificationRecord[]): Map<string, CheckEvidence> {
	const checks = new Map<string, CheckEvidence>();
	for (const record of records) {
		checks.set(record.check_id, { result: record.result, scope_kind: record.scope_kind, scope: record.scope ? [...record.scope].sort() : undefined, state: stateOfRecord(record) });
	}
	return checks;
}

const sameScope = (a: CheckEvidence, b: CheckEvidence): boolean =>
	a.scope_kind === b.scope_kind && JSON.stringify(a.scope ?? null) === JSON.stringify(b.scope ?? null);

const sameState = (a: Record<string, string>, b: Record<string, string>): boolean => {
	for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[key] !== b[key]) return false;
	return true;
};

/**
 * The checks recorded in both attempts, only when EVERY one of them has established, same-scope state in both attempts. If any shared check
 * is incomplete, legacy, unknown-scope or rescoped the evidence is mixed, and the result is empty (read as undetermined) rather than
 * letting a narrower remaining check carry a suspicion.
 */
function comparableChecks(a: AttemptEvidence, b: AttemptEvidence): string[] {
	const shared = [...a.checks.keys()].filter(id => b.checks.has(id)).sort();
	const allComparable = shared.every(id => {
		const left = a.checks.get(id)!;
		const right = b.checks.get(id)!;
		return left.state !== null && right.state !== null && sameScope(left, right);
	});
	return allComparable ? shared : [];
}

/** True when both attempts have the same state over `ids` (the checks must be comparable). */
const sameStateOver = (a: AttemptEvidence, b: AttemptEvidence, ids: string[]): boolean =>
	ids.every(id => sameState(a.checks.get(id)!.state!, b.checks.get(id)!.state!));

const stateDigest = (attempt: AttemptEvidence, ids: string[]): string => {
	const hash = createHash("sha256");
	for (const id of ids) {
		hash.update(`${id}\n`);
		const state = attempt.checks.get(id)!.state!;
		for (const path of Object.keys(state).sort()) hash.update(`${path}\t${state[path]}\n`);
	}
	return hash.digest("hex").slice(0, 12);
};

/** Apply the agreed rule to attempts `earlier[…], previous, next` (all in attempt order; `previous` and `next` consecutive). */
export function readPair(attempts: AttemptEvidence[], index: number): PairReading {
	const previous = attempts[index - 1]!;
	const next = attempts[index]!;
	const pair = { from_attempt: previous.attempt, to_attempt: next.attempt };
	// 1. Recurrence by area (shared Blocker file), never by wording, count or text equality.
	const recurring = next.blocker_files.filter(file => previous.blocker_files.includes(file));
	if (!previous.structured_rejection || !next.structured_rejection || next.attempt !== previous.attempt + 1 || recurring.length === 0) {
		return { ...pair, classification: "undetermined", reason: "no Blocker area recurs (no shared Blocker file)" };
	}
	// 2. Independent evidence must exist for both attempts: a comparable check with established, comparable state.
	const common = comparableChecks(previous, next);
	if (common.length === 0) return { ...pair, classification: "undetermined", reason: "independent evidence missing or incomplete" };
	// 3. Progress: some check recorded in both attempts improved, and none regressed (pass/fail transitions only; no failure counts exist).
	let improved = false;
	let regressed = false;
	for (const [id, before] of previous.checks) {
		const after = next.checks.get(id);
		if (!after) continue;
		if (before.result !== "pass" && after.result === "pass") improved = true;
		else if (before.result === "pass" && after.result !== "pass") regressed = true;
	}
	if (improved && !regressed) return { ...pair, classification: "progress", reason: "a check improved and none regressed" };
	// 4. Suspected stall: the state is identical to the previous attempt, or equal to an earlier one, and no check improved.
	if (!improved) {
		const identical = sameStateOver(previous, next, common);
		let matches: AttemptEvidence | undefined = identical ? previous : undefined;
		if (!matches) {
			for (const earlier of attempts.slice(0, index - 1).reverse()) {
				const shared = comparableChecks(earlier, next);
				// The earlier attempt must have evidence for every check the k−1↔k comparison rests on; a check it lacks is not a match on a subset.
				if (shared.length > 0 && common.every(id => shared.includes(id)) && sameStateOver(earlier, next, shared)) { matches = earlier; break; }
			}
		}
		if (matches) {
			const compared = matches === previous ? common : comparableChecks(matches, next);
			const outcomes = common.map(id => ({ check_id: id, before: previous.checks.get(id)!.result, after: next.checks.get(id)!.result }));
			const relation = matches === previous ? "identical" : "returned";
			const suspicion: NonConvergenceSuspicion = {
				from_attempt: previous.attempt,
				to_attempt: next.attempt,
				blocker_files: recurring,
				state_relation: relation,
				matches_attempt: matches.attempt,
				state_digest: stateDigest(next, compared),
				compared_checks: compared,
				check_outcomes: outcomes,
				reason: relation === "identical" ? "repository state identical to the previous attempt, no check improved" : `repository state returned to attempt ${matches.attempt}, no check improved`,
			};
			return { ...pair, classification: "suspected_stall", reason: suspicion.reason, suspicion };
		}
	}
	// 5. Everything else (including a changing state with flat checks) is undetermined.
	return { ...pair, classification: "undetermined", reason: "no check improved and the repository state kept changing" };
}

/** Read every consecutive pair; the result carries all three readings so tests can assert them, though only suspicions are reported. */
export function readAllPairs(attempts: AttemptEvidence[]): PairReading[] {
	const readings: PairReading[] = [];
	for (let i = 1; i < attempts.length; i++) readings.push(readPair(attempts, i));
	return readings;
}

export const blockerFilesOf = (findings: StructuredReviewFinding[]): string[] =>
	[...new Set(findings.flatMap(finding => finding.severity === "blocker" && finding.file !== undefined ? [finding.file] : []))];

/**
 * Read the persisted evidence for a structured loop and return the suspicions to report. Read-only: it only reads verification records
 * already on disk, never captures a snapshot, writes, routes or charges anything. A missing, unreadable or mismatched record means "no
 * evidence" for that attempt (never a suspicion); any unexpected failure yields no suspicions rather than disturbing the report.
 */
export function suspicionsForLoop(params: {
	sessionDir: string;
	runId: string;
	plan: ReviewPlan;
	loop: ReviewLoop;
	attempts: Array<{ number: number; verdict?: string; findings?: StructuredReviewFinding[] }>;
}): NonConvergenceSuspicion[] {
	const { sessionDir, runId, plan, loop, attempts } = params;
	if (!loop.structured_review) return [];
	try {
		const evidence: AttemptEvidence[] = attempts.flatMap(attempt => {
			if (attempt.findings === undefined) return [];
			const builder = reviewedBuilderAttempt(sessionDir, runId, loop, attempt.number);
			let records: VerificationRecord[] = [];
			try { if (builder) records = readVerificationRecords(sessionDir, builder.instance, runId, attemptKey(plan, builder.instance, builder.attempt)); } catch { /* unreadable evidence is missing evidence */ }
			return [{
				attempt: attempt.number,
				structured_rejection: attempt.verdict === loop.reject,
				blocker_files: blockerFilesOf(attempt.findings),
				checks: checkEvidenceOf(records),
			}];
		}).sort((a, b) => a.attempt - b.attempt);
		return readAllPairs(evidence).flatMap(reading => reading.suspicion ? [reading.suspicion] : []);
	} catch {
		return [];
	}
}
