import { join } from "node:path";
import {
	canonicalJson, readUpstreamIndex, resolveArtifactPath, resultHash, validateArtifactHashes,
	type TaskInputRecord, type UpstreamIndex,
} from "./contracts.ts";
import { handoffClaimPath, handoffSourceScope, isLegacyClaim, parseHandoffClaim, parseJoinHandoffClaim } from "./handoff.ts";
import { sourceExpectation, verifyStandaloneTaskInput } from "./node-admission.ts";
import { attemptKey, reviewLoopFor } from "./review-loop.ts";
import { parseCompletion, pathEntryExists, publishExclusive, readRegularJsonNoSymlink, type BootstrapResult, type WorkerConfig } from "./session-store.ts";

export interface DelegateSource {
	instanceId: string;
	nodeId: string;
	attempt?: number;
	path: string;
}

export interface DelegateInputs {
	taskInput?: TaskInputRecord;
	upstreamIndex?: UpstreamIndex;
	artifactPathsFile: string;
	predecessors: Array<DelegateSource & { attemptId?: string; result: BootstrapResult }>;
}

/** Recheck what was accepted, without opening or claiming a new offer. */
function acceptedDigest(config: WorkerConfig, key: string, source: DelegateSource, sourceAttempt?: string): string | undefined {
	const expected = { run_id: config.task_id, destination: { node_id: config.node_id, instance_id: config.instance_id, attempt_id: key } };
	const edge = handoffClaimPath(config.session_dir, key, handoffSourceScope(config, source.instanceId));
	if (pathEntryExists(edge)) {
		const claim = parseHandoffClaim(readRegularJsonNoSymlink<unknown>(edge, "delegate handoff claim"), { ...expected, source_instance_id: source.instanceId });
		if (!isLegacyClaim(claim) && claim.source.attempt_id === sourceAttempt) return claim.input_digest;
	}
	const join = handoffClaimPath(config.session_dir, key);
	if (join !== edge && pathEntryExists(join)) {
		const claim = parseJoinHandoffClaim(readRegularJsonNoSymlink<unknown>(join, "delegate join claim"), expected);
		return claim.sources.find(item => item.instance_id === source.instanceId && item.attempt_id === sourceAttempt)?.input_digest;
	}
	return undefined;
}

/** Called immediately before the exec gate, after dependency and ownership admission. */
export function materializeDelegateInputs(config: WorkerConfig, key: string, sources: readonly DelegateSource[]): DelegateInputs {
	const taskInput = verifyStandaloneTaskInput(config);
	if (config.delegate_input_hash !== undefined && taskInput?.input_hash !== config.delegate_input_hash) {
		throw new Error("Delegate task input digest does not match the launch-pinned digest (input missing or changed)");
	}
	const upstreamIndex = readUpstreamIndex(config.session_dir, config.task_id);
	if (!upstreamIndex && config.delegate_input_hash !== undefined) throw new Error("Missing delegate upstream-index.json");
	const firstKey = attemptKey(config.review_plan, config.instance_id);
	const loop = reviewLoopFor(config.review_plan, config.instance_id);
	const artifactPaths = new Map<string, string[]>();
	const predecessors = sources.map(source => {
		const { identity, result } = parseCompletion(readRegularJsonNoSymlink<unknown>(source.path, "delegate predecessor result"), sourceExpectation(config, source.instanceId, source.attempt));
		const attemptId = identity?.attempt_id;
		const digest = resultHash(result);
		if (config.handoff_protocol) {
			const external = reviewLoopFor(config.review_plan, source.instanceId) !== loop;
			const claimed = acceptedDigest(config, key, source, attemptId)
				?? (key !== firstKey && external ? acceptedDigest(config, firstKey, source, attemptId) : undefined);
			if (claimed !== digest) throw new Error(`Delegate handoff input digest mismatch for ${source.nodeId} (missing or changed accepted input)`);
		}
		const entries = upstreamIndex?.entries.filter(entry => entry.instance_id === source.instanceId && entry.attempt_id === attemptId) ?? [];
		if ((config.delegate_input_hash !== undefined || entries.length) && (entries.length !== 1 || entries[0].result_path !== source.path || entries[0].result_hash !== digest
			|| canonicalJson(entries[0].artifacts ?? []) !== canonicalJson(result.artifacts ?? []))) {
			throw new Error(`Delegate upstream index digest or artifact metadata mismatch for ${source.nodeId}`);
		}
		const artifacts = result.artifacts?.filter(artifact => artifact.type === "file" && artifact.action !== "deleted") ?? [];
		for (const artifact of artifacts) {
			if (!artifact.sha256) throw new Error(`Missing content digest for upstream artifact ${artifact.path ?? "(no path)"} from ${source.nodeId}`);
		}
		const blockers = validateArtifactHashes(artifacts, config.project_cwd, config.session_dir, source.nodeId);
		if (blockers.length) throw new Error(blockers.join("; "));
		artifactPaths.set(source.nodeId, artifacts.flatMap(artifact => artifact.path ? [resolveArtifactPath(config.project_cwd, config.session_dir, artifact.path)] : []));
		return { ...source, attemptId, result };
	});
	const artifactPathsFile = join(config.session_dir, `${key}.delegate-artifacts.json`);
	if (!publishExclusive(artifactPathsFile, JSON.stringify(Object.fromEntries(artifactPaths), null, 2) + "\n")) {
		throw new Error(`Delegate artifact path record already exists: ${artifactPathsFile}`);
	}
	return { taskInput, upstreamIndex, artifactPathsFile, predecessors };
}
