/** Cooperative physical-checkout admission for Attempt observation windows. */
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import {
	atomicJson, commandProcessGroupPath, delay, parseCompletion, parseWorkerConfig, pathEntryExists, processAlive, processGroupAlive, processStartTime, readJson, readRegularJsonNoSymlink, resultPath, withSyncRunLock, type WorkerConfig,
} from "./session-store.ts";
import { readFinalization, reviewLoopFor } from "./review-loop.ts";
import { parseSuccessionCooperationGroup, readNodeSuccessions, successionCooperationGroup, successionCooperationGroupForRoot, successionGroupSettled } from "./succession-store.ts";
import { ladderFinalPath } from "./ladder-state.ts";
import { evaluateOwnershipDependencies } from "./ownership.ts";
import { inspectFactoryReleaseState } from "./factory-evidence.ts";
import type { WriteScopeMode } from "./write-scope.ts";

export type CheckoutObservationMode = "shared" | "exclusive";
const UNCERTAIN_WRITER_OVERLAP_REASON = "An uncertain writer may still be active on this checkout";

export interface CheckoutObservationRequest {
	projectCwd: string;
	sessionDir?: string;
	runId: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	mode: CheckoutObservationMode;
	/** Stable across the members of a Risk-lane loop; retains its guard until finalization. */
	cooperationGroup?: string;
	hasLaneBaseline?: boolean;
	ready?: () => boolean;
	/** Reports a live registry conflict for progress/diagnostics; undefined clears the wait marker. */
	onWait?: (diagnostic: string | undefined) => void;
	/** Called synchronously when the checkout observation lease is acquired and committed; replaces the final onWait(undefined) call, so callers must clear their own wait marker. */
	onAdmitted?: () => void;
	/** Optional bounded-wait override; omitted in production so admission waits indefinitely until released or cancelled. */
	waitMs?: number;
	signal?: AbortSignal;
	/** Alternate local registry root for isolated coordination-seam tests. */
	registryDirectory?: string;
}

interface CheckoutLeaseRecord {
	version: 1;
	id: string;
	checkout: string;
	run_id: string;
	node_id: string;
	instance_id: string;
	attempt_id: string;
	mode: CheckoutObservationMode;
	cooperation_group?: string;
	continuity_lost?: boolean;
	parked?: boolean;
	interference_detected?: boolean;
	interference_reason?: string;
	session_dir?: string;
	pid?: number;
	start_time?: string;
	process_group_id?: number;
	process_group_start_time?: string;
	writer_may_survive?: boolean;
	/** True when a succession hold was placed for an agent that never wrote a readiness file (distinguished from unreadable evidence). */
	never_ready?: boolean;
	/** True when a restarted command/delegate found an unusable .pgid.json with no prior process-group lease. */
	unusable_pgid?: boolean;
}

export interface CheckoutObservationLease {
	readonly id: string;
	/** Confirms this lease still exists and remains valid in the shared admission record. */
	valid(): boolean;
	/** Returns why a snapshot comparison cannot be attributed to this Attempt. */
	observationError(): string | undefined;
	/** Ends the Attempt window, retaining only the cumulative Risk-lane guard. */
	park(): void;
	/** Associates a command process group so a surviving writer keeps the checkout blocked. */
	trackProcessGroup(processGroupId: number, startTime?: string): void;
	/** Leaves a fail-closed hold which is reaped only after explicit settlement or process exit. */
	keepForSurvivingWriter(): void;
	/** Releases every lease in this Risk-lane loop after its durable finalization. */
	releaseGroup(): void;
	release(): void;
}

function validRecord(raw: unknown): raw is CheckoutLeaseRecord {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const record = raw as Record<string, unknown>;
	return record.version === 1 && typeof record.id === "string" && typeof record.checkout === "string" &&
		typeof record.run_id === "string" && typeof record.node_id === "string" && typeof record.instance_id === "string" &&
		typeof record.attempt_id === "string" && (record.mode === "shared" || record.mode === "exclusive") &&
		(record.cooperation_group === undefined || typeof record.cooperation_group === "string") &&
		(record.continuity_lost === undefined || typeof record.continuity_lost === "boolean") &&
		(record.parked === undefined || typeof record.parked === "boolean") &&
		(record.interference_detected === undefined || typeof record.interference_detected === "boolean") &&
		(record.interference_reason === undefined || typeof record.interference_reason === "string") &&
		(record.session_dir === undefined || typeof record.session_dir === "string") &&
		(record.pid === undefined || (typeof record.pid === "number" && Number.isInteger(record.pid))) &&
		(record.start_time === undefined || typeof record.start_time === "string") &&
		(record.process_group_id === undefined || (typeof record.process_group_id === "number" && Number.isInteger(record.process_group_id))) &&
		(record.process_group_start_time === undefined || typeof record.process_group_start_time === "string") &&
		(record.writer_may_survive === undefined || typeof record.writer_may_survive === "boolean") &&
		(record.never_ready === undefined || typeof record.never_ready === "boolean") &&
		(record.unusable_pgid === undefined || typeof record.unusable_pgid === "boolean");
}

function checkoutIdentity(projectCwd: string): string {
	const realCheckout = realpathSync(resolve(projectCwd));
	const info = statSync(realCheckout, { bigint: true });
	if (!info.isDirectory()) throw new Error(`Checkout observation requires a directory: ${realCheckout}`);
	return createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex");
}

function registryPath(checkout: string, directory?: string): string {
	const configuredDirectory = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	return join(directory ?? configuredDirectory ?? join(homedir(), ".pi", "agent", "bootstrap-checkout-observation"), `${checkout}.json`);
}

function readLeases(path: string): CheckoutLeaseRecord[] {
	if (!pathEntryExists(path)) return [];
	const raw = readRegularJsonNoSymlink<unknown>(path, "checkout observation registry");
	if (!Array.isArray(raw) || !raw.every(validRecord)) throw new Error(`Unusable checkout observation record: ${path}`);
	return raw;
}

function processGroupIsAlive(record: CheckoutLeaseRecord): boolean {
	if (record.process_group_id === undefined) return false;
	try { return processGroupAlive(record.process_group_id, record.process_group_start_time); }
	catch { return true; }
}

function ownerIsAlive(record: CheckoutLeaseRecord): boolean {
	if (record.pid === undefined) return false;
	try { return processAlive({ pid: record.pid, ...(record.start_time ? { start_time: record.start_time } : {}) }); }
	catch { return true; }
}

