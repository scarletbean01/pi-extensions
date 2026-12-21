/** Structured review findings validation, verdict consistency checks, and bounded preview formatting. */
import { isAbsolute } from "node:path";
import type { ReviewLoop, ReviewPlan } from "./review-plan.ts";
import { hasParentSegment, isRecord, type BootstrapResult, type WorkerCompletion } from "./session-store.ts";

function clipUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, truncated: false };
	let end = Math.max(0, maxBytes);
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export interface StructuredReviewFinding {
	severity: "blocker" | "advisory";
	summary: string;
	requirement?: string;
	evidence?: string;
	resolution?: string;
	file?: string;
	line?: number;
}

export const STRUCTURED_REVIEW_MAX_FINDINGS = 32;
export const STRUCTURED_REVIEW_MAX_BYTES = 16 * 1024;
export const STRUCTURED_REVIEW_PREVIEW_MAX_BYTES = 4096;

const ALLOWED_FINDING_KEYS = new Set([
	"severity",
	"summary",
	"requirement",
	"evidence",
	"resolution",
	"file",
	"line",
]);

function requireNonBlankString(value: unknown, fieldLabel: string): string {
	if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0") || !value.isWellFormed()) {
		throw new Error(`${fieldLabel} must be a non-empty, non-whitespace string`);
	}
	return value;
}

function validateRelativeFilePath(value: unknown, fieldLabel: string): string {
	const file = requireNonBlankString(value, fieldLabel);
	if (file.trim() !== file) {
		throw new Error(`${fieldLabel} must not have leading or trailing whitespace`);
	}
	if (
		isAbsolute(file) ||
		/^[A-Za-z]:[\\/]/.test(file) ||
		file.includes("\\") ||
		hasParentSegment(file) ||
		file === "." ||
		file.endsWith("/")
	) {
		throw new Error(`${fieldLabel} must be a project-relative file path without ".."`);
	}
	return file;
}

export function parseStructuredFindings(rawFindings: unknown): StructuredReviewFinding[] {
	if (!Array.isArray(rawFindings)) {
		throw new Error("Structured review outputs.findings must be an array");
	}
	if (rawFindings.length > STRUCTURED_REVIEW_MAX_FINDINGS) {
		throw new Error(
			`Structured review outputs.findings exceeds the ${STRUCTURED_REVIEW_MAX_FINDINGS}-finding limit (got ${rawFindings.length}); narrow findings without truncating or omitting blockers`,
		);
	}
	const parsed: StructuredReviewFinding[] = [];
	for (let i = 0; i < rawFindings.length; i++) {
		const raw = rawFindings[i];
		const label = `outputs.findings[${i}]`;
		if (!isRecord(raw)) {
			throw new Error(`${label} must be an object`);
		}
		for (const key of Object.keys(raw)) {
			if (!ALLOWED_FINDING_KEYS.has(key)) {
				throw new Error(`${label} has unknown field ${JSON.stringify(key)}`);
			}
		}
		if (raw.severity !== "blocker" && raw.severity !== "advisory") {
			throw new Error(`${label}.severity must be "blocker" or "advisory"`);
		}
		const severity = raw.severity;
		const summary = requireNonBlankString(raw.summary, `${label}.summary`);
		let requirement: string | undefined;
		let evidence: string | undefined;
		let resolution: string | undefined;
		if (severity === "blocker") {
			requirement = requireNonBlankString(raw.requirement, `${label}.requirement`);
			evidence = requireNonBlankString(raw.evidence, `${label}.evidence`);
			resolution = requireNonBlankString(raw.resolution, `${label}.resolution`);
		} else {
			if (raw.requirement !== undefined) requirement = requireNonBlankString(raw.requirement, `${label}.requirement`);
			if (raw.evidence !== undefined) evidence = requireNonBlankString(raw.evidence, `${label}.evidence`);
			if (raw.resolution !== undefined) resolution = requireNonBlankString(raw.resolution, `${label}.resolution`);
		}
		let file: string | undefined;
		if (raw.file !== undefined) {
			file = validateRelativeFilePath(raw.file, `${label}.file`);
		}
		let line: number | undefined;
		if (raw.line !== undefined) {
			if (file === undefined) {
				throw new Error(`${label}.line is allowed only when ${label}.file is supplied`);
			}
			if (typeof raw.line !== "number" || !Number.isSafeInteger(raw.line) || raw.line < 1) {
				throw new Error(`${label}.line must be a positive integer`);
			}
			line = raw.line;
		}
		parsed.push({
			severity,
			summary,
			...(requirement !== undefined ? { requirement } : {}),
			...(evidence !== undefined ? { evidence } : {}),
			...(resolution !== undefined ? { resolution } : {}),
			...(file !== undefined ? { file } : {}),
			...(line !== undefined ? { line } : {}),
		});
	}
	const serializedBytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
	if (serializedBytes > STRUCTURED_REVIEW_MAX_BYTES) {
		throw new Error(
			`Structured review outputs.findings exceeds the 16 KiB (${STRUCTURED_REVIEW_MAX_BYTES}-byte) serialized JSON limit (got ${serializedBytes} bytes); shorten finding text without truncating or omitting blockers`,
		);
	}
	return parsed;
}

