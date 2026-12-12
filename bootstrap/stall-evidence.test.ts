/**
 * Replays the committed stall-evidence histories (test-support/fixtures/stall-evidence/*.json) for ticket 07.
 *
 * These histories are CONSTRUCTED: the ticket-03 pilot's run directory and notes are gone, so no real stall history was recoverable.
 * The tests prove two things only: (1) each history is a valid structured-review history that the real validator and the real report
 * path accept, and (2) wording, repetition and blocker-set shrinkage do not separate the cases while independent evidence does.
 *
 * `proposedRuleOracle` below is a PROPOSED rule written only so the fixtures stay replayable against it. It is test-only, is imported
 * by no runtime module, and decides nothing at run time. Ticket 08 owns any implementation, and only after the operator agrees the
 * rule (see .scratch/review-loop-improvements/stall-evidence.md).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { buildMarkdownReport } from "./reporting.ts";
import type { ReviewLoop } from "./review-plan.ts";
import type { BootstrapResult, ReportEntry } from "./session-store.ts";
import { validateStructuredReviewResult, type StructuredReviewFinding } from "./structured-review.ts";

const FIXTURE_DIR = new URL("./test-support/fixtures/stall-evidence/", import.meta.url);

interface CheckEvidence {
	check_id: string;
	result: "pass" | "fail" | "error";
	detail: string;
	/** Constructed. Today a failing count exists only inside free-text `detail`; no structured field is persisted. */
	failed_count?: number;
}
interface AttemptEvidence {
	/** Digest per in-scope file after the builder attempt this review judged; null when no complete snapshot exists. */
	repo_state: { complete: boolean; files: Record<string, string> } | null;
	checks: CheckEvidence[];
}
interface FixtureReview {
	attempt: number;
	builder_summary: string;
	result: Omit<BootstrapResult, "agent_name">;
	evidence: AttemptEvidence;
}
type Classification = "suspected_stall" | "progress" | "undetermined";
interface StallFixture {
	fixture_version: 1;
	id: string;
	provenance: string;
	description: string;
	loop: { field: string; approve: string; reject: string; max_revisions: number; structured_review: true };
	reviews: FixtureReview[];
	expected: { pairs: Classification[]; flagged: boolean; why: string };
}

function loadFixtures(): StallFixture[] {
	return readdirSync(FIXTURE_DIR)
		.filter(name => name.endsWith(".json"))
		.sort()
		.map(name => JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8")) as StallFixture);
}

const reviewLoopFor = (fixture: StallFixture): ReviewLoop => ({
	...fixture.loop,
	on_reject: "build",
	on_exhausted: "needs_attention",
	max_revisions_source: "request",
	loop_body: ["build", "review"],
	reviewer: "review",
	target: "build",
	members: ["build", "review"],
});

const findingsOf = (review: FixtureReview): StructuredReviewFinding[] =>
	(review.result.outputs as { findings: StructuredReviewFinding[] }).findings;
const blockersOf = (review: FixtureReview): StructuredReviewFinding[] => findingsOf(review).filter(f => f.severity === "blocker");

// ---- Wording-level signals the spec says are NOT sufficient on their own -------------------------------------------------------
const normalize = (text: string): string => text.toLowerCase().replace(/\s+/g, " ").trim();
const wordingRecurs = (a: FixtureReview, b: FixtureReview): boolean => {
	const earlier = new Set(blockersOf(a).map(f => normalize(f.summary)));
	return blockersOf(b).some(f => earlier.has(normalize(f.summary)));
};
const blockerCountNonIncreasing = (a: FixtureReview, b: FixtureReview): boolean => blockersOf(b).length <= blockersOf(a).length;

// ---- Proposed rule (test-only oracle; see stall-evidence.md "Proposed rule") ---------------------------------------------------
const sameFiles = (a: Record<string, string>, b: Record<string, string>): boolean => {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) if (a[key] !== b[key]) return false;
	return true;
};

