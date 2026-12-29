/** Durable records and pure helpers for agent succession (both review fallback and node failure). */
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalJson, sha256Text } from "./contracts.ts";
import type { HostNodeRef } from "./host-backend.ts";
import {
	atomicJson, assertNoSymlinkPath, errorMessage, isRecord, pathEntryExists,
	processAlive, processStartTime, parseWorkerReady, publishExclusive, readJson, readRegularJsonNoSymlink,
	readyPath, resultPath, dispositionPath, withSyncRunLock,
} from "./session-store.ts";

export const SUCCESSION_VERSION = 1;
export const BOUND_SUCCESSION_VERSION = 1;

export const SUCCESSION_PHASES = [
	"committed",
	"fencing_original",
	"launching",
	"admitted",
	"completed",
	"failed",
	"uncertain",
] as const;

export type SuccessionPhase = typeof SUCCESSION_PHASES[number];
export type SuccessionSourceKind = "review_fallback" | "node_failure";

const VALID_SUCCESSION_PHASES = new Set<SuccessionPhase>(SUCCESSION_PHASES);
const INSTANCE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** Whether a succession record reached a terminal outcome (`completed` or `failed`). `uncertain` fails closed and holds ownership. */
export const successionSettled = (phase: SuccessionPhase): boolean =>
	phase === "completed" || phase === "failed";

/** Deterministic instance ID for a node-failure successor attempt under the same node. */
export const successorInstanceForAttempt = (rootInstanceId: string, attempt: number): string =>
	`${rootInstanceId}-s${attempt}`;

/** Cooperation group key for checkout observation holds across a node's succession chain. */
export const successionCooperationGroup = (config: {
	task_id: string;
	instance_id: string;
	succession?: { root_instance_id: string };
	retain_hold_on_failure?: boolean;
}): string | undefined =>
	config.succession
		? `succession:${config.task_id}:${config.succession.root_instance_id}`
		: config.retain_hold_on_failure
			? `succession:${config.task_id}:${config.instance_id}`
			: undefined;

export const successionCooperationGroupForRoot = (runId: string, rootInstanceId: string): string =>
	`succession:${runId}:${rootInstanceId}`;

export function parseSuccessionCooperationGroup(group: string): { run_id: string; root_instance_id: string } | undefined {
	if (!group.startsWith("succession:")) return undefined;
	const rest = group.slice("succession:".length);
	const sep = rest.indexOf(":");
	if (sep <= 0 || sep === rest.length - 1) return undefined;
	const run_id = rest.slice(0, sep);
	const root_instance_id = rest.slice(sep + 1);
	if (!run_id || !INSTANCE_ID_PATTERN.test(root_instance_id) || root_instance_id.includes("..")) return undefined;
	return { run_id, root_instance_id };
}

/** Durable record of one node-failure succession step. Serves as the authoritative source of its offer (no reviewer required). */
export interface SuccessionRecord {
	version: typeof SUCCESSION_VERSION;
	kind: "node_failure";
	run_id: string;
	node_id: string;
	root_instance_id: string;
	sequence: number;
	predecessor_instance_id: string;
	predecessor_attempt_id: string;
	predecessor_persona: string;
	successor_instance_id: string;
	successor_attempt_id: string;
	successor_persona: string;
	successor_model?: string;
	/** Set when this succession is covered by an already-reserved review-loop revision (`<reviewer>.<rev>.revision.json`). */
	review_revision?: number;
	trigger_reason: string;
	input_digest: string;
	phase: SuccessionPhase;
	handoff_id: string;
	committed_at: string;
	updated_at: string;
	host_ref?: HostNodeRef;
	tab_id?: string;
	pane_id?: string;
	terminal_id?: string;
	error?: string;
	/** Set only by verified cleanup after releasing any checkout hold for an uncertain succession. */
	checkout_hold_settled?: boolean;
}