export function validateStructuredReviewResult(
	loop: ReviewLoop,
	result: BootstrapResult,
	effectiveVerdict?: "approve" | "reject",
): StructuredReviewFinding[] | undefined {
	if (!loop.structured_review) return undefined;
	if (result.status === "failure") return undefined;
	if (result.status === "partial") {
		if (isRecord(result.outputs) && Object.hasOwn(result.outputs, "findings") && result.outputs.findings !== undefined) {
			return parseStructuredFindings(result.outputs.findings);
		}
		return undefined;
	}
	if (!isRecord(result.outputs) || !Object.hasOwn(result.outputs, "findings") || result.outputs.findings === undefined) {
		throw new Error("Structured review requires outputs.findings (use [] when there are no current findings)");
	}
	const findings = parseStructuredFindings(result.outputs.findings);
	let verdict = effectiveVerdict;
	if (verdict === undefined) {
		const rawVerdict = result.outputs[loop.field];
		if (rawVerdict === loop.approve) verdict = "approve";
		else if (rawVerdict === loop.reject) verdict = "reject";
		else throw new Error("Successful review has no validated verdict");
	}
	const blockerCount = findings.filter(finding => finding.severity === "blocker").length;
	if (verdict === "approve" && blockerCount > 0) {
		throw new Error(
			`Structured review cannot approve (${JSON.stringify(loop.approve)}) with ${blockerCount} unresolved blocker finding(s); resolve blockers or reject with ${JSON.stringify(loop.reject)}`,
		);
	}
	if (verdict === "reject" && blockerCount === 0) {
		throw new Error(
			`Structured review cannot reject (${JSON.stringify(loop.reject)}) without at least one blocker finding; supply a blocker finding (with requirement, evidence, and resolution) or approve (${JSON.stringify(loop.approve)})`,
		);
	}
	return findings;
}