function proposedRuleOracle(reviews: FixtureReview[], index: number): { classification: Classification; reason: string } {
	const prev = reviews[index - 1]!;
	const next = reviews[index]!;
	// 1. Recurrence is established by area, never by wording: both reviews carry a blocker naming the same file.
	const prevFiles = new Set(blockersOf(prev).flatMap(f => (f.file ? [f.file] : [])));
	if (!blockersOf(next).some(f => f.file !== undefined && prevFiles.has(f.file))) {
		return { classification: "undetermined", reason: "no blocker area recurs (no shared blocker file)" };
	}
	// 2. Both attempts need complete repository state and at least one comparable check; otherwise there is nothing independent to judge.
	const prevState = prev.evidence.repo_state;
	const nextState = next.evidence.repo_state;
	const comparable = prev.evidence.checks.filter(c => next.evidence.checks.some(n => n.check_id === c.check_id));
	if (!prevState?.complete || !nextState?.complete || comparable.length === 0) {
		return { classification: "undetermined", reason: "independent evidence missing or incomplete" };
	}
	// 3. Check movement.
	let improved = false;
	let regressed = false;
	for (const before of comparable) {
		const after = next.evidence.checks.find(c => c.check_id === before.check_id)!;
		if (before.result !== "pass" && after.result === "pass") improved = true;
		else if (before.result === "pass" && after.result !== "pass") regressed = true;
		else if (before.failed_count !== undefined && after.failed_count !== undefined) {
			if (after.failed_count < before.failed_count) improved = true;
			else if (after.failed_count > before.failed_count) regressed = true;
		}
	}
	if (improved && !regressed) return { classification: "progress", reason: "a check improved and none regressed" };
	// 4. Stall suspicion needs repository state that did not move forward: identical to the last attempt, or equal to any earlier one.
	const identical = sameFiles(prevState.files, nextState.files);
	const returned = reviews.slice(0, index - 1).some(r => r.evidence.repo_state?.complete && sameFiles(r.evidence.repo_state.files, nextState.files));
	if ((identical || returned) && !improved) {
		return { classification: "suspected_stall", reason: identical ? "repository state identical to the previous attempt, no check improved" : "repository state returned to an earlier attempt, no check improved" };
	}
	return { classification: "undetermined", reason: "no check improved and the repository state kept changing" };
}

const byId = (fixtures: StallFixture[], id: string): StallFixture => {
	const found = fixtures.find(f => f.id === id);
	assert.ok(found, `missing fixture ${id}`);
	return found;
};

test("the six constructed histories are committed, labelled as constructed, and each review is a valid structured rejection", () => {
	const fixtures = loadFixtures();
	assert.deepEqual(fixtures.map(f => f.id).sort(), [
		"genuine-stall-oscillation",
		"genuine-stall-resubmitted",
		"progress-12-to-1",
		"repeated-text-no-independent-evidence",
		"repeated-text-with-progress",
		"shrinking-set-without-progress",
	]);
	for (const fixture of fixtures) {
		assert.match(fixture.provenance, /^constructed/, fixture.id);
		const loop = reviewLoopFor(fixture);
		fixture.reviews.forEach((review, i) => {
			assert.equal(review.attempt, i + 1, `${fixture.id} attempt numbering`);
			const result: BootstrapResult = { agent_name: "reviewer", node_id: "review", ...review.result };
			const findings = validateStructuredReviewResult(loop, result, "reject");
			assert.ok(findings && findings.some(f => f.severity === "blocker"), `${fixture.id} review ${review.attempt} must be a valid rejection with a blocker`);
		});
	}
});

test("each history replays through the real report path with its saved findings and Verdict history", () => {
	for (const fixture of loadFixtures()) {
		const entry: ReportEntry = {
			agent_name: "reviewer",
			node_id: "review",
			status: "success",
			summary: fixture.reviews.at(-1)!.result.summary,
			detail: "",
			execution_state: "succeeded",
			review_history: {
				version: 1,
				attempt_limit: fixture.loop.max_revisions + 1,
				attempts: fixture.reviews.map(review => ({
					number: review.attempt,
					state: "succeeded" as const,
					summary: review.result.summary,
					verdict: "revise",
					findings: findingsOf(review),
				})),
			},
		};
		const report = buildMarkdownReport([entry]);
		const limit = fixture.loop.max_revisions + 1;
		const verdicts = fixture.reviews.map(review => `${review.attempt}/${limit} revise`).join(" → ");
		assert.ok(report.includes(`Verdict history: ${verdicts}`), `${fixture.id} verdict history\n${report}`);
		for (const review of fixture.reviews) {
			const blockers = blockersOf(review).length;
			assert.ok(report.includes(`[findings: ${blockers} blocker${blockers === 1 ? "" : "s"},`), `${fixture.id} findings badge for review ${review.attempt}`);
			for (const finding of blockersOf(review)) {
				assert.ok(report.includes(`[blocker] ${finding.summary} (${finding.file}:${finding.line})`), `${fixture.id} finding line`);
			}
		}
	}
});