/** Bound launch specification captured before launching a node-failure successor (no live substitution). */
export interface BoundSuccessionSpec {
	version: typeof BOUND_SUCCESSION_VERSION;
	run_id: string;
	token: string;
	node_id: string;
	root_instance_id: string;
	sequence: number;
	predecessor_instance_id: string;
	predecessor_attempt_id: string;
	successor_instance_id: string;
	successor_attempt_id: string;
	persona_name: string;
	persona_file: string;
	persona_source?: string;
	persona_content_sha256: string;
	system_prompt: string;
	system_prompt_sha256: string;
	model: string;
	thinking?: string;
	tools: string[];
	extensions: string[];
	allowed_skills?: string[];
	inherit_extensions: boolean;
	inherit_mcp: boolean;
	inherit_skills: boolean;
	context_files: boolean;
	coms_extension: string;
}

/** Canonical offer-source payload whose digest binds a node-failure succession offer to its committed record. */
export function successionOfferPayload(record: Pick<
	SuccessionRecord,
	| "run_id"
	| "node_id"
	| "root_instance_id"
	| "sequence"
	| "predecessor_instance_id"
	| "predecessor_attempt_id"
	| "successor_instance_id"
	| "successor_attempt_id"
	| "successor_persona"
	| "successor_model"
	| "review_revision"
	| "trigger_reason"
>) {
	return {
		kind: "node_failure" as const,
		run_id: record.run_id,
		node_id: record.node_id,
		root_instance_id: record.root_instance_id,
		sequence: record.sequence,
		predecessor_instance_id: record.predecessor_instance_id,
		predecessor_attempt_id: record.predecessor_attempt_id,
		successor_instance_id: record.successor_instance_id,
		successor_attempt_id: record.successor_attempt_id,
		successor_persona: record.successor_persona,
		...(record.successor_model !== undefined ? { successor_model: record.successor_model } : {}),
		...(record.review_revision !== undefined ? { review_revision: record.review_revision } : {}),
		trigger_reason: record.trigger_reason,
	};
}

export const successionOfferDigest = (record: Parameters<typeof successionOfferPayload>[0]): string =>
	sha256Text(canonicalJson(successionOfferPayload(record)));

export const successionRecordPath = (dir: string, rootInstanceId: string, sequence: number): string =>
	join(dir, `${rootInstanceId}.${sequence}.succession.json`);

export const successionSpecPath = (dir: string, successorInstanceId: string): string =>
	join(dir, `${successorInstanceId}.succession-spec.json`);

const successionLockPath = (dir: string, rootInstanceId: string): string =>
	join(dir, `${rootInstanceId}.succession`);

const SUCCESSION_FILE_RE = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\.([1-9]\d*)\.succession\.json$/;

export const launchOwnerPath = (dir: string, rootInstanceId: string): string =>
	join(dir, `${rootInstanceId}.launch-owner.json`);

export function writeLaunchOwner(dir: string, rootInstanceId: string): void {
	const start_time = processStartTime(process.pid);
	atomicJson(launchOwnerPath(dir, rootInstanceId), {
		pid: process.pid,
		...(start_time !== undefined ? { start_time } : {}),
		updated_at: Date.now(),
	});
}

export function clearLaunchOwner(dir: string, rootInstanceId: string): void {
	try { rmSync(launchOwnerPath(dir, rootInstanceId), { force: true }); } catch { /* best effort */ }
}

export function isLaunchOwnerAlive(dir: string, rootInstanceId: string): boolean {
	const path = launchOwnerPath(dir, rootInstanceId);
	if (!existsSync(path)) return false;
	try {
		const raw = readJson<{ pid?: unknown; start_time?: unknown }>(path);
		if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return false;
		return processAlive({ pid: raw.pid, start_time: typeof raw.start_time === "string" ? raw.start_time : undefined });
	} catch {
		return false;
	}
}

/** Detect a succession left mid-transition by a dead dispatcher without starting a second writer. */
export function interruptedSuccessionReason(
	dir: string,
	successorInstanceId: string,
	phase: SuccessionPhase,
	runLockHeld: boolean,
	claimExists: boolean,
	labels: { prevLabel: string; targetLabel: string } = {
		prevLabel: "previous agent",
		targetLabel: "successor",
	},
): string | undefined {
	if (runLockHeld) return undefined;
	if (phase === "fencing_original") {
		return `Dispatcher was interrupted while fencing ${labels.prevLabel}; escalation left uncertain without starting a second writer`;
	}
	if (phase === "launching" && !existsSync(readyPath(dir, successorInstanceId)) && !claimExists) {
		return `Dispatcher was interrupted during ${labels.targetLabel} launch before readiness was confirmed; escalation left uncertain without starting a second writer`;
	}
	return undefined;
}