function writerMayBeActive(record: CheckoutLeaseRecord): boolean {
	return processGroupIsAlive(record) || (!record.parked && ownerIsAlive(record)) ||
		(record.writer_may_survive === true && record.process_group_id === undefined);
}

function leaseConfig(record: CheckoutLeaseRecord): WorkerConfig | undefined {
	if (!record.session_dir) return;
	const cfg = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(join(record.session_dir, `${record.instance_id}.config.json`), "checkout observation worker config"));
	if (cfg.task_id === record.run_id && cfg.instance_id === record.instance_id && cfg.node_id === record.node_id && cfg.session_dir === record.session_dir) return cfg;
}

function noProcessIdHoldSettled(record: CheckoutLeaseRecord, sessionDir: string, verifiedClosed: boolean): boolean {
	if (!verifiedClosed) return false;
	if (record.never_ready === true) return true;
	if (record.unusable_pgid === true) {
		return !pathEntryExists(commandProcessGroupPath(sessionDir, record.attempt_id)) &&
			!pathEntryExists(commandProcessGroupPath(sessionDir, record.instance_id));
	}
	return false;
}

export const FACTORY_TERMINALS_CLOSED_FILE = "factory-terminals-closed.json";

interface FactoryTerminalsClosedRecord {
	version: 1;
	run_id: string;
	token: string;
	verified_at: string;
	instance_ids: string[];
}

export function recordFactoryTerminalsClosed(params: {
	sessionDir: string;
	runId: string;
	token: string;
	instanceIds: ReadonlyArray<string>;
	verifiedAt?: string;
}): void {
	const record: FactoryTerminalsClosedRecord = {
		version: 1,
		run_id: params.runId,
		token: params.token,
		verified_at: params.verifiedAt ?? new Date().toISOString(),
		instance_ids: [...new Set(params.instanceIds)],
	};
	atomicJson(join(params.sessionDir, FACTORY_TERMINALS_CLOSED_FILE), record, true);
}

/** True when the recorded `.ready.json` for `instanceId` is absent or refers to an exited process. Returns false when alive or unreadable. */
export function readyProcessStopped(sessionDir: string, instanceId: string): boolean {
	const rdyFile = join(sessionDir, `${instanceId}.ready.json`);
	if (!pathEntryExists(rdyFile)) return true;
	try {
		const ready = readRegularJsonNoSymlink<{ pid?: unknown; start_time?: unknown }>(rdyFile, "checkout observation worker ready");
		if (typeof ready.pid !== "number" || !Number.isInteger(ready.pid)) return false;
		return !processAlive({ pid: ready.pid, ...(typeof ready.start_time === "string" ? { start_time: ready.start_time } : {}) });
	} catch {
		return false;
	}
}

