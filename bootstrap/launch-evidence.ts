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
import {
	readProjectKnowledge,
	verifyPinnedFactoryKnowledge,
	type FactoryKnowledgeSnapshot,
	type FactoryKnowledgeSummary,
	type LoadedFactoryKnowledge,
} from "./knowledge.ts";
import { previousRunReportsEqual } from "./restart-report.ts";
import type { TaskInputRecord } from "./contracts.ts";
import type { BootstrapManifest, WorkerConfig } from "./session-store.ts";

export interface PinnedLaunchEvidenceDescriptor {
	readonly kind: string;
	readonly digest: string;
}

export interface LaunchTimeEvidence {
	readonly learned_constraints?: LearnedConstraintsSnapshot;
	readonly factory_knowledge?: FactoryKnowledgeSnapshot;
	readonly factory_knowledge_loaded?: LoadedFactoryKnowledge;
	readonly descriptors: readonly PinnedLaunchEvidenceDescriptor[];
}

export interface LaunchTimeEvidenceSummary {
	readonly learned_constraints?: LearnedConstraintsSummary;
	readonly factory_knowledge?: FactoryKnowledgeSummary;
}

/** Resolve and validate launch-time evidence during planning without mutating session or Host state. */
export function resolveLaunchTimeEvidence(params: {
	cwd: string;
	constraints?: ReadonlyArray<string>;
	includeLearnedConstraints: boolean;
	includeFactoryKnowledge?: boolean;
}): LaunchTimeEvidence {
	const learnedConstraints = params.includeLearnedConstraints ? readProjectConstraints(params.cwd) : undefined;
	checkConstraintsFit(params.constraints, learnedConstraints);
	const factoryKnowledgeLoaded = params.includeFactoryKnowledge === true ? readProjectKnowledge(params.cwd) : undefined;
	const factoryKnowledge = factoryKnowledgeLoaded?.snapshot;
	const descriptors: PinnedLaunchEvidenceDescriptor[] = [];
	if (learnedConstraints) {
		descriptors.push({ kind: "learned_constraints", digest: learnedConstraints.digest });
	}
	if (factoryKnowledge) {
		descriptors.push({ kind: "factory_knowledge", digest: factoryKnowledge.digest });
	}
	return {
		...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}),
		...(factoryKnowledge ? { factory_knowledge: factoryKnowledge, factory_knowledge_loaded: factoryKnowledgeLoaded } : {}),
		descriptors,
	};
}

/** Compact summary persisted in PlanPreview, request reservations, and immutable task inputs. */
export function summarizeLaunchTimeEvidence(evidence: LaunchTimeEvidence): LaunchTimeEvidenceSummary {
	if (!evidence.learned_constraints && !evidence.factory_knowledge) return {};
	return {
		...(evidence.learned_constraints ? {
			learned_constraints: {
				digest: evidence.learned_constraints.digest,
				used_ids: [...evidence.learned_constraints.used_ids],
			},
		} : {}),
		...(evidence.factory_knowledge ? {
			factory_knowledge: {
				digest: evidence.factory_knowledge.digest,
				topic_ids: [...evidence.factory_knowledge.topic_ids],
			},
		} : {}),
	};
}

/** Canonical fingerprint contribution for resolved launch-time evidence. */
export function launchTimeEvidenceFingerprintFields(evidence: LaunchTimeEvidence): LaunchTimeEvidenceSummary {
	return summarizeLaunchTimeEvidence(evidence);
}

/** Verify that the manifest about to be persisted agrees with the resolved launch-time evidence digests. */
export function validateLaunchTimeEvidenceForLaunch(
	evidence: LaunchTimeEvidence,
	manifest: Pick<BootstrapManifest, "learned_constraints" | "factory_knowledge">,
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
	const expectedKnowledgeDigest = evidence.factory_knowledge?.digest;
	const actualKnowledgeDigest = manifest.factory_knowledge?.digest;
	if ((expectedKnowledgeDigest ?? null) !== (actualKnowledgeDigest ?? null)) {
		throw new Error(
			`Launch-time evidence digest mismatch for factory_knowledge (expected ${expectedKnowledgeDigest ?? "none"}, got ${actualKnowledgeDigest ?? "none"})`,
		);
	}
	if (expectedKnowledgeDigest !== undefined) {
		const pinned = evidence.descriptors.find(item => item.kind === "factory_knowledge");
		if (!pinned || pinned.digest !== expectedKnowledgeDigest) {
			throw new Error("Launch-time evidence descriptor mismatch for factory_knowledge");
		}
	}
}

/**
 * Assert that the manifest carries digest-pinned launch-time evidence matching planning before any
 * Host starts (and never inside `beforeRelease`).
 */
export function assertLaunchTimeEvidencePinned(params: {
	evidence: LaunchTimeEvidence;
	manifest: Pick<BootstrapManifest, "learned_constraints" | "factory_knowledge">;
	sessionDir?: string;
}): void {
	validateLaunchTimeEvidenceForLaunch(params.evidence, params.manifest);
	if (params.manifest.factory_knowledge !== undefined) {
		if (!params.sessionDir) {
			throw new Error("Missing sessionDir for pinned factory_knowledge verification");
		}
		verifyPinnedFactoryKnowledge(params.sessionDir, params.manifest.factory_knowledge);
	}
}

/**
 * Verify digest-pinned launch-time evidence at worker/command admission against immutable task input,
 * pinned session copy, and worker config.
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

	if (cfg.factory_knowledge !== undefined) {
		if (!taskInput) {
			throw new Error("Missing immutable task input for factory knowledge run");
		}
		const fk = taskInput.brief.factory_knowledge;
		if (!fk) {
			throw new Error("Immutable task input is missing brief.factory_knowledge");
		}
		if (
			fk.digest !== cfg.factory_knowledge.digest
			|| fk.topic_ids.length !== cfg.factory_knowledge.topic_ids.length
			|| fk.topic_ids.some((id, idx) => id !== cfg.factory_knowledge!.topic_ids[idx])
		) {
			throw new Error("Immutable task input brief.factory_knowledge does not match worker config");
		}
		verifyPinnedFactoryKnowledge(cfg.session_dir, cfg.factory_knowledge);
	} else if (taskInput?.brief.factory_knowledge !== undefined) {
		throw new Error("Unexpected brief.factory_knowledge in immutable task input");
	}

	if (cfg.previous_run_report !== undefined) {
		if (!taskInput) {
			throw new Error("Missing immutable task input for restarted run");
		}
		const pr = taskInput.brief.previous_run_report;
		if (!pr) {
			throw new Error("Immutable task input is missing brief.previous_run_report");
		}
		if (!previousRunReportsEqual(pr, cfg.previous_run_report)) {
			throw new Error("Immutable task input brief.previous_run_report does not match worker config");
		}
	} else if (taskInput?.brief.previous_run_report !== undefined) {
		throw new Error("Unexpected brief.previous_run_report in immutable task input");
	}
}