/** Shared contradiction check for any unsettled succession's offer/claim evidence. */
export function contradictoryOfferClaimReason(params: {
	phase: SuccessionPhase;
	handoffId: string;
	offerPath: string;
	claimPath: string;
	parseOffer: (raw: unknown) => { handoff_id: string; input_digest: string };
	parseClaim: (raw: unknown) => { handoff_id?: string; input_digest?: string; legacy?: boolean };
	labelPrefix: string;
	noun: string;
}): string | undefined {
	if (successionSettled(params.phase)) return undefined;
	const read = <T>(path: string, parse: (raw: unknown) => T): { value?: T; reason?: string } => {
		if (!existsSync(path)) return {};
		try {
			return { value: parse(readJson<unknown>(path)) };
		} catch (error) {
			return { reason: errorMessage(error) };
		}
	};
	const offer = read(params.offerPath, params.parseOffer);
	const claim = read(params.claimPath, params.parseClaim);
	const tail = "admission is contradictory or uncertain, nothing is replayed and ownership stays held";
	if (offer.reason) return `${params.labelPrefix} offer record is invalid (${offer.reason}); ${tail}`;
	if (claim.reason) return `${params.labelPrefix} acceptance record is invalid (${claim.reason}); ${tail}`;
	if (offer.value && offer.value.handoff_id !== params.handoffId) {
		return `${params.labelPrefix} offer is for handoff ${offer.value.handoff_id} but the ${params.noun} committed ${params.handoffId}; ${tail}`;
	}
	if (claim.value) {
		if (claim.value.legacy) {
			return `${params.labelPrefix} acceptance is a legacy receipt that cannot name handoff ${params.handoffId}; ${tail}`;
		}
		if (claim.value.handoff_id !== params.handoffId) {
			return `${params.labelPrefix} acceptance is for handoff ${claim.value.handoff_id} but the ${params.noun} committed ${params.handoffId}; ${tail}`;
		}
		if (offer.value && claim.value.input_digest !== offer.value.input_digest) {
			return `${params.labelPrefix} acceptance input digest differs from the offered input; ${tail}`;
		}
	}
	return undefined;
}

function validInstanceId(value: unknown): value is string {
	return typeof value === "string" && INSTANCE_ID_PATTERN.test(value) && !value.includes("..");
}

function validNonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function parseSuccessionRecord(raw: unknown, expectedRunId?: string, expectedRootInstanceId?: string, expectedSequence?: number): SuccessionRecord {
	if (!isRecord(raw) || raw.version !== SUCCESSION_VERSION || raw.kind !== "node_failure") {
		throw new Error("Invalid or unsupported succession record");
	}
	if (!validNonEmpty(raw.run_id) || (expectedRunId !== undefined && raw.run_id !== expectedRunId)) {
		throw new Error("Succession record run_id mismatch");
	}
	if (!validNonEmpty(raw.node_id)) throw new Error("Succession record missing node_id");
	if (!validInstanceId(raw.root_instance_id) || (expectedRootInstanceId !== undefined && raw.root_instance_id !== expectedRootInstanceId)) {
		throw new Error("Succession record root_instance_id mismatch");
	}
	if (typeof raw.sequence !== "number" || !Number.isSafeInteger(raw.sequence) || raw.sequence < 1 ||
		(expectedSequence !== undefined && raw.sequence !== expectedSequence)) {
		throw new Error("Succession record sequence mismatch");
	}
	if (!validInstanceId(raw.predecessor_instance_id) || !validNonEmpty(raw.predecessor_attempt_id) || !validNonEmpty(raw.predecessor_persona)) {
		throw new Error("Succession record invalid predecessor identity");
	}
	if (!validInstanceId(raw.successor_instance_id) || !validNonEmpty(raw.successor_attempt_id) || !validNonEmpty(raw.successor_persona)) {
		throw new Error("Succession record invalid successor identity");
	}
	if (raw.predecessor_instance_id === raw.successor_instance_id) {
		throw new Error("Succession record successor must have a distinct instance_id");
	}
	if (raw.successor_model !== undefined && !validNonEmpty(raw.successor_model)) {
		throw new Error("Succession record invalid successor_model");
	}
	if (raw.review_revision !== undefined && (typeof raw.review_revision !== "number" || !Number.isSafeInteger(raw.review_revision) || raw.review_revision < 2)) {
		throw new Error("Succession record invalid review_revision");
	}
	if (!validNonEmpty(raw.trigger_reason)) throw new Error("Succession record missing trigger_reason");
	if (typeof raw.input_digest !== "string" || !/^[0-9a-f]{64}$/.test(raw.input_digest)) {
		throw new Error("Succession record invalid input_digest");
	}
	if (typeof raw.phase !== "string" || !VALID_SUCCESSION_PHASES.has(raw.phase as SuccessionPhase)) {
		throw new Error("Succession record invalid phase");
	}
	if (!validNonEmpty(raw.handoff_id) || !validNonEmpty(raw.committed_at) || !validNonEmpty(raw.updated_at)) {
		throw new Error("Succession record missing handoff or timestamp fields");
	}
	if (raw.checkout_hold_settled !== undefined && typeof raw.checkout_hold_settled !== "boolean") {
		throw new Error("Succession record invalid checkout_hold_settled");
	}
	const record = raw as unknown as SuccessionRecord;
	const expectedDigest = successionOfferDigest(record);
	if (record.input_digest !== expectedDigest) {
		throw new Error("Succession record input_digest does not match canonical payload");
	}
	return record;
}

