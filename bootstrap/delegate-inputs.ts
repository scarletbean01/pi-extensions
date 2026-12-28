import { join } from "node:path";
import {
	canonicalJson, readUpstreamIndex, resolveArtifactPath, resultHash, validateArtifactHashes,
	type TaskInputRecord, type UpstreamIndex, type UpstreamIndexEntry,
} from "./contracts.ts";
import { handoffClaimPath, handoffSourceScope, isLegacyClaim, parseHandoffClaim, parseJoinHandoffClaim } from "./handoff.ts";
import { isManagedWorker, requireManagedTaskInput, resolveSourceInfo, sourceExpectation, sourceKey, verifyStandaloneTaskInput } from "./node-admission.ts";
import { attemptKey, attemptNumber, revisionSourceForAttempt, reviewLoopFor, type ReviewLoop } from "./review-loop.ts";
import { requireReviewedBuilderAttempt } from "./review-pairing.ts";
import { parseCompletion, pathEntryExists, publishExclusive, readRegularJsonNoSymlink, resultPath, type BootstrapResult, type WorkerConfig } from "./session-store.ts";

export interface DelegateSource {
	instanceId: string;
	nodeId: string;
	attempt?: number;
	path: string;
	/** Present when a ladder node won on a successor instance/attempt. */
	speakerInstanceId?: string;
	speakerAttemptId?: string;
}

export interface DelegateInputs {
	taskInput?: TaskInputRecord;
	upstreamIndex?: UpstreamIndex;
	artifactPathsFile: string;
	predecessors: Array<DelegateSource & { attemptId?: string; result: BootstrapResult }>;
}

/** Name the rejected builder from the accepted review, not the delegate's local attempt counter. */
export function delegateRevisionAttempts(config: WorkerConfig, loop: ReviewLoop | undefined, feedback?: DelegateInputs["predecessors"][number]) {
	const attempt = attemptNumber(config.attempt_id);
	if (!loop || attempt <= 1) return {};
	if (!feedback) return { prevAttemptId: attemptKey(config.review_plan, config.instance_id, attempt - 1) };
	const review = feedback.attemptId ? attemptNumber(feedback.attemptId)
		: revisionSourceForAttempt(config.session_dir, config.task_id, loop, config.instance_id, attempt, config.predecessor).predecessor_attempt;
	const builder = requireReviewedBuilderAttempt(config.session_dir, config.task_id, loop, review);
	return {
		prevAttemptId: attemptKey(config.review_plan, builder.instance, builder.attempt),
		feedbackAttemptId: feedback.attemptId ?? attemptKey(config.review_plan, feedback.instanceId, review),
	};
}

/** Recheck what was accepted, without opening or claiming a new offer. */
function acceptedDigest(
	config: WorkerConfig,
	claimKey: string,
	expectedAttemptId: string | undefined,
	source: DelegateSource,
	sourceAttempt?: string,
): string | undefined {
	const expected = { run_id: config.task_id, destination: { node_id: config.node_id, instance_id: config.instance_id, attempt_id: expectedAttemptId } };
	const edge = handoffClaimPath(config.session_dir, claimKey, handoffSourceScope(config, source.instanceId));
	if (pathEntryExists(edge)) {
		const claim = parseHandoffClaim(readRegularJsonNoSymlink<unknown>(edge, "delegate handoff claim"), { ...expected, source_instance_id: source.instanceId });
		if (!isLegacyClaim(claim) && claim.source.attempt_id === sourceAttempt) return claim.input_digest;
	}
	const join = handoffClaimPath(config.session_dir, claimKey);
	if (join !== edge && pathEntryExists(join)) {
		const claim = parseJoinHandoffClaim(readRegularJsonNoSymlink<unknown>(join, "delegate join claim"), expected);
		return claim.sources.find(item => item.instance_id === source.instanceId && item.attempt_id === sourceAttempt)?.input_digest;
	}
	return undefined;
}

function upstreamIndexEntryMatches(entry: UpstreamIndexEntry, expectedPath: string, digest: string, result: BootstrapResult): boolean {
	return entry.result_path === expectedPath
		&& entry.result_hash === digest
		&& entry.status === result.status
		&& entry.summary === result.summary
		&& canonicalJson(entry.outputs ?? null) === canonicalJson(result.outputs ?? null)
		&& canonicalJson(entry.artifacts ?? []) === canonicalJson(result.artifacts ?? [])
		&& canonicalJson(entry.verification ?? []) === canonicalJson(result.verification ?? []);
}