function factoryAllTerminalsVerifiedClosed(record: CheckoutLeaseRecord, cfg: WorkerConfig): boolean {
	try {
		const markerPath = join(cfg.session_dir, FACTORY_TERMINALS_CLOSED_FILE);
		if (!pathEntryExists(markerPath)) return false;
		const marker = readRegularJsonNoSymlink<unknown>(markerPath, "factory terminals closed marker");
		if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
		const m = marker as Record<string, unknown>;
		if (m.version !== 1 || m.run_id !== cfg.task_id || m.token !== cfg.token ||
			typeof m.verified_at !== "string" || !Array.isArray(m.instance_ids) ||
			!m.instance_ids.every(id => typeof id === "string")) {
			return false;
		}
		const closedSet = new Set(m.instance_ids as string[]);
		const manifestPath = join(cfg.session_dir, "manifest.json");
		if (!pathEntryExists(manifestPath)) return false;
		const manifest = readRegularJsonNoSymlink<{
			task_id?: unknown;
			token?: unknown;
			session_dir_removed?: unknown;
			pane_manifest?: Array<{ instance_id?: unknown; status?: unknown }>;
			review_plan?: { loops?: Array<{ fallback?: { instance_id?: unknown } }> };
		}>(manifestPath, "checkout observation run manifest");
		if (manifest.task_id !== cfg.task_id || manifest.token !== cfg.token || manifest.session_dir_removed === true) return false;
		if (!Array.isArray(manifest.pane_manifest) || manifest.pane_manifest.length === 0) return false;
		if (!manifest.pane_manifest.every(entry => entry.status === "closed" || entry.status === "planned")) return false;
		const instanceIds = new Set<string>([record.instance_id]);
		for (const entry of manifest.pane_manifest) {
			if (typeof entry.instance_id === "string") instanceIds.add(entry.instance_id);
		}
		for (const loop of manifest.review_plan?.loops ?? []) {
			if (typeof loop.fallback?.instance_id === "string") instanceIds.add(loop.fallback.instance_id);
		}
		for (const succ of readNodeSuccessions(cfg.session_dir, cfg.task_id)) {
			instanceIds.add(succ.predecessor_instance_id);
			instanceIds.add(succ.successor_instance_id);
		}
		for (const instanceId of instanceIds) {
			if (!closedSet.has(instanceId)) return false;
			if (!readyProcessStopped(cfg.session_dir, instanceId)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

function factoryRetired(record: CheckoutLeaseRecord): boolean {
	// Clearance is a recovery decision, not permission to disregard a live writer.
	if (ownerIsAlive(record) || processGroupIsAlive(record)) return false;
	try {
		const cfg = leaseConfig(record);
		if (!cfg?.factory_managed || checkoutIdentity(cfg.factory_managed.canonical_checkout) !== record.checkout) return false;
		const evidence = inspectFactoryReleaseState({ taskId: cfg.task_id, token: cfg.token, sessionDir: cfg.session_dir, primaryMeta: cfg.factory_managed });
		if (evidence.kind !== "released" || (evidence.attempt_state !== "cleared" && evidence.attempt_state !== "settled")) return false;
		if (record.pid === undefined && record.process_group_id === undefined) {
			return noProcessIdHoldSettled(record, cfg.session_dir, factoryAllTerminalsVerifiedClosed(record, cfg));
		}
		return true;
	} catch { return false; }
}

function loopFinalized(record: CheckoutLeaseRecord): boolean {
	if (!record.cooperation_group) return false;
	try {
		const cfg = leaseConfig(record);
		if (!cfg || riskLaneCooperationGroup(cfg) !== record.cooperation_group) return false;
		const rootId = cfg.succession?.root_instance_id ?? cfg.instance_id;
		const loop = reviewLoopFor(cfg.review_plan, rootId);
		if (!loop) return false;
		// Keep the Risk-lane checkout hold while any succession on the loop target is uncertain.
		try {
			const chain = readNodeSuccessions(cfg.session_dir, cfg.task_id, loop.target);
			if (chain.some(r => r.phase === "uncertain")) return false;
		} catch {
			return false;
		}
		return Boolean(readFinalization(cfg.session_dir, cfg.task_id, loop, loop.reviewer, cfg.topology));
	} catch { return false; }
}

function groupSettled(record: CheckoutLeaseRecord): boolean {
	if (!record.cooperation_group) return true;
	const parsedSucc = parseSuccessionCooperationGroup(record.cooperation_group);
	if (parsedSucc) {
		if (!record.session_dir || parsedSucc.run_id !== record.run_id) return false;
		let hasReviewPlan = false;
		let rootRetainsOnFailure = false;
		let rootHasLadder = false;
		let rootCfg: WorkerConfig | undefined;
		try {
			const rootCfgPath = join(record.session_dir, `${parsedSucc.root_instance_id}.config.json`);
			if (pathEntryExists(rootCfgPath)) {
				rootCfg = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(rootCfgPath, "succession root worker config"));
				hasReviewPlan = Boolean(rootCfg.review_plan);
				rootRetainsOnFailure = rootCfg.retain_hold_on_failure === true;
				rootHasLadder = Boolean(rootCfg.model_ladder?.length);
			} else {
				const manifestPath = join(record.session_dir, "manifest.json");
				if (pathEntryExists(manifestPath)) {
					const m = readRegularJsonNoSymlink<{ review_plan?: unknown }>(manifestPath, "run manifest");
					hasReviewPlan = Boolean(m.review_plan);
				}
			}
		} catch {
			return false;
		}
		if (rootRetainsOnFailure) {
			try {
				const chain = readNodeSuccessions(record.session_dir, record.run_id, parsedSucc.root_instance_id);
				if (chain.some(r => r.phase === "uncertain")) return false;
				const loop = rootCfg?.review_plan ? reviewLoopFor(rootCfg.review_plan, parsedSucc.root_instance_id) : undefined;
				if (existsSync(ladderFinalPath(record.session_dir, parsedSucc.root_instance_id))) {
					return !loop || Boolean(readFinalization(record.session_dir, record.run_id, loop, loop.reviewer, rootCfg?.topology));
				}
				if (loop) {
					return Boolean(readFinalization(record.session_dir, record.run_id, loop, loop.reviewer, rootCfg?.topology));
				}
				if (chain.length === 0) {
					const rootKey = hasReviewPlan ? (record.attempt_id || `${parsedSucc.root_instance_id}.1`) : parsedSucc.root_instance_id;
					const resFile = resultPath(record.session_dir, rootKey);
					if (!existsSync(resFile)) return false;
					const comp = parseCompletion(readJson<unknown>(resFile), { run_id: record.run_id, instance_id: parsedSucc.root_instance_id, ...(hasReviewPlan ? { attempt_id: rootKey } : {}) });
					return comp.result.status !== "failure" && !(rootHasLadder && comp.result.status === "partial");
				}
			} catch {
				return false;
			}
		}
		return successionGroupSettled(record.session_dir, record.run_id, parsedSucc.root_instance_id, hasReviewPlan);
	}
	return loopFinalized(record);
}

function isUncertainWriter(record: CheckoutLeaseRecord): boolean {
	if (record.writer_may_survive && writerMayBeActive(record)) return true;
	// A detached process group still alive after its runner exited may continue writing.
	return processGroupIsAlive(record) && record.pid !== undefined && !ownerIsAlive(record);
}

function compact(path: string): CheckoutLeaseRecord[] {
	const raw = readLeases(path);
	const hasOrphanGroup = raw.some(record => processGroupIsAlive(record) && record.pid !== undefined && !ownerIsAlive(record));
	const now = raw.filter(record => {
		if (processGroupIsAlive(record) || (!record.parked && ownerIsAlive(record))) return true;
		if (record.mode === "shared" && !record.writer_may_survive) return false;
		const retained = writerMayBeActive(record) || (record.cooperation_group && !groupSettled(record));
		return retained && !factoryRetired(record);
	}).map(record => {
		if (hasOrphanGroup && !record.parked && !(processGroupIsAlive(record) && record.pid !== undefined && !ownerIsAlive(record))) {
			return { ...record, interference_detected: true, interference_reason: UNCERTAIN_WRITER_OVERLAP_REASON };
		}
		return record;
	});
	if (now.length === 0) {
		try { rmSync(path, { force: true }); } catch { /* another transaction may already have removed it */ }
	}
	return now;
}

function persist(path: string, records: CheckoutLeaseRecord[]): void {
	if (records.length === 0) {
		try { rmSync(path, { force: true }); } catch { /* best effort */ }
	} else {
		atomicJson(path, records);
	}
}

function conflicts(candidate: CheckoutLeaseRecord, existing: CheckoutLeaseRecord): boolean {
	if (isUncertainWriter(existing)) return true;
	if (sameGroup(candidate, existing)) return writerMayBeActive(existing);
	if (existing.parked && existing.mode === "shared" && !existing.writer_may_survive) return false;
	return candidate.mode === "exclusive" || existing.mode === "exclusive";
}

function continuityPath(sessionDir: string, group: string): string {
	const name = createHash("sha256").update(group).digest("hex");
	return join(sessionDir, `${name}.checkout-continuity.json`);
}

interface ContinuityRecord {
	version: 1;
	run_id: string;
	cooperation_group: string;
	checkout: string;
	continuity_lost: boolean;
}

function readContinuity(path: string): ContinuityRecord | "unreadable" | undefined {
	if (!pathEntryExists(path)) return;
	try {
		const raw = readRegularJsonNoSymlink<unknown>(path, "checkout continuity marker");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unreadable";
		const record = raw as Record<string, unknown>;
		if (record.version !== 1 || typeof record.run_id !== "string" || typeof record.cooperation_group !== "string" ||
			typeof record.checkout !== "string" || typeof record.continuity_lost !== "boolean") return "unreadable";
		return { version: 1, run_id: record.run_id, cooperation_group: record.cooperation_group, checkout: record.checkout, continuity_lost: record.continuity_lost };
	} catch { return "unreadable"; }
}

function sameGroup(candidate: CheckoutLeaseRecord, existing: CheckoutLeaseRecord): boolean {
	return Boolean(candidate.cooperation_group && candidate.cooperation_group === existing.cooperation_group && candidate.session_dir === existing.session_dir);
}

export async function acquireCheckoutObservation(request: CheckoutObservationRequest): Promise<CheckoutObservationLease> {
	const checkout = checkoutIdentity(request.projectCwd);
	const path = registryPath(checkout, request.registryDirectory);
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	const key = path.slice(0, -5);
	const candidate: CheckoutLeaseRecord = {
		version: 1,
		id: randomUUID(),
		checkout,
		run_id: request.runId,
		node_id: request.nodeId,
		instance_id: request.instanceId,
		attempt_id: request.attemptId,
		mode: request.mode,
		...(request.cooperationGroup ? { cooperation_group: request.cooperationGroup } : {}),
		...(request.sessionDir ? { session_dir: request.sessionDir } : {}),
		pid: process.pid,
		...(processStartTime(process.pid) ? { start_time: processStartTime(process.pid) } : {}),
	};
	// Track cumulative continuity only for exclusive (including active Risk-lane) windows, not shared loops or standalone successions.
	const tracksContinuity = Boolean(request.cooperationGroup && request.sessionDir && request.mode === "exclusive");
	const markerPath = tracksContinuity ? continuityPath(request.sessionDir!, request.cooperationGroup!) : undefined;
	const markContinuity = (continuityLost: boolean) => {
		if (markerPath) atomicJson(markerPath, { version: 1, run_id: request.runId, cooperation_group: request.cooperationGroup, checkout, continuity_lost: continuityLost });
	};
	const deadline = request.waitMs === undefined ? undefined : Date.now() + request.waitMs;
	const waitError = (message: string, holders: CheckoutLeaseRecord[]) => {
		const holder = holders.length
			? holders.map(record => `run_id=${record.run_id}, node_id=${record.node_id}, instance_id=${record.instance_id}`).join("; ")
			: "no currently conflicting registry holder";
		return new Error(`${message} in ${request.projectCwd}; holder: ${holder}; registry: ${path}`);
	};
	const currentHolders = () => withSyncRunLock(key, () => {
		const leases = compact(path);
		persist(path, leases);
		return leases.filter(lease => conflicts(candidate, lease));
	});
	for (;;) {
		if (request.signal?.aborted) throw waitError("Bootstrap cancelled while waiting for checkout observation", currentHolders());
		let waitingHolders: CheckoutLeaseRecord[] = [];
		const admitted = (request.ready?.() ?? true) && withSyncRunLock(key, () => {
			const leases = compact(path);
			waitingHolders = leases.filter(lease => conflicts(candidate, lease));
			if (waitingHolders.length) {
				persist(path, leases);
				return false;
			}
			if (request.mode === "shared") {
				for (const lease of leases) {
					if (lease.mode !== "shared" || (lease.parked && !lease.writer_may_survive)) continue;
					lease.interference_detected = true;
					candidate.interference_detected = true;
				}
			}
			if (markerPath) {
				const marker = readContinuity(markerPath);
				const group = leases.filter(lease => sameGroup(candidate, lease));
				const priorLoss = marker === "unreadable" || (marker && (marker.continuity_lost || marker.run_id !== request.runId || marker.cooperation_group !== request.cooperationGroup || marker.checkout !== checkout));
				candidate.continuity_lost = Boolean(priorLoss || group.some(lease => lease.continuity_lost) || (!group.length && (marker || request.hasLaneBaseline)));
				markContinuity(candidate.continuity_lost);
			}
			persist(path, [...leases, candidate]);
			return true;
		});
		if (admitted) {
			try {
				if (request.onAdmitted) request.onAdmitted();
				else request.onWait?.(undefined);
			} catch (error) {
				withSyncRunLock(key, () => persist(path, readLeases(path).filter(lease => lease.id !== candidate.id)));
				throw error;
			}
			break;
		}
		request.onWait?.(waitingHolders.length ? waitError("Waiting for checkout observation", waitingHolders).message : undefined);
		if (deadline !== undefined && Date.now() >= deadline) {
			throw waitError("Timed out waiting for checkout observation window", currentHolders());
		}
		try { await delay(50, request.signal); }
		catch (error) {
			if (request.signal?.aborted) throw waitError("Bootstrap cancelled while waiting for checkout observation", currentHolders());
			throw error;
		}
	}

	let retainedForWriter = false;
	let lost = false;
	const updateWriter = (change: (record: CheckoutLeaseRecord) => CheckoutLeaseRecord) => withSyncRunLock(key, () => {
		const leases = compact(path);
		const index = leases.findIndex(lease => lease.id === candidate.id);
		let becameUncertain = false;
		if (index < 0) {
			// Losing observation does not prove that the writer stopped. Re-establish the hold,
			// without restoring attribution for this Attempt or others admitted in the gap.
			lost = true;
			for (const lease of leases) lease.interference_detected = true;
			const updated = change({ ...candidate, continuity_lost: Boolean(markerPath) });
			becameUncertain = Boolean(updated.writer_may_survive);
			leases.push(updated);
		} else {
			const prev = leases[index]!;
			const updated = change(prev);
			becameUncertain = !prev.writer_may_survive && Boolean(updated.writer_may_survive);
			leases[index] = updated;
		}
		if (becameUncertain) {
			for (let i = 0; i < leases.length; i++) {
				const lease = leases[i]!;
				if (lease.id === candidate.id || lease.parked) continue;
				leases[i] = { ...lease, interference_detected: true, interference_reason: UNCERTAIN_WRITER_OVERLAP_REASON };
			}
		}
		persist(path, leases);
	});
	const current = () => readLeases(path).find(lease => lease.id === candidate.id);
	return {
		id: candidate.id,
		valid: () => withSyncRunLock(key, () => Boolean(current())),
		observationError: () => {
			try {
				const all = readLeases(path);
				const record = all.find(lease => lease.id === candidate.id);
				if (!record || lost) {
					markContinuity(true);
					return "Checkout observation lease was lost during the Attempt";
				}
				if (record.continuity_lost) return "Risk-lane checkout continuity was lost before this Attempt";
				if (record.interference_reason) return record.interference_reason;
				if (all.some(lease => lease.id !== candidate.id && isUncertainWriter(lease))) {
					return UNCERTAIN_WRITER_OVERLAP_REASON;
				}
				if (record.interference_detected) return "Another participating shared observation overlapped this Attempt";
			} catch { return "Checkout observation record is unreadable"; }
		},
		park: () => {
			withSyncRunLock(key, () => persist(path, readLeases(path).map(lease =>
				lease.id === candidate.id && !lease.writer_may_survive ? { ...lease, parked: true } : lease)));
		},
		trackProcessGroup: (processGroupId, startTime) => updateWriter(record => ({
			...record,
			process_group_id: processGroupId,
			...(startTime ? { process_group_start_time: startTime } : {}),
		})),
		keepForSurvivingWriter: () => {
			if (retainedForWriter) return;
			updateWriter(record => {
				retainedForWriter = true;
				return { ...record, writer_may_survive: true, ...(record.process_group_id !== undefined ? { pid: undefined, start_time: undefined } : {}) };
			});
		},
		releaseGroup: () => {
			if (!request.cooperationGroup) return;
			withSyncRunLock(key, () => {
				const leases = compact(path);
				persist(path, leases.filter(lease => !sameGroup(candidate, lease) || writerMayBeActive(lease)));
			});
		},
		release: () => {
			if (retainedForWriter) return;
			withSyncRunLock(key, () => {
				const leases = readLeases(path);
				const own = leases.find(lease => lease.id === candidate.id);
				if (own?.parked && own.cooperation_group) return; // Keep the cumulative guard after the Attempt window ends.
				persist(path, leases.filter(lease => lease.id !== candidate.id));
			});
		},
	};
}

/** Release an Attempt hold only after an exact settlement event; surviving Command groups still block. */
export function releaseCheckoutObservationAttempt(request: {
	projectCwd: string; sessionDir?: string; runId: string; instanceId: string; attemptId: string; registryDirectory?: string;
}): void {
	const checkout = checkoutIdentity(request.projectCwd);
	const path = registryPath(checkout, request.registryDirectory);
	if (!pathEntryExists(path)) return;
	withSyncRunLock(path.slice(0, -5), () => {
		const leases = compact(path);
		persist(path, leases.flatMap(lease => {
			const match = lease.run_id === request.runId && lease.session_dir === request.sessionDir && lease.instance_id === request.instanceId && lease.attempt_id === request.attemptId && lease.writer_may_survive;
			if (!match || processGroupIsAlive(lease)) return [lease];
			return lease.cooperation_group && !loopFinalized(lease) ? [{ ...lease, writer_may_survive: false, parked: true }] : [];
		}));
	});
}

export interface KeptCheckoutHold {
	node_id: string;
	instance_id: string;
	pid?: number;
	process_group_id?: number;
	reason: "writer_alive" | "process_group_alive" | "unverified_writer";
}

/** True when the checkout registry holds any surviving-writer lease for this run lacking both PID and process-group ID. */
/** Read-only snapshot of run IDs currently holding a no-PID uncertain checkout lease for `projectCwd`. Returns undefined if the registry cannot be read so callers fail closed. */
export function checkoutObservationNoPidHoldRunIds(projectCwd: string, registryDirectory?: string): ReadonlySet<string> | undefined {
	let checkout: string;
	try { checkout = checkoutIdentity(projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
		return undefined;
	}
	const path = registryPath(checkout, registryDirectory);
	if (!pathEntryExists(path)) return new Set();
	try {
		const ids = new Set<string>();
		for (const lease of readLeases(path)) {
			if (lease.writer_may_survive === true && lease.pid === undefined && lease.process_group_id === undefined) {
				ids.add(lease.run_id);
			}
		}
		return ids;
	} catch {
		return undefined;
	}
}

export function hasNoProcessIdUncertainHold(params: {
	projectCwd: string;
	sessionDir: string;
	runId: string;
	registryDirectory?: string;
}): boolean {
	let checkout: string;
	try { checkout = checkoutIdentity(params.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	const path = registryPath(checkout, params.registryDirectory);
	if (!pathEntryExists(path)) return false;
	return withSyncRunLock(path.slice(0, -5), () =>
		readLeases(path).some(lease =>
			lease.run_id === params.runId &&
			(lease.session_dir === undefined || lease.session_dir === params.sessionDir) &&
			lease.writer_may_survive === true &&
			lease.pid === undefined &&
			lease.process_group_id === undefined,
		),
	);
}

/** True when the checkout registry holds any surviving-writer lease for the given instances in this run. */
export function hasUncertainCheckoutHoldForInstances(params: {
	projectCwd: string;
	sessionDir: string;
	runId: string;
	instanceIds: ReadonlyArray<string>;
	registryDirectory?: string;
}): boolean {
	let checkout: string;
	try { checkout = checkoutIdentity(params.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	const path = registryPath(checkout, params.registryDirectory);
	if (!pathEntryExists(path)) return false;
	const selected = new Set(params.instanceIds);
	return withSyncRunLock(path.slice(0, -5), () =>
		readLeases(path).some(lease =>
			lease.run_id === params.runId &&
			(lease.session_dir === undefined || lease.session_dir === params.sessionDir) &&
			selected.has(lease.instance_id) &&
			lease.writer_may_survive === true,
		),
	);
}

/** Cleanup calls this only after existing recovery has verified the selected writers stopped. Returns any matched holds kept for live or unverified writers. */
export function releaseCheckoutObservationRun(request: {
	projectCwd: string; sessionDir: string; runId: string; instanceIds?: ReadonlyArray<string>; releaseGroups?: boolean; verifiedAllClosed?: boolean; verifiedNodeClosed?: boolean; registryDirectory?: string;
}): KeptCheckoutHold[] {
	let checkout: string;
	try { checkout = checkoutIdentity(request.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const path = registryPath(checkout, request.registryDirectory);
	if (!pathEntryExists(path)) return [];
	const key = path.slice(0, -5);
	const instances = request.instanceIds ? new Set(request.instanceIds) : undefined;
	return withSyncRunLock(key, () => {
		const leases = compact(path);
		const kept: KeptCheckoutHold[] = [];
		const cleared: CheckoutLeaseRecord[] = [];
		const remaining = leases.filter(lease => {
			const selected = !instances || instances.has(lease.instance_id);
			const match = lease.run_id === request.runId && (lease.session_dir === undefined || lease.session_dir === request.sessionDir) && selected;
			if (!match) return true;
			if (processGroupIsAlive(lease)) {
				kept.push({ node_id: lease.node_id, instance_id: lease.instance_id, ...(lease.process_group_id !== undefined ? { process_group_id: lease.process_group_id } : {}), reason: "process_group_alive" });
				return true;
			}
			if ((!lease.parked || lease.writer_may_survive) && ownerIsAlive(lease)) {
				kept.push({ node_id: lease.node_id, instance_id: lease.instance_id, ...(lease.pid !== undefined ? { pid: lease.pid } : {}), reason: "writer_alive" });
				return true;
			}
			// A Host resource closure alone cannot settle an uncertain lease without PID evidence,
			// unless full cleanup verified every recorded terminal closed and either the replaced agent
			// never wrote a readiness file or an unusable .pgid.json record has been removed/settled.
			if (lease.writer_may_survive && lease.pid === undefined && lease.process_group_id === undefined) {
				const noPidProof = (request.releaseGroups === true && request.verifiedAllClosed === true) || request.verifiedNodeClosed === true;
				if (!noProcessIdHoldSettled(lease, request.sessionDir, noPidProof)) {
					kept.push({ node_id: lease.node_id, instance_id: lease.instance_id, reason: "unverified_writer" });
					return true;
				}
			}
			if (lease.cooperation_group && !request.releaseGroups) {
				if (lease.writer_may_survive) {
					const keepGroup = lease.cooperation_group.startsWith("succession:")
						? shouldHoldCheckoutOnNormalSuccession({ task_id: lease.run_id, session_dir: request.sessionDir }, parseSuccessionCooperationGroup(lease.cooperation_group)?.root_instance_id ?? lease.instance_id)
						: lease.cooperation_group.startsWith("risk-lane:")
							? (() => {
								try {
									const cfg = leaseConfig(lease);
									return !cfg || checkoutObservationModeFor(cfg) === "exclusive";
								} catch {
									return true;
								}
							})()
							: true;
					if (keepGroup) {
						cleared.push({ ...lease, writer_may_survive: false, parked: true });
					}
					return false;
				}
				return true;
			}
			return false;
		});
		persist(path, [...remaining, ...cleared]);
		return kept;
	});
}

/**
 * Record or strengthen a parked exclusive checkout observation hold for a succession cooperation group.
 * Preserves `writer_may_survive: true` once set so uncertain surviving writers fail closed across succession steps.
 * Recording `pid` (and `startTime`) lets full cleanup release the hold once the process is proven exited.
 */
export function holdCheckoutObservationForSuccession(params: {
	projectCwd: string;
	sessionDir: string;
	runId: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	cooperationGroup: string;
	writerMaySurvive?: boolean;
	pid?: number;
	startTime?: string;
	neverReady?: boolean;
	registryDirectory?: string;
}): void {
	let checkout: string;
	try { checkout = checkoutIdentity(params.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const path = registryPath(checkout, params.registryDirectory);
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	const key = path.slice(0, -5);
	withSyncRunLock(key, () => {
		const leases = compact(path);
		const existingIdx = leases.findIndex(
			lease => lease.run_id === params.runId &&
				lease.session_dir === params.sessionDir &&
				lease.cooperation_group === params.cooperationGroup &&
				lease.process_group_id === undefined &&
				lease.parked === true &&
				lease.id.startsWith("succ-hold:"),
		);
		if (existingIdx >= 0) {
			const existing = leases[existingIdx]!;
			const keepExistingPid = existing.writer_may_survive === true && existing.pid !== undefined && ownerIsAlive(existing);
			const existingUnreadable = existing.writer_may_survive === true && existing.pid === undefined && !existing.never_ready;
			const resolvedPid = keepExistingPid ? existing.pid : (params.pid !== undefined ? params.pid : existing.pid);
			const resolvedStart = keepExistingPid ? existing.start_time : (params.pid !== undefined ? params.startTime : existing.start_time);
			const resolvedNeverReady = existingUnreadable ? false : (resolvedPid === undefined ? Boolean(params.neverReady) : false);
			leases[existingIdx] = {
				...existing,
				node_id: params.nodeId,
				instance_id: params.instanceId,
				attempt_id: params.attemptId,
				mode: "exclusive",
				parked: true,
				writer_may_survive: Boolean(existing.writer_may_survive || params.writerMaySurvive),
				...(resolvedPid !== undefined ? { pid: resolvedPid } : {}),
				...(resolvedStart !== undefined ? { start_time: resolvedStart } : {}),
				...(resolvedNeverReady ? { never_ready: true } : {}),
			};
			if (resolvedPid === undefined) {
				delete leases[existingIdx]!.pid;
				delete leases[existingIdx]!.start_time;
			}
			if (!resolvedNeverReady) delete leases[existingIdx]!.never_ready;
		} else {
			leases.push({
				version: 1,
				id: `succ-hold:${randomUUID()}`,
				checkout,
				run_id: params.runId,
				node_id: params.nodeId,
				instance_id: params.instanceId,
				attempt_id: params.attemptId,
				mode: "exclusive",
				cooperation_group: params.cooperationGroup,
				parked: true,
				session_dir: params.sessionDir,
				...(params.writerMaySurvive ? { writer_may_survive: true } : {}),
				...(params.pid !== undefined ? { pid: params.pid } : {}),
				...(params.startTime !== undefined ? { start_time: params.startTime } : {}),
				...(params.pid === undefined && params.neverReady ? { never_ready: true } : {}),
			});
		}
		if (params.writerMaySurvive) {
			for (let i = 0; i < leases.length; i++) {
				if (i === existingIdx || leases[i]!.parked) continue;
				leases[i] = { ...leases[i]!, interference_detected: true, interference_reason: UNCERTAIN_WRITER_OVERLAP_REASON };
			}
		}
		persist(path, leases);
	});
}

/** Record an exclusive surviving-writer checkout hold for an unconfirmed command or delegate process group. */
export function holdCheckoutObservationForSurvivingProcessGroup(params: {
	projectCwd: string;
	sessionDir: string;
	runId: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	processGroupId: number;
	processGroupStartTime?: string;
	cooperationGroup?: string;
	registryDirectory?: string;
}): void {
	let checkout: string;
	try { checkout = checkoutIdentity(params.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const path = registryPath(checkout, params.registryDirectory);
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	const key = path.slice(0, -5);
	withSyncRunLock(key, () => {
		const leases = compact(path);
		const existingIdx = leases.findIndex(
			lease => lease.run_id === params.runId &&
				lease.session_dir === params.sessionDir &&
				lease.instance_id === params.instanceId &&
				lease.attempt_id === params.attemptId &&
				lease.process_group_id === params.processGroupId,
		);
		const record: CheckoutLeaseRecord = {
			version: 1,
			id: existingIdx >= 0 ? leases[existingIdx]!.id : `pg-hold:${randomUUID()}`,
			checkout,
			run_id: params.runId,
			node_id: params.nodeId,
			instance_id: params.instanceId,
			attempt_id: params.attemptId,
			mode: "exclusive",
			...(params.cooperationGroup ? { cooperation_group: params.cooperationGroup } : {}),
			parked: true,
			session_dir: params.sessionDir,
			process_group_id: params.processGroupId,
			...(params.processGroupStartTime ? { process_group_start_time: params.processGroupStartTime } : {}),
			writer_may_survive: true,
		};
		for (let i = 0; i < leases.length; i++) {
			if (i === existingIdx || leases[i]!.parked) continue;
			leases[i] = { ...leases[i]!, interference_detected: true, interference_reason: UNCERTAIN_WRITER_OVERLAP_REASON };
		}
		if (existingIdx >= 0) leases[existingIdx] = { ...leases[existingIdx]!, ...record };
		else leases.push(record);
		persist(path, leases);
	});
}

/**
 * Record an exclusive surviving-writer hold when a restarted command/delegate finds an unusable
 * `.pgid.json` record. Reuses the prior lease's `process_group_id`/`start_time` when available so
 * the hold clears once that group exits; otherwise marks `unusable_pgid: true` (never `never_ready`)
 * so full cleanup can release it after the operator removes/settles the corrupt record.
 */
export function holdCheckoutObservationForUnusableProcessGroup(params: {
	projectCwd: string;
	sessionDir: string;
	runId: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	cooperationGroup?: string;
	registryDirectory?: string;
}): void {
	let checkout: string;
	try { checkout = checkoutIdentity(params.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const path = registryPath(checkout, params.registryDirectory);
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	const key = path.slice(0, -5);
	withSyncRunLock(key, () => {
		const rawLeases = readLeases(path);
		const priorPgLease = rawLeases.find(
			lease => lease.run_id === params.runId &&
				lease.session_dir === params.sessionDir &&
				lease.instance_id === params.instanceId &&
				lease.attempt_id === params.attemptId &&
				lease.process_group_id !== undefined,
		);
		const leases = compact(path);
		const markPeers = (skipId?: string) => {
			for (let i = 0; i < leases.length; i++) {
				if (leases[i]!.id === skipId || leases[i]!.parked) continue;
				leases[i] = { ...leases[i]!, interference_detected: true, interference_reason: UNCERTAIN_WRITER_OVERLAP_REASON };
			}
		};
		if (priorPgLease?.process_group_id !== undefined) {
			const existingIdx = leases.findIndex(lease => lease.id === priorPgLease.id);
			const updated: CheckoutLeaseRecord = {
				version: 1,
				id: existingIdx >= 0 ? leases[existingIdx]!.id : `pg-hold:${randomUUID()}`,
				checkout,
				run_id: params.runId,
				node_id: params.nodeId,
				instance_id: params.instanceId,
				attempt_id: params.attemptId,
				mode: "exclusive",
				...(params.cooperationGroup ? { cooperation_group: params.cooperationGroup } : {}),
				parked: true,
				session_dir: params.sessionDir,
				process_group_id: priorPgLease.process_group_id,
				...(priorPgLease.process_group_start_time ? { process_group_start_time: priorPgLease.process_group_start_time } : {}),
				writer_may_survive: true,
			};
			markPeers(existingIdx >= 0 ? leases[existingIdx]!.id : undefined);
			if (existingIdx >= 0) leases[existingIdx] = { ...leases[existingIdx]!, ...updated };
			else leases.push(updated);
			persist(path, leases);
			return;
		}
		const existingIdx = leases.findIndex(
			lease => lease.run_id === params.runId &&
				lease.session_dir === params.sessionDir &&
				lease.instance_id === params.instanceId &&
				lease.attempt_id === params.attemptId &&
				lease.unusable_pgid === true,
		);
		const record: CheckoutLeaseRecord = {
			version: 1,
			id: existingIdx >= 0 ? leases[existingIdx]!.id : `pg-unusable:${randomUUID()}`,
			checkout,
			run_id: params.runId,
			node_id: params.nodeId,
			instance_id: params.instanceId,
			attempt_id: params.attemptId,
			mode: "exclusive",
			...(params.cooperationGroup ? { cooperation_group: params.cooperationGroup } : {}),
			parked: true,
			session_dir: params.sessionDir,
			writer_may_survive: true,
			unusable_pgid: true,
		};
		markPeers(existingIdx >= 0 ? leases[existingIdx]!.id : undefined);
		if (existingIdx >= 0) leases[existingIdx] = { ...leases[existingIdx]!, ...record };
		else leases.push(record);
		persist(path, leases);
	});
}

/** Release non-active leases for a settled succession cooperation group. Active or uncertain surviving-writer holds stay put. */
export function releaseCheckoutObservationGroup(params: {
	projectCwd: string;
	sessionDir: string;
	runId: string;
	cooperationGroup: string;
	registryDirectory?: string;
}): void {
	let checkout: string;
	try { checkout = checkoutIdentity(params.projectCwd); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const path = registryPath(checkout, params.registryDirectory);
	if (!pathEntryExists(path)) return;
	const key = path.slice(0, -5);
	withSyncRunLock(key, () => {
		const leases = compact(path);
		persist(path, leases.filter(lease => {
			const same = lease.run_id === params.runId &&
				lease.session_dir === params.sessionDir &&
				lease.cooperation_group === params.cooperationGroup;
			return !same || writerMayBeActive(lease);
		}));
	});
}

/** Resolve outside ownership waits before the target encloses the whole loop in its checkout guard. */
export function riskLaneCheckoutPrerequisites(config: WorkerConfig): (() => boolean) | undefined {
	const loop = config.lanes && reviewLoopFor(config.review_plan, config.instance_id);
	if (!loop || config.instance_id !== loop.target) return;
	const waits = new Set<string>();
	for (const instance of loop.members) {
		const member = instance === config.instance_id ? config : parseWorkerConfig(readRegularJsonNoSymlink<unknown>(join(config.session_dir, `${instance}.config.json`), "Risk-lane loop member config"));
		if (member.task_id !== config.task_id || member.token !== config.token || member.instance_id !== instance) throw new Error("Risk-lane loop member config identity mismatch");
		for (const predecessor of member.ownership_wait_for ?? []) {
			if (!loop.members.includes(predecessor)) waits.add(predecessor);
		}
	}
	if (!waits.size) return;
	return () => evaluateOwnershipDependencies({
		sessionDir: config.session_dir, taskId: config.task_id, token: config.token,
		waitingFor: [...waits], version: config.version, topology: config.topology, reviewPlan: config.review_plan, lanes: config.lanes, roster: config.roster,
	}).admitted;
}

export function riskLaneCooperationGroup(config: {
	task_id: string;
	instance_id: string;
	succession?: { root_instance_id: string };
	review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; fallback?: { instance_id?: string } }> };
}): string | undefined {
	const root = config.succession?.root_instance_id ?? config.instance_id;
	const loop = config.review_plan?.loops.find(candidate => candidate.members.includes(root) || candidate.fallback?.instance_id === root);
	return loop ? `risk-lane:${config.task_id}:${loop.target}:${loop.reviewer}` : undefined;
}

export function isLadderReviewLoop(config: {
	task_id: string;
	instance_id: string;
	succession?: { root_instance_id: string };
	review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; builder_ladder_tries?: number; member_ladders?: string[]; fallback?: { instance_id?: string; model_ladder?: unknown[] } }> };
}): boolean {
	const risk = riskLaneCooperationGroup(config);
	return Boolean(risk && config.review_plan?.loops.some(l =>
		(l.builder_ladder_tries !== undefined || l.member_ladders?.length || l.fallback?.model_ladder?.length) &&
		`risk-lane:${config.task_id}:${l.target}:${l.reviewer}` === risk,
	));
}

/** Single checkout-observation mode policy for admission, succession, and replacement prompts. */
export function checkoutObservationModeFor(config: {
	task_id: string;
	instance_id: string;
	write_scope_mode?: WriteScopeMode;
	lanes?: unknown;
	succession?: { root_instance_id: string };
	review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; builder_ladder_tries?: number; member_ladders?: string[]; fallback?: { instance_id?: string; model_ladder?: unknown[] } }> };
}): CheckoutObservationMode {
	if (config.lanes || (config.write_scope_mode ?? "warning_only") === "blocking") {
		return "exclusive";
	}
	return "shared";
}

/** Whether a normal (non-uncertain) succession step keeps an exclusive checkout hold between Attempts. */
export function shouldHoldCheckoutOnNormalSuccession(
	manifest: {
		task_id: string;
		session_dir: string;
		lanes?: unknown;
		review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; builder_ladder_tries?: number; member_ladders?: string[]; fallback?: { instance_id?: string; model_ladder?: unknown[] } }> };
	},
	rootInstanceId: string,
): boolean {
	if (manifest.lanes) return true;
	try {
		const rootCfgPath = join(manifest.session_dir, `${rootInstanceId}.config.json`);
		if (!pathEntryExists(rootCfgPath)) return true;
		const rootCfg = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(rootCfgPath, "root worker config"));
		return checkoutObservationModeFor({ ...rootCfg, lanes: rootCfg.lanes ?? manifest.lanes }) === "exclusive";
	} catch {
		return true;
	}
}

/**
 * Unified checkout observation cooperation group for a worker or its ladder successors.
 * A review loop with Risk lanes or any model ladder shares a checkout hold across members
 * and replacements so they never deadlock on each other and preserve continuity.
 */
export function nodeCooperationGroup(config: {
	task_id: string;
	instance_id: string;
	succession?: { root_instance_id: string };
	retain_hold_on_failure?: boolean;
	lanes?: unknown;
	review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; builder_ladder_tries?: number; member_ladders?: string[]; fallback?: { instance_id?: string; model_ladder?: unknown[] } }> };
}): string | undefined {
	const risk = riskLaneCooperationGroup(config);
	if (risk && (config.lanes || isLadderReviewLoop(config))) {
		return risk;
	}
	return successionCooperationGroup(config);
}

/** Unified cooperation group for a root instance in a manifest (uses `risk-lane:` when Risk lanes or a ladder cover the node's loop). */
export function nodeCooperationGroupForRoot(
	runId: string,
	rootInstanceId: string,
	manifest: {
		lanes?: unknown;
		review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; builder_ladder_tries?: number; member_ladders?: string[]; fallback?: { instance_id?: string; model_ladder?: unknown[] } }> };
	},
): string {
	const risk = riskLaneCooperationGroup({ task_id: runId, instance_id: rootInstanceId, review_plan: manifest.review_plan });
	if (risk && (manifest.lanes || isLadderReviewLoop({ task_id: runId, instance_id: rootInstanceId, review_plan: manifest.review_plan }))) {
		return risk;
	}
	return successionCooperationGroupForRoot(runId, rootInstanceId);
}

/**
 * Read-only check of whether a Risk-lane cooperation group already recorded lost checkout continuity.
 * Only reflects losses already marked: a lease lost during an in-flight reviewer attempt is marked when
 * `observationError()` runs at completion, so live status can still show an attributable lane until then.
 */
export function readCheckoutContinuityLoss(params: {
	sessionDir: string;
	runId: string;
	projectCwd: string;
	cooperationGroup: string;
}): string | undefined {
	const marker = readContinuity(continuityPath(params.sessionDir, params.cooperationGroup));
	if (!marker) return undefined;
	if (marker === "unreadable") return "Checkout continuity marker is unreadable";
	let checkout: string;
	try {
		checkout = checkoutIdentity(params.projectCwd);
	} catch {
		return "Checkout identity could not be verified for Risk-lane continuity";
	}
	if (marker.continuity_lost || marker.run_id !== params.runId || marker.cooperation_group !== params.cooperationGroup || marker.checkout !== checkout) {
		return "Risk-lane checkout continuity was lost before this Attempt";
	}
	return undefined;
}