export function readNodeSuccession(dir: string, runId: string, rootInstanceId: string, sequence: number): SuccessionRecord | undefined {
	const path = successionRecordPath(dir, rootInstanceId, sequence);
	if (!pathEntryExists(path)) return undefined;
	try {
		const raw = readRegularJsonNoSymlink<unknown>(path, "succession record");
		return parseSuccessionRecord(raw, runId, rootInstanceId, sequence);
	} catch (error) {
		throw new Error(`Invalid or unsupported succession record (${basename(path)}): ${errorMessage(error)}`);
	}
}

/** Read all node-failure succession records in a session dir (optionally filtered to one root instance), ordered by sequence. */
export function readNodeSuccessions(dir: string, runId: string, rootInstanceId?: string): SuccessionRecord[] {
	if (!existsSync(dir)) return [];
	const entries = readdirSync(dir);
	const matched: Array<{ root: string; seq: number; name: string }> = [];
	for (const name of entries) {
		const m = SUCCESSION_FILE_RE.exec(name);
		if (!m) continue;
		const root = m[1]!;
		const seq = Number(m[2]!);
		if (rootInstanceId !== undefined && root !== rootInstanceId) continue;
		matched.push({ root, seq, name });
	}
	matched.sort((a, b) => a.root === b.root ? a.seq - b.seq : a.root.localeCompare(b.root));
	const records: SuccessionRecord[] = [];
	for (const entry of matched) {
		const path = join(dir, entry.name);
		try {
			const raw = readRegularJsonNoSymlink<unknown>(path, "succession record");
			records.push(parseSuccessionRecord(raw, runId, entry.root, entry.seq));
		} catch (error) {
			throw new Error(`Invalid or unsupported succession record (${entry.name}): ${errorMessage(error)}`);
		}
	}
	// Verify sequence contiguity per root instance and unique instance identities in each chain.
	const byRoot = new Map<string, SuccessionRecord[]>();
	for (const rec of records) {
		const list = byRoot.get(rec.root_instance_id) ?? [];
		list.push(rec);
		byRoot.set(rec.root_instance_id, list);
	}
	for (const [root, list] of byRoot) {
		const seenInstances = new Set<string>([root]);
		for (let i = 0; i < list.length; i++) {
			const rec = list[i]!;
			if (rec.sequence !== i + 1) {
				throw new Error(`Noncontiguous succession sequence for ${root}: expected ${i + 1}, got ${rec.sequence}`);
			}
			if (i === 0 && rec.predecessor_instance_id !== root) {
				throw new Error(`First succession record for ${root} must replace ${root}, got ${rec.predecessor_instance_id}`);
			}
			if (i > 0 && rec.predecessor_instance_id !== list[i - 1]!.successor_instance_id) {
				throw new Error(`Broken succession chain for ${root} at sequence ${rec.sequence}: expected predecessor ${list[i - 1]!.successor_instance_id}, got ${rec.predecessor_instance_id}`);
			}
			if (seenInstances.has(rec.successor_instance_id)) {
				throw new Error(`Duplicate successor instance_id ${rec.successor_instance_id} in succession chain for ${root}`);
			}
			seenInstances.add(rec.successor_instance_id);
		}
	}
	return records;
}

