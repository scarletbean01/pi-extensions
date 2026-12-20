import { existsSync } from "node:fs";
import type { BootstrapManifest } from "../../bootstrap/session-store.ts";
import { readRunCancelRecordSafe } from "../../bootstrap/cancellation.ts";
import { resolveRunnerCapabilities } from "../../bootstrap/node-runner-capabilities.ts";
import { aggregateRun, type ExecutionState } from "../../bootstrap/outcomes.ts";
import {
	projectSteeringNotes,
	readSteeringRecords,
	scrubSteeringNoteText,
	SteeringDirectoryCapError,
	type ProjectedSteeringNote,
	type SteeringNodeState,
} from "../../bootstrap/steering.ts";
import type { ReleasedFactoryRun } from "../operations.ts";
import type { ResolvedRunObservations } from "./attempt-resolution.ts";

export const VIEWER_STEERING_MAX_NOTES = 20;
export const VIEWER_STEERING_MAX_DIRECTORY_ENTRIES = 512;
export const VIEWER_STEERING_TEXT_MAX_CHARS = 240;

export interface ViewerSteeringNote {
	note_id: string;
	task_id: string;
	node_id: string;
	state: ProjectedSteeringNote["state"];
	created_at: string;
	text: string;
	attempt_id?: string;
	claimed_at?: string;
	delivery_mode?: ProjectedSteeringNote["delivery_mode"];
	cancelled_at?: string;
}

export interface ViewerSteeringNodeCount {
	node_id: string;
	pending_count: number;
	consumed_count: number;
}

export interface ViewerSteeringSnapshot {
	evidence: "available" | "unavailable" | "not applicable";
	task_id?: string;
	attempt_id?: string;
	notes?: ViewerSteeringNote[];
	/** Per-node counts covering all nodes in the run, even when `notes`/`count`/`omitted_count` are scoped to one node. */
	node_counts?: ViewerSteeringNodeCount[];
	count?: number;
	omitted_count?: number;
	absence?: "not applicable" | "evidence unavailable";
	explanation?: string;
}

function runIdentity(manifest?: BootstrapManifest, attemptId?: string): Pick<ViewerSteeringSnapshot, "task_id" | "attempt_id"> {
	if (!manifest) return {};
	const resolvedAttemptId = attemptId ?? manifest.factory_managed?.attempt_id;
	return {
		task_id: manifest.task_id,
		...(resolvedAttemptId ? { attempt_id: resolvedAttemptId } : {}),
	};
}

function unavailable(explanation: string, manifest?: BootstrapManifest, attemptId?: string): ViewerSteeringSnapshot {
	return { evidence: "unavailable", ...runIdentity(manifest, attemptId), absence: "evidence unavailable", explanation };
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
	attemptId?: string,
	nodeId?: string,
): ViewerSteeringSnapshot {
	if (manifest.session_dir_removed) {
		return unavailable("Steering notes are unavailable because the run session directory was removed.", manifest, attemptId);
	}
	if (!existsSync(manifest.session_dir)) {
		return unavailable("Steering notes are unavailable because the run session directory is missing.", manifest, attemptId);
	}
	try {
		const records = readSteeringRecords(
			manifest.session_dir,
			{ task_id: manifest.task_id, run_token: manifest.token },
			{ maxEntries: VIEWER_STEERING_MAX_DIRECTORY_ENTRIES },
		);
		const cancellation = readRunCancelRecordSafe(manifest.session_dir, manifest.task_id);
		if (cancellation.error) return unavailable("Run cancellation evidence could not be verified alongside steering notes.", manifest, attemptId);
		const context = runContext(manifest, states, terminalOverride);
		context.run_cancelled ||= Boolean(cancellation.record);
		const all = projectSteeringNotes(records, context, nodesByInstance);
		const counts = new Map<string, { pending_count: number; consumed_count: number }>();
		for (const note of all) {
			let count = counts.get(note.node_id);
			if (!count) {
				count = { pending_count: 0, consumed_count: 0 };
				counts.set(note.node_id, count);
			}
			if (note.state === "pending") count.pending_count += 1;
			if (note.state === "consumed") count.consumed_count += 1;
		}
		const scopedNotes = nodeId ? all.filter(note => note.node_id === nodeId) : all;
		const selected = scopedNotes.slice(-VIEWER_STEERING_MAX_NOTES);
		const notes: ViewerSteeringNote[] = selected.map(note => ({
			note_id: note.note_id,
			task_id: note.task_id,
			node_id: note.node_id,
			state: note.state,
			created_at: note.created_at,
			...(note.attempt_id ? { attempt_id: note.attempt_id } : {}),
			...(note.claimed_at ? { claimed_at: note.claimed_at } : {}),
			...(note.delivery_mode ? { delivery_mode: note.delivery_mode } : {}),
			...(note.cancelled_at ? { cancelled_at: note.cancelled_at } : {}),
			text: scrubSteeringNoteText(note.text, {
				maxChars: VIEWER_STEERING_TEXT_MAX_CHARS,
				singleLine: false,
				blockedPaths: safeBlockedPaths(manifest, blockedPaths),
				redactGenericPaths: true,
			}),
		}));
		return {
			evidence: "available",
			...runIdentity(manifest, attemptId),
			notes,
			node_counts: [...counts].map(([node_id, count]) => ({ node_id, ...count })),
			count: scopedNotes.length,
			omitted_count: Math.max(0, scopedNotes.length - notes.length),
			...(scopedNotes.length > notes.length
				? {
					explanation: nodeId
						? `${scopedNotes.length - notes.length} older steering notes for this node omitted.`
						: `${scopedNotes.length - notes.length} older steering notes omitted.`,
				}
				: {}),
		};
	} catch (error) {
		if (error instanceof SteeringDirectoryCapError) {
			return unavailable(`Steering directory contains too many records (exceeds ${VIEWER_STEERING_MAX_DIRECTORY_ENTRIES} entry scan limit).`, manifest, attemptId);
		}
		return unavailable("Steering note records are missing, damaged, or could not be verified.", manifest, attemptId);
	}
}