/** Called immediately before the exec gate, after dependency and ownership admission. */
export function materializeDelegateInputs(
	config: WorkerConfig,
	key: string,
	sources: readonly DelegateSource[],
	authoritativeBrief?: { taskId: string; text: string; digest: string },
): DelegateInputs {
	const taskInput = isManagedWorker(config)
		? requireManagedTaskInput(config, authoritativeBrief)
		: verifyStandaloneTaskInput(config);
	if (config.delegate_input_hash !== undefined && taskInput?.input_hash !== config.delegate_input_hash) {
		throw new Error("Delegate task input digest does not match the launch-pinned digest (input missing or changed)");
	}
	const upstreamIndex = readUpstreamIndex(config.session_dir, config.task_id);
	if (!upstreamIndex && config.delegate_input_hash !== undefined) throw new Error("Missing delegate upstream-index.json");
	const firstKey = attemptKey(config.review_plan, config.instance_id);
	const loop = reviewLoopFor(config.review_plan, config.instance_id);
	const artifactPaths = new Map<string, string[]>();
	const predecessors = sources.map(source => {
		const info = resolveSourceInfo(config, source.instanceId, source.attempt);
		const speakerId = source.speakerInstanceId ?? info?.readyInstanceId ?? source.instanceId;
		const speakerAttemptId = source.speakerAttemptId ?? info?.attemptId;
		const expect = speakerAttemptId
			? { ...sourceExpectation(config, source.instanceId, source.attempt), instance_id: speakerId, attempt_id: speakerAttemptId }
			: sourceExpectation(config, source.instanceId, source.attempt);
		const { identity, result } = parseCompletion(readRegularJsonNoSymlink<unknown>(source.path, "delegate predecessor result"), expect);
		const attemptId = identity?.attempt_id;
		const digest = resultHash(result);
		if (config.handoff_protocol) {
			const external = reviewLoopFor(config.review_plan, source.instanceId) !== loop;
			const claimed = acceptedDigest(config, key, config.attempt_id, source, attemptId)
				?? (key !== firstKey && external ? acceptedDigest(config, firstKey, firstKey, source, attemptId) : undefined);
			if (claimed !== digest) throw new Error(`Delegate handoff input digest mismatch for ${source.nodeId} (missing or changed accepted input)`);
		}
		const entries = upstreamIndex?.entries.filter(entry => entry.instance_id === speakerId && entry.attempt_id === attemptId) ?? [];
		if ((config.delegate_input_hash !== undefined || entries.length) && (entries.length !== 1 || !upstreamIndexEntryMatches(entries[0], source.path, digest, result))) {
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
	if (config.delegate_input_hash !== undefined && upstreamIndex) {
		const seen = new Set<string>();
		const matched = new Set(predecessors.map(p => `${p.speakerInstanceId ?? p.instanceId}\0${p.attemptId ?? ""}`));
		for (const entry of upstreamIndex.entries) {
			const entryKey = `${entry.instance_id}\0${entry.attempt_id}`;
			if (seen.has(entryKey)) {
				throw new Error(`Delegate upstream index contains duplicate entry for ${entry.node_id} (${entry.attempt_id})`);
			}
			seen.add(entryKey);
			if (matched.has(entryKey)) continue;
			const entryAttempt = attemptNumber(entry.attempt_id);
			const expectedPath = resultPath(config.session_dir, config.review_plan ? sourceKey(config, entry.instance_id, entryAttempt) : entry.instance_id);
			if (entry.result_path !== expectedPath) {
				throw new Error(`Delegate upstream index path mismatch for ${entry.node_id} (${entry.attempt_id})`);
			}
			const { result } = parseCompletion(
				readRegularJsonNoSymlink<unknown>(entry.result_path, "delegate upstream result"),
				sourceExpectation(config, entry.instance_id, entryAttempt),
			);
			if (!upstreamIndexEntryMatches(entry, expectedPath, resultHash(result), result)) {
				throw new Error(`Delegate upstream index digest or artifact metadata mismatch for ${entry.node_id} (${entry.attempt_id})`);
			}
		}
	}
	const artifactPathsFile = join(config.session_dir, `${key}.delegate-artifacts.json`);
	if (!publishExclusive(artifactPathsFile, JSON.stringify(Object.fromEntries(artifactPaths), null, 2) + "\n")) {
		throw new Error(`Delegate artifact path record already exists: ${artifactPathsFile}`);
	}
	return { taskInput, upstreamIndex, artifactPathsFile, predecessors };
}