export function latestNodeSuccession(dir: string, runId: string, rootInstanceId: string): SuccessionRecord | undefined {
	const list = readNodeSuccessions(dir, runId, rootInstanceId);
	return list.length ? list[list.length - 1] : undefined;
}

/** Return unique root_instance_ids that have any node-failure succession file in `dir`. */
export function successionRootInstances(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const roots = new Set<string>();
	for (const name of readdirSync(dir)) {
		const m = SUCCESSION_FILE_RE.exec(name);
		if (m) roots.add(m[1]!);
	}
	return [...roots].sort();
}

/** Read and validate a bound node-failure succession spec against the committed succession record. */
export function readBoundSuccessionSpec(
	dir: string,
	record: SuccessionRecord,
	token: string,
): BoundSuccessionSpec {
	const file = successionSpecPath(dir, record.successor_instance_id);
	assertNoSymlinkPath(file);
	const raw = readRegularJsonNoSymlink<unknown>(file, "bound succession specification");
	if (!isRecord(raw) || raw.version !== BOUND_SUCCESSION_VERSION ||
		raw.run_id !== record.run_id || raw.token !== token ||
		raw.node_id !== record.node_id ||
		raw.root_instance_id !== record.root_instance_id ||
		raw.sequence !== record.sequence ||
		raw.predecessor_instance_id !== record.predecessor_instance_id ||
		raw.predecessor_attempt_id !== record.predecessor_attempt_id ||
		raw.successor_instance_id !== record.successor_instance_id ||
		raw.successor_attempt_id !== record.successor_attempt_id ||
		raw.persona_name !== record.successor_persona ||
		(record.successor_model !== undefined && raw.model !== record.successor_model) ||
		typeof raw.persona_file !== "string" || !raw.persona_file ||
		typeof raw.persona_content_sha256 !== "string" || !raw.persona_content_sha256 ||
		typeof raw.system_prompt !== "string" ||
		typeof raw.system_prompt_sha256 !== "string" ||
		typeof raw.model !== "string" || !raw.model ||
		typeof raw.coms_extension !== "string" || !raw.coms_extension ||
		!Array.isArray(raw.tools) || !Array.isArray(raw.extensions) ||
		typeof raw.inherit_extensions !== "boolean" || typeof raw.inherit_mcp !== "boolean" ||
		typeof raw.inherit_skills !== "boolean" || typeof raw.context_files !== "boolean") {
		throw new Error(`Bound succession specification for ${record.successor_instance_id} is invalid or conflicts with the committed succession record`);
	}
	if (sha256Text(raw.system_prompt) !== raw.system_prompt_sha256) {
		throw new Error(`Bound succession specification system prompt digest mismatch for ${record.successor_instance_id}`);
	}
	return raw as unknown as BoundSuccessionSpec;
}

/** Write a bound node-failure succession spec to disk. */
export function writeBoundSuccessionSpec(dir: string, spec: BoundSuccessionSpec, durable = false): string {
	const path = successionSpecPath(dir, spec.successor_instance_id);
	atomicJson(path, spec, durable);
	return path;
}

/** Compute the canonical succession handoff ID matching handoff.ts `handoffId`. */
export function computeSuccessionHandoffId(parts: {
	run_id: string;
	source_attempt_id: string;
	destination_node_id: string;
	destination_attempt_id: string;
	input_digest: string;
}): string {
	return `h-${sha256Text(canonicalJson(parts)).slice(0, 32)}`;
}

/**
 * Atomically commit a node-failure succession record under the node's succession lock.
 * Fails closed if the prior succession in the chain is active/uncertain, if sequence is noncontiguous,
 * or if a conflicting record already exists at the same sequence.
 */