export function formatStructuredFindingsPreview(
	findings: readonly StructuredReviewFinding[],
	params: { reviewerNodeId: string; attemptId?: string; maxBytes?: number; retrievalChannel?: "tool" | "file" },
): string {
	const blockers = findings.filter(f => f.severity === "blocker");
	const advisories = findings.filter(f => f.severity === "advisory");
	if (findings.length === 0) {
		return "Structured findings: none (0 blockers, 0 advisories).";
	}
	const maxBytes = params.maxBytes ?? STRUCTURED_REVIEW_PREVIEW_MAX_BYTES;
	const retrievalArgs = params.attemptId
		? `{ kind: "result", node_id: ${JSON.stringify(params.reviewerNodeId)}, attempt_id: ${JSON.stringify(params.attemptId)} }`
		: `{ kind: "result", node_id: ${JSON.stringify(params.reviewerNodeId)} }`;
	const formatEntry = (finding: StructuredReviewFinding): string => {
		const loc = finding.file ? ` (${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""})` : "";
		const tag = finding.severity === "blocker" ? "Blocker" : "Advisory";
		const lines = [`- [${tag}] ${finding.summary}${loc}`];
		if (finding.requirement) lines.push(`  Requirement: ${finding.requirement}`);
		if (finding.evidence) lines.push(`  Evidence: ${finding.evidence}`);
		if (finding.resolution) lines.push(`  Resolution: ${finding.resolution}`);
		return lines.join("\n");
	};
	const ordered: Array<{ kind: "blocker" | "advisory"; block: string }> = [
		...blockers.map(b => ({ kind: "blocker" as const, block: formatEntry(b) })),
		...advisories.map(a => ({ kind: "advisory" as const, block: formatEntry(a) })),
	];
	const footerReserve = 240;
	const budget = Math.max(256, maxBytes - footerReserve);
	const blockerHeader = `Required blockers (${blockers.length}; required for revision — does not expand assignment or waive checks/approval):`;
	const advisoryHeader = `Optional advisories (${advisories.length}; optional advice only — not part of the required fix):`;

	const lines: string[] = [];
	let usedBytes = 0;
	let shownCount = 0;
	let clipped = false;
	let blockerHeaderAdded = false;
	let advisoryHeaderAdded = false;

	const tryAddLine = (line: string): boolean => {
		const cost = Buffer.byteLength(line, "utf8") + (lines.length > 0 ? 1 : 0);
		if (usedBytes + cost > budget) return false;
		lines.push(line);
		usedBytes += cost;
		return true;
	};

	for (const item of ordered) {
		if (item.kind === "blocker" && !blockerHeaderAdded) {
			blockerHeaderAdded = tryAddLine(blockerHeader);
			if (!blockerHeaderAdded) { clipped = true; break; }
		}
		if (item.kind === "advisory" && !advisoryHeaderAdded) {
			if (!blockerHeaderAdded) {
				tryAddLine(`Required blockers (0): none`);
				blockerHeaderAdded = true;
			}
			advisoryHeaderAdded = tryAddLine(advisoryHeader);
			if (!advisoryHeaderAdded) { clipped = true; break; }
		}
		const itemCost = Buffer.byteLength(item.block, "utf8") + 1;
		if (usedBytes + itemCost <= budget) {
			lines.push(item.block);
			usedBytes += itemCost;
			shownCount++;
		} else if (shownCount === 0) {
			const remaining = Math.max(0, budget - usedBytes - 4);
			const slice = clipUtf8(item.block, remaining);
			lines.push(`${slice.text}…`);
			shownCount++;
			clipped = true;
			break;
		} else {
			clipped = true;
			break;
		}
	}
	if (clipped || shownCount < ordered.length) {
		const attemptLabel = params.attemptId ? ` for attempt ${params.attemptId}` : "";
		lines.push(
			params.retrievalChannel === "file"
				? `[Preview clipped: showing ${shownCount} of ${ordered.length} findings. Retrieve full saved result${attemptLabel} from the read-only predecessor result file.]`
				: `[Preview clipped: showing ${shownCount} of ${ordered.length} findings. Retrieve full saved result${attemptLabel} via bootstrap_read_input(${retrievalArgs}).]`,
		);
	}
	return lines.join("\n");
}

export function formatStructuredReviewContractInstructions(loop: ReviewLoop, options?: { retrievalChannel?: "tool" | "file" }): string {
	const giveUp = options?.retrievalChannel === "file"
		? `stop without returning a verdict (the attempt is recorded as a failure)`
		: `call bootstrap_complete with status "failure" and no verdict`;
	return [
		`Structured review policy (bound to this run):`,
		`- On status "success", supply outputs.findings explicitly as an array (use [] when there are no current findings; list only current findings, not already-resolved ones from earlier attempts).`,
		`- Each finding allows only: severity ("blocker" | "advisory"), summary (non-blank), requirement/evidence/resolution (required non-blank for blockers; optional non-blank if supplied for advisories), optional file (project-relative path), optional line (positive integer, only with file).`,
		`- Caps: at most ${STRUCTURED_REVIEW_MAX_FINDINGS} findings and ${STRUCTURED_REVIEW_MAX_BYTES} bytes (16 KiB) of UTF-8 serialized JSON; oversized submissions are rejected.`,
		`- Verdict consistency: ${JSON.stringify(loop.approve)} requires zero blockers (empty or advisory-only); ${JSON.stringify(loop.reject)} requires at least one blocker. Invalid or mismatched submissions fail without saving a verdict or routing and can be corrected in this attempt; if a valid review cannot be completed, ${giveUp}.`,
	].join("\n");
}

export function validateBoundReviewCompletion(
	authoritativePlan: ReviewPlan | undefined,
	sourceInstanceId: string,
	completion: Pick<WorkerCompletion, "result" | "review_plan">,
): void {
	if (!authoritativePlan) return;
	const authoritativeLoop = authoritativePlan.loops.find(loop => loop.reviewer === sourceInstanceId);
	if (completion.review_plan !== undefined) {
		const completionLoop = completion.review_plan.loops.find(loop => loop.reviewer === sourceInstanceId);
		const authOptIn = Boolean(authoritativeLoop?.structured_review);
		const compOptIn = Boolean(completionLoop?.structured_review);
		if (authOptIn !== compOptIn) {
			throw new Error(
				`Retained review plan conflict for ${sourceInstanceId}: structured_review is ${authOptIn} in run plan, but ${compOptIn} in saved completion`,
			);
		}
	}
	if (!authoritativeLoop?.structured_review || completion.result.status !== "success") return;
	validateStructuredReviewResult(authoritativeLoop, completion.result);
}
