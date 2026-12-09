/**
 * Read-only telemetry projection seam shared by `/factory inspect` and the web viewer.
 *
 * Architectural boundary:
 * - Reads only verified factory records and passive durable run artifacts (`manifest.json`, `upstream-index.json`).
 * - Never calls `waitForStatus`, repair-capable `status()`, recovery, or cleanup paths.
 * - Never opens writable SQLite connections or alters admission, routing, or settlement.
 * - Missing or damaged evidence is strictly report-only (`node_counts_error` / typed unavailability).
 */
import { join } from "node:path";
import { deriveNodeAttemptCountsFromIndex, readValidatedUpstreamIndex, upstreamIndexPath, type NodeAttemptCount } from "../bootstrap/contracts.ts";
import { errorMessage, parseManifest, pathEntryExists, readRegularJsonNoSymlink, type BootstrapManifest } from "../bootstrap/session-store.ts";

export function deriveAttemptNodeCounts(params: {
	taskId: string;
	sessionDir: string;
	manifest?: Pick<BootstrapManifest, "version" | "status" | "session_dir_removed" | "pane_manifest">;
	requirePresent: boolean;
}): { node_counts?: NodeAttemptCount[]; node_counts_error?: string } {
	const { taskId, sessionDir, manifest, requirePresent } = params;
	if (manifest?.version === 1 || manifest?.session_dir_removed) return {};
	let resolvedManifest = manifest;
	if (!resolvedManifest) {
		const mPath = join(sessionDir, "manifest.json");
		try {
			if (!pathEntryExists(mPath)) {
				if (!pathEntryExists(upstreamIndexPath(sessionDir))) return {};
				return { node_counts_error: `upstream-index.json exists for ${taskId} without a readable run manifest` };
			}
			resolvedManifest = parseManifest(readRegularJsonNoSymlink<unknown>(mPath, "run manifest.json"), taskId);
		} catch (error) {
			return { node_counts_error: `Unable to read run manifest for node counts (${taskId}): ${errorMessage(error)}` };
		}
		if (resolvedManifest.version === 1 || resolvedManifest.session_dir_removed) return {};
	}
	try {
		const index = readValidatedUpstreamIndex(sessionDir, taskId, resolvedManifest.pane_manifest);
		if (!index) {
			if (requirePresent && (resolvedManifest.status === "applied" || resolvedManifest.status === "cleaned")) {
				return { node_counts_error: `Missing upstream-index.json for released run ${taskId}` };
			}
			return {};
		}
		return { node_counts: deriveNodeAttemptCountsFromIndex(index, resolvedManifest.pane_manifest) };
	} catch (error) {
		return { node_counts_error: `Unusable upstream-index.json for ${taskId}: ${errorMessage(error)}` };
	}
}

export interface TelemetryAttemptSource {
	attempt_id: string;
	task_id: string;
	canonical_checkout: string;
	release_authorized: boolean;
	state: string;
	manifest?: Pick<BootstrapManifest, "version" | "status" | "session_dir_removed" | "pane_manifest">;
}

export interface TelemetryAttemptProjection {
	attempt_id: string;
	task_id: string;
	node_counts?: NodeAttemptCount[];
	node_counts_error?: string;
}

export interface TelemetryProjection {
	readonly report_only: true;
	readonly status: "reserved";
	readonly attempts: TelemetryAttemptProjection[];
}

/**
 * Reserved read-only projection seam for cross-run telemetry rollups (P2).
 * Accepts already-verified factory attempt metadata and passive manifest summaries,
 * never calling `waitForStatus` or any repair-capable lifecycle path.
 */
export function projectFactoryTelemetry(attempts: readonly TelemetryAttemptSource[]): TelemetryProjection {
	const projected = attempts.map((attempt): TelemetryAttemptProjection => {
		if (!attempt.release_authorized) {
			return { attempt_id: attempt.attempt_id, task_id: attempt.task_id };
		}
		const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
		const counts = deriveAttemptNodeCounts({
			taskId: attempt.task_id,
			sessionDir,
			manifest: attempt.manifest,
			requirePresent: Boolean(attempt.manifest && !attempt.manifest.session_dir_removed && attempt.state !== "cleared"),
		});
		return {
			attempt_id: attempt.attempt_id,
			task_id: attempt.task_id,
			...(counts.node_counts ? { node_counts: counts.node_counts } : {}),
			...(counts.node_counts_error ? { node_counts_error: counts.node_counts_error } : {}),
		};
	});
	return {
		report_only: true,
		status: "reserved",
		attempts: projected,
	};
}