export function commitNodeSuccession(params: {
	dir: string;
	run_id: string;
	node_id: string;
	root_instance_id: string;
	sequence: number;
	predecessor_instance_id: string;
	predecessor_attempt_id: string;
	predecessor_persona: string;
	successor_instance_id: string;
	successor_attempt_id: string;
	successor_persona: string;
	successor_model?: string;
	review_revision?: number;
	trigger_reason: string;
	durable?: boolean;
}): SuccessionRecord {
	if (!Number.isSafeInteger(params.sequence) || params.sequence < 1) {
		throw new Error(`Invalid succession sequence ${params.sequence}`);
	}
	if (params.predecessor_instance_id === params.successor_instance_id) {
		throw new Error(`Successor instance_id must differ from predecessor ${params.predecessor_instance_id}`);
	}
	return withSyncRunLock(successionLockPath(params.dir, params.root_instance_id), () => {
		const chain = readNodeSuccessions(params.dir, params.run_id, params.root_instance_id);
		const existingAtSeq = chain.find(r => r.sequence === params.sequence);
		const digest = successionOfferDigest(params);
		const hid = computeSuccessionHandoffId({
			run_id: params.run_id,
			source_attempt_id: params.predecessor_attempt_id,
			destination_node_id: params.node_id,
			destination_attempt_id: params.successor_attempt_id,
			input_digest: digest,
		});
		if (existingAtSeq) {
			if (existingAtSeq.handoff_id === hid && existingAtSeq.input_digest === digest &&
				existingAtSeq.successor_instance_id === params.successor_instance_id &&
				existingAtSeq.successor_persona === params.successor_persona &&
				existingAtSeq.successor_model === params.successor_model &&
				existingAtSeq.review_revision === params.review_revision) {
				return existingAtSeq;
			}
			throw new Error(`Conflicting succession record for ${params.root_instance_id} sequence ${params.sequence}`);
		}
		if (chain.length + 1 !== params.sequence) {
			throw new Error(`Cannot commit succession sequence ${params.sequence} for ${params.root_instance_id}; expected ${chain.length + 1}`);
		}
		if (params.sequence === 1) {
			if (params.predecessor_instance_id !== params.root_instance_id) {
				throw new Error(`First succession for ${params.root_instance_id} must replace ${params.root_instance_id}`);
			}
		} else {
			const prev = chain[chain.length - 1]!;
			if (prev.phase !== "failed") {
				throw new Error(`Cannot chain succession after phase ${prev.phase} for ${prev.successor_instance_id}`);
			}
			if (params.predecessor_instance_id !== prev.successor_instance_id) {
				throw new Error(`Succession sequence ${params.sequence} must replace ${prev.successor_instance_id}, got ${params.predecessor_instance_id}`);
			}
			const usedInstances = new Set<string>([params.root_instance_id, ...chain.map(r => r.successor_instance_id)]);
			if (usedInstances.has(params.successor_instance_id)) {
				throw new Error(`Duplicate successor instance_id ${params.successor_instance_id} in succession chain for ${params.root_instance_id}`);
			}
		}
		const now = new Date().toISOString();
		const record: SuccessionRecord = {
			version: SUCCESSION_VERSION,
			kind: "node_failure",
			run_id: params.run_id,
			node_id: params.node_id,
			root_instance_id: params.root_instance_id,
			sequence: params.sequence,
			predecessor_instance_id: params.predecessor_instance_id,
			predecessor_attempt_id: params.predecessor_attempt_id,
			predecessor_persona: params.predecessor_persona,
			successor_instance_id: params.successor_instance_id,
			successor_attempt_id: params.successor_attempt_id,
			successor_persona: params.successor_persona,
			...(params.successor_model !== undefined ? { successor_model: params.successor_model } : {}),
			...(params.review_revision !== undefined ? { review_revision: params.review_revision } : {}),
			trigger_reason: params.trigger_reason,
			input_digest: digest,
			phase: "committed",
			handoff_id: hid,
			committed_at: now,
			updated_at: now,
		};
		publishExclusive(successionRecordPath(params.dir, params.root_instance_id, params.sequence), JSON.stringify(record, null, 2) + "\n", params.durable);
		return record;
	});
}

