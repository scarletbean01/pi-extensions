/**
 * Launch-time evidence seam following the learned-constraints precedent:
 * - Planning resolves and pins typed, digest-protected evidence without touching Host or session state.
 * - Launch validates and persists matching evidence before any Host starts (and never inside `beforeRelease`).
 * - Worker admission verifies the digest-pinned binding against immutable task input and worker config.
 *
 * Reserved without behavior or schema changes so later launch-time memory work (e.g. P3 factory knowledge)
 * lands cleanly behind this boundary.
 */
import {
	checkConstraintsFit,
	formatLearnedConstraintLine,
	readProjectConstraints,
	type LearnedConstraintsSnapshot,
	type LearnedConstraintsSummary,
} from "./constraints.ts";
import type { TaskInputRecord } from "./contracts.ts";
import type { BootstrapManifest, WorkerConfig } from "./session-store.ts";

export interface PinnedLaunchEvidenceDescriptor {
	readonly kind: string;
	readonly digest: string;
}

export interface LaunchTimeEvidence {
	readonly learned_constraints?: LearnedConstraintsSnapshot;
	readonly descriptors: readonly PinnedLaunchEvidenceDescriptor[];
}

export interface LaunchTimeEvidenceSummary {
	readonly learned_constraints?: LearnedConstraintsSummary;
}

/** Resolve and validate launch-time evidence during planning without mutating session or Host state. */
export function resolveLaunchTimeEvidence(params: {
	cwd: string;
	constraints?: ReadonlyArray<string>;
	includeLearnedConstraints: boolean;
}): LaunchTimeEvidence {
	const learnedConstraints = params.includeLearnedConstraints ? readProjectConstraints(params.cwd) : undefined;
	checkConstraintsFit(params.constraints, learnedConstraints);
	const descriptors: PinnedLaunchEvidenceDescriptor[] = [];
	if (learnedConstraints) {
		descriptors.push({ kind: "learned_constraints", digest: learnedConstraints.digest });
	}
	return {
		...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}),
		descriptors,
	};
}

/** Compact summary persisted in PlanPreview, request reservations, and immutable task inputs. */
export function summarizeLaunchTimeEvidence(evidence: LaunchTimeEvidence): LaunchTimeEvidenceSummary {
	if (!evidence.learned_constraints) return {};
	return {
		learned_constraints: {
			digest: evidence.learned_constraints.digest,
			used_ids: [...evidence.learned_constraints.used_ids],
		},
	};
}

/** Canonical fingerprint contribution for resolved launch-time evidence. */
export function launchTimeEvidenceFingerprintFields(evidence: LaunchTimeEvidence): {
	learned_constraints?: LearnedConstraintsSummary;
} {
	return summarizeLaunchTimeEvidence(evidence);
}

/** Verify that the manifest about to be persisted agrees with the resolved launch-time evidence digests. */
export function validateLaunchTimeEvidenceForLaunch(
	evidence: LaunchTimeEvidence,
	manifest: Pick<BootstrapManifest, "learned_constraints">,
): void {
	const expectedDigest = evidence.learned_constraints?.digest;
	const actualDigest = manifest.learned_constraints?.digest;
	if ((expectedDigest ?? null) !== (actualDigest ?? null)) {
		throw new Error(
			`Launch-time evidence digest mismatch for learned_constraints (expected ${expectedDigest ?? "none"}, got ${actualDigest ?? "none"})`,
		);
	}
	if (expectedDigest !== undefined) {
		const pinned = evidence.descriptors.find(item => item.kind === "learned_constraints");
		if (!pinned || pinned.digest !== expectedDigest) {
			throw new Error("Launch-time evidence descriptor mismatch for learned_constraints");
		}
	}
}

/**
 * Persist run-scoped launch-time evidence into `sessionDir` before any Host starts.
 * Capture and persistence never run inside `beforeRelease`.
 *
 * For `learned_constraints`, evidence is already pinned in `manifest.json`, `<key>.input.json`,
 * and `<instance>.config.json`; later memory artifacts (e.g. pinned session-dir shards) persist here
 * after validating digest alignment with the manifest.
 */
export function persistRunLaunchTimeEvidence(params: {
	sessionDir: string;
	evidence: LaunchTimeEvidence;
	manifest: Pick<BootstrapManifest, "learned_constraints">;
	durable: boolean;
}): void {
	validateLaunchTimeEvidenceForLaunch(params.evidence, params.manifest);
}

/**
 * Verify digest-pinned launch-time evidence at worker/command admission against immutable task input
 * and worker config. Currently verifies `learned_constraints` and brief constraints.
 */
export function verifyLaunchTimeEvidenceAtAdmission(cfg: WorkerConfig, taskInput: TaskInputRecord | undefined): void {
	if (cfg.learned_constraints !== undefined) {
		if (!taskInput) {
			throw new Error("Missing immutable task input for learned constraints run");
		}
		const lc = taskInput.brief.learned_constraints;
		if (!lc) {
			throw new Error("Immutable task input is missing brief.learned_constraints");
		}
		if (
			lc.digest !== cfg.learned_constraints.digest
			|| lc.used_ids.length !== cfg.learned_constraints.used_ids.length
			|| lc.used_ids.some((id, idx) => id !== cfg.learned_constraints!.used_ids[idx])
		) {
			throw new Error("Immutable task input brief.learned_constraints does not match worker config");
		}
		const cfgConstraints = cfg.constraints ?? [];
		const expectedActive = cfg.learned_constraints.entries
			.filter(entry => entry.status === "active")
			.map(formatLearnedConstraintLine);
		// Note: when cfgConstraints is shorter than expectedActive, negative indexing yields undefined !== line.
		if (expectedActive.some((line, idx) => cfgConstraints[cfgConstraints.length - expectedActive.length + idx] !== line)) {
			throw new Error("Worker config constraints do not match formatted active learned constraints");
		}
		const inputConstraints = taskInput.brief.constraints ?? [];
		if (cfgConstraints.length !== inputConstraints.length || cfgConstraints.some((c, i) => c !== inputConstraints[i])) {
			throw new Error("Immutable task input brief.constraints does not match worker config");
		}
	} else if (taskInput?.brief.learned_constraints !== undefined) {
		throw new Error("Unexpected brief.learned_constraints in immutable task input");
	}
}