/** Read-only projection for an independently verified live or retained factory release. */
export function viewerSteeringForRelease(
	release: ReleasedFactoryRun | undefined,
	blockedPaths: readonly string[] = [],
	resolved?: ResolvedRunObservations,
	nodeId?: string,
): ViewerSteeringSnapshot {
	if (!release) {
		return { evidence: "not applicable", absence: "not applicable", explanation: "No verified run is displayed." };
	}
	if (release.manifest.session_dir_removed) {
		return unavailable("Steering notes are unavailable because the run session directory was removed.", release.manifest, release.attempt_id);
	}
	if (!existsSync(release.manifest.session_dir)) {
		return unavailable("Steering notes are unavailable because the run session directory is missing.", release.manifest, release.attempt_id);
	}
	if (!resolved) {
		return unavailable("Steering note evidence is unavailable because verified run observations were not supplied.", release.manifest, release.attempt_id);
	}
	if (
		resolved.manifest.task_id !== release.manifest.task_id
		|| resolved.manifest.token !== release.manifest.token
		|| resolved.manifest.session_dir !== release.manifest.session_dir
		|| resolved.manifest.factory_managed?.attempt_id !== release.attempt_id
		|| resolved.bound_version !== release.bound_version
	) {
		return unavailable("Steering note evidence does not match the displayed run observations.", release.manifest, release.attempt_id);
	}
	const states: ExecutionState[] = [];
	const nodes = new Map<string, SteeringNodeState>();
	for (const [obsNodeId, observation] of resolved.observations) {
		const rosterEntry = resolved.roster.get(obsNodeId);
		const caps = rosterEntry ? resolveRunnerCapabilities(rosterEntry) : undefined;
		states.push(observation.status);
		nodes.set(observation.instance_id, {
			node_id: obsNodeId,
			instance_id: observation.instance_id,
			kind: rosterEntry?.kind,
			...(caps ? {
				runtime_steering_notes: caps.steering_notes,
				mid_flight_steering: caps.completion_channel === "host_ipc",
			} : {}),
			...(observation.status === "running" && observation.status_text === "Running (cancelling)" ? { cancelling: true } : {}),
			execution: observation.status,
			parked: observation.parked,
			finalized: observation.finalized,
			...(observation.waiting_for_human_since ? { wait_reason: "human" as const } : {}),
			state: observation.status === "running" ? "working" : observation.status === "waiting" || observation.status === "pending" ? "waiting" : observation.status === "needs_attention" ? "error" : observation.status === "succeeded" || observation.status === "partial" || observation.status === "failed" || observation.status === "blocked" || observation.status === "skipped" || observation.status === "cancelled" ? "closed" : "pending",
		});
	}
	return project(release.manifest, blockedPaths, nodes, states, undefined, release.attempt_id, nodeId);
}

/** Project retained notes for a verified manifest whose run has already ended. */
export function viewerSteeringForHistoricalManifest(
	manifest: BootstrapManifest | undefined,
	blockedPaths: readonly string[] = [],
	nodeId?: string,
): ViewerSteeringSnapshot {
	if (!manifest) return { evidence: "not applicable", absence: "not applicable", explanation: "No historical run is displayed." };
	return project(manifest, blockedPaths, new Map(), [], true, manifest.factory_managed?.attempt_id, nodeId);
}