const ALLOWED_SUCCESSION_TRANSITIONS: Record<SuccessionPhase, ReadonlySet<SuccessionPhase>> = {
	committed: new Set(["committed", "fencing_original", "admitted", "failed", "uncertain"]),
	fencing_original: new Set(["committed", "fencing_original", "launching", "failed", "uncertain"]),
	launching: new Set(["launching", "admitted", "failed", "uncertain"]),
	admitted: new Set(["admitted", "completed", "failed", "uncertain"]),
	completed: new Set(["completed"]),
	failed: new Set(["failed", "uncertain"]),
	uncertain: new Set(["uncertain"]),
};

export class SuccessionTransitionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SuccessionTransitionError";
	}
}

/** Update an existing committed node-failure succession record's phase, Host handles, or error under the node's succession lock. */
export function updateNodeSuccession(
	dir: string,
	runId: string,
	rootInstanceId: string,
	sequence: number,
	updater: (current: SuccessionRecord) => Partial<SuccessionRecord>,
): SuccessionRecord {
	return withSyncRunLock(successionLockPath(dir, rootInstanceId), () => {
		const current = readNodeSuccession(dir, runId, rootInstanceId, sequence);
		if (!current) throw new Error(`Missing succession record for ${rootInstanceId} sequence ${sequence}`);
		const patch = updater(current);
		if (patch.phase !== undefined && !ALLOWED_SUCCESSION_TRANSITIONS[current.phase].has(patch.phase)) {
			throw new SuccessionTransitionError(`Cannot transition succession ${rootInstanceId} sequence ${sequence} from ${current.phase} to ${patch.phase}`);
		}
		const next: SuccessionRecord = {
			...current,
			...patch,
			version: SUCCESSION_VERSION,
			kind: "node_failure",
			run_id: current.run_id,
			node_id: current.node_id,
			root_instance_id: current.root_instance_id,
			sequence: current.sequence,
			predecessor_instance_id: current.predecessor_instance_id,
			predecessor_attempt_id: current.predecessor_attempt_id,
			predecessor_persona: current.predecessor_persona,
			successor_instance_id: current.successor_instance_id,
			successor_attempt_id: current.successor_attempt_id,
			successor_persona: current.successor_persona,
			trigger_reason: current.trigger_reason,
			input_digest: current.input_digest,
			handoff_id: current.handoff_id,
			committed_at: current.committed_at,
			updated_at: new Date().toISOString(),
		};
		atomicJson(successionRecordPath(dir, rootInstanceId, sequence), next);
		return next;
	});
}

/** Key used for a node-failure succession attempt's result/disposition files. */
export const successionOutcomeKey = (record: Pick<SuccessionRecord, "successor_instance_id" | "successor_attempt_id">, hasReviewPlan: boolean): string =>
	hasReviewPlan ? record.successor_attempt_id : record.successor_instance_id;

/** Check whether a succession cooperation group has durably settled (so its checkout hold may be released). */
export function successionGroupSettled(dir: string, runId: string, rootInstanceId: string, hasReviewPlan: boolean): boolean {
	try {
		const chain = readNodeSuccessions(dir, runId, rootInstanceId);
		if (chain.some(r => r.phase === "uncertain")) return false;
		const ladderFinalFile = join(dir, `${rootInstanceId}.ladder-final.json`);
		if (existsSync(ladderFinalFile)) return true;
		if (chain.length === 0) return true;
		const latest = chain[chain.length - 1]!;
		if (latest.phase !== "completed") return false;
		const key = successionOutcomeKey(latest, hasReviewPlan);
		return existsSync(resultPath(dir, key)) || existsSync(dispositionPath(dir, key));
	} catch {
		return false;
	}
}

/** Check whether a successor agent's ready file shows it exited without recording an outcome. */
export function successorExitedWithoutOutcome(dir: string, instanceId: string, outcomeKey: string): boolean {
	if (existsSync(resultPath(dir, outcomeKey)) || existsSync(dispositionPath(dir, outcomeKey))) return false;
	const rdyFile = readyPath(dir, instanceId);
	if (!existsSync(rdyFile)) return false;
	try {
		return !processAlive(parseWorkerReady(readJson<unknown>(rdyFile)));
	} catch {
		return true;
	}
}