test("wording, repetition and blocker-set shrinkage do not separate a genuine stall from progress", () => {
	const fixtures = loadFixtures();
	const stall = byId(fixtures, "genuine-stall-resubmitted");
	const progress = byId(fixtures, "repeated-text-with-progress");
	const noEvidence = byId(fixtures, "repeated-text-no-independent-evidence");
	// The three histories carry character-identical blocker findings in both reviews: the saved findings are indistinguishable.
	for (const fixture of [stall, progress, noEvidence]) {
		assert.deepEqual(findingsOf(fixture.reviews[0]!).filter(f => f.severity === "blocker"), blockersOf(fixture.reviews[1]!), `${fixture.id} repeats its blocker verbatim`);
		assert.ok(wordingRecurs(fixture.reviews[0]!, fixture.reviews[1]!));
		assert.ok(blockerCountNonIncreasing(fixture.reviews[0]!, fixture.reviews[1]!));
	}
	assert.deepEqual(blockersOf(stall.reviews[1]!), blockersOf(progress.reviews[1]!), "stall and progress share identical blocker findings");
	assert.deepEqual(blockersOf(stall.reviews[1]!), blockersOf(noEvidence.reviews[1]!));
	// ...yet the expected readings differ, and only independent evidence differs between them.
	assert.deepEqual([stall, progress, noEvidence].map(f => f.expected.pairs[0]), ["suspected_stall", "progress", "undetermined"]);
	// A genuine stall whose blocker wording changes every time recurs by area, not by wording.
	const oscillation = byId(fixtures, "genuine-stall-oscillation");
	assert.equal(wordingRecurs(oscillation.reviews[1]!, oscillation.reviews[2]!), false);
	assert.equal(oscillation.expected.flagged, true);
	// Shrinking blocker sets are not progress: the count is flat while the set shrinks.
	const shrinking = byId(fixtures, "shrinking-set-without-progress");
	assert.deepEqual(shrinking.reviews.map(r => blockersOf(r).length), [3, 2, 1]);
	assert.deepEqual(shrinking.reviews.map(r => r.evidence.checks[0]!.failed_count), [12, 12, 12]);
});

test("independent evidence in each history supports its documented reading, and the proposed rule reproduces it", () => {
	const fixtures = loadFixtures();
	const evidenceFacts: Record<string, () => void> = {
		"genuine-stall-resubmitted": () => {
			const [a, b] = byId(fixtures, "genuine-stall-resubmitted").reviews;
			assert.deepEqual(a!.evidence.repo_state, b!.evidence.repo_state, "byte-identical state resubmitted");
			assert.deepEqual(a!.evidence.checks.map(c => c.failed_count), b!.evidence.checks.map(c => c.failed_count));
		},
		"genuine-stall-oscillation": () => {
			const [a, b, c] = byId(fixtures, "genuine-stall-oscillation").reviews;
			assert.notDeepEqual(a!.evidence.repo_state, b!.evidence.repo_state);
			assert.deepEqual(a!.evidence.repo_state, c!.evidence.repo_state, "third submission returns to the first state");
			assert.deepEqual([a, b, c].map(r => r!.evidence.checks[0]!.failed_count), [12, 12, 12]);
		},
		"progress-12-to-1": () => {
			const [a, b] = byId(fixtures, "progress-12-to-1").reviews;
			assert.deepEqual([a, b].map(r => r!.evidence.checks[0]!.failed_count), [12, 1]);
			assert.notDeepEqual(a!.evidence.repo_state, b!.evidence.repo_state);
		},
		"repeated-text-with-progress": () => {
			const [a, b] = byId(fixtures, "repeated-text-with-progress").reviews;
			assert.deepEqual(a!.evidence.checks.map(c => `${c.check_id}:${c.result}`), ["unit:fail", "lint:fail"]);
			assert.deepEqual(b!.evidence.checks.map(c => `${c.check_id}:${c.result}`), ["unit:fail", "lint:pass"]);
		},
		"repeated-text-no-independent-evidence": () => {
			for (const review of byId(fixtures, "repeated-text-no-independent-evidence").reviews) {
				assert.equal(review.evidence.repo_state, null);
				assert.deepEqual(review.evidence.checks, []);
			}
		},
		"shrinking-set-without-progress": () => {
			const f = byId(fixtures, "shrinking-set-without-progress");
			assert.equal(new Set(f.reviews.map(r => JSON.stringify(r.evidence.repo_state))).size, 3, "tree changes every attempt");
		},
	};
	for (const fixture of fixtures) {
		evidenceFacts[fixture.id]!();
		const pairs = fixture.reviews.slice(1).map((_, i) => proposedRuleOracle(fixture.reviews, i + 1).classification);
		assert.deepEqual(pairs, fixture.expected.pairs, `${fixture.id}: ${fixture.expected.why}`);
		assert.equal(pairs.includes("suspected_stall"), fixture.expected.flagged, fixture.id);
	}
});
