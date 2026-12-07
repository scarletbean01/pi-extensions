import { existsSync } from "node:fs";
import type { BootstrapManifest } from "../../bootstrap/session-store.ts";
import { readRunCancelRecordSafe } from "../../bootstrap/cancellation.ts";
import { aggregateRun, type ExecutionState } from "../../bootstrap/outcomes.ts";
import {
	projectSteeringNotes,
	readSteeringRecords,
	scrubSteeringNoteText,
	type ProjectedSteeringNote,
	type SteeringNodeState,
} from "../../bootstrap/steering.ts";
import type { ReleasedFactoryRun } from "../operations.ts";
import { resolveRunObservations } from "./attempt-resolution.ts";

export const VIEWER_STEERING_MAX_NOTES = 20;
export const VIEWER_STEERING_TEXT_MAX_CHARS = 240;

export interface ViewerSteeringSnapshot {
	evidence: "available" | "unavailable" | "not applicable";
	notes?: Array<Omit<ProjectedSteeringNote, "text"> & { text: string }>;
	count?: number;
	omitted_count?: number;
	absence?: "not applicable" | "evidence unavailable";
	explanation?: string;
}

function unavailable(explanation: string): ViewerSteeringSnapshot {
	return { evidence: "unavailable", absence: "evidence unavailable", explanation };
}

function runContext(manifest: BootstrapManifest, states: ExecutionState[], terminalOverride?: boolean) {
	const outcome = aggregateRun(states);
	return {
		status: manifest.status,
		phase: manifest.phase,
		session_dir_removed: manifest.session_dir_removed,
		run_cancelled: manifest.phase === "cancelled" || manifest.status === "error" && manifest.phase === "cancelled",
		outcome_terminal: terminalOverride ?? outcome.terminal,
		outcome_state: outcome.state,
	};
}

function safeBlockedPaths(manifest: BootstrapManifest, blockedPaths: readonly string[]): string[] {
	return [
		...blockedPaths,
		manifest.session_dir,
		manifest.project_cwd,
		...(manifest.factory_managed?.canonical_checkout ? [manifest.factory_managed.canonical_checkout] : []),
	];
}

function project(
	manifest: BootstrapManifest,
	blockedPaths: readonly string[],
	nodesByInstance: ReadonlyMap<string, SteeringNodeState>,
	states: ExecutionState[],
	terminalOverride?: boolean,
): ViewerSteeringSnapshot {
	if (manifest.session_dir_removed) {
		return unavailable("Steering notes are unavailable because the run session directory was removed.");
	}
	if (!existsSync(manifest.session_dir)) {
		return unavailable("Steering notes are unavailable because the run session directory is missing.");
	}
	try {
		const records = readSteeringRecords(manifest.session_dir, { task_id: manifest.task_id, run_token: manifest.token });
		const cancellation = readRunCancelRecordSafe(manifest.session_dir, manifest.task_id);
		if (cancellation.error) return unavailable("Run cancellation evidence could not be verified alongside steering notes.");
		const context = runContext(manifest, states, terminalOverride);
		context.run_cancelled ||= Boolean(cancellation.record);
		const all = projectSteeringNotes(records, context, nodesByInstance);
		const notes = all.slice(0, VIEWER_STEERING_MAX_NOTES).map(note => ({
			...note,
			text: scrubSteeringNoteText(note.text, {
				maxChars: VIEWER_STEERING_TEXT_MAX_CHARS,
				singleLine: false,
				blockedPaths: safeBlockedPaths(manifest, blockedPaths),
				redactGenericPaths: true,
			}),
		}));
		return {
			evidence: "available",
			notes,
			count: all.length,
			omitted_count: Math.max(0, all.length - notes.length),
			...(all.length > notes.length ? { explanation: `${all.length - notes.length} older steering notes omitted.` } : {}),
		};
	} catch {
		return unavailable("Steering note records are missing, damaged, or could not be verified.");
	}
}

/** Read-only projection for an independently verified live or retained factory release. */
export function viewerSteeringForRelease(
	release: ReleasedFactoryRun | undefined,
	blockedPaths: readonly string[] = [],
): ViewerSteeringSnapshot {
	if (!release) {
		return { evidence: "not applicable", absence: "not applicable", explanation: "No verified run is displayed." };
	}
	if (release.manifest.session_dir_removed) {
		return unavailable("Steering notes are unavailable because the run session directory was removed.");
	}
	if (!existsSync(release.manifest.session_dir)) {
		return unavailable("Steering notes are unavailable because the run session directory is missing.");
	}
	try {
		const resolved = resolveRunObservations(release.manifest.factory_managed?.factory_id ?? "", release, blockedPaths);
		const states: ExecutionState[] = [];
		const nodes = new Map<string, SteeringNodeState>();
		for (const [nodeId, observation] of resolved.observations) {
			states.push(observation.status);
			nodes.set(observation.instance_id, {
				node_id: nodeId,
				instance_id: observation.instance_id,
				kind: resolved.roster.get(nodeId)?.kind,
				execution: observation.status,
				parked: observation.parked,
				finalized: observation.finalized,
				...(observation.waiting_for_human_since ? { wait_reason: "human" as const } : {}),
				state: observation.status === "running" ? "working" : observation.status === "waiting" || observation.status === "pending" ? "waiting" : observation.status === "needs_attention" ? "error" : observation.status === "succeeded" || observation.status === "partial" || observation.status === "failed" || observation.status === "blocked" || observation.status === "skipped" || observation.status === "cancelled" ? "closed" : "pending",
			});
		}
		return project(release.manifest, blockedPaths, nodes, states);
	} catch {
		return unavailable("Steering note evidence could not be verified for the displayed run.");
	}
}

/** Project retained notes for a verified manifest whose run has already ended. */
export function viewerSteeringForHistoricalManifest(
	manifest: BootstrapManifest | undefined,
	blockedPaths: readonly string[] = [],
): ViewerSteeringSnapshot {
	if (!manifest) return { evidence: "not applicable", absence: "not applicable", explanation: "No historical run is displayed." };
	return project(manifest, blockedPaths, new Map(), [], true);
}
