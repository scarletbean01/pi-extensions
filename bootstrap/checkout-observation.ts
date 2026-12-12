/** Cooperative physical-checkout admission for Attempt observation windows. */
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import {
	atomicJson, delay, pathEntryExists, processAlive, processGroupAlive, processStartTime, readJson, withSyncRunLock,
} from "./session-store.ts";

export type CheckoutObservationMode = "shared" | "exclusive";

export interface CheckoutObservationRequest {
	projectCwd: string;
	runId: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	mode: CheckoutObservationMode;
	/** Stable across the members of a Risk-lane loop; permits those ordered members through its retained guard. */
	cooperationGroup?: string;
	waitMs?: number;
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
	pid?: number;
	start_time?: string;
	process_group_id?: number;
	process_group_start_time?: string;
	writer_may_survive?: boolean;
}

export interface CheckoutObservationLease {
	readonly id: string;
	/** Confirms this lease still exists and remains valid in the shared admission record. */
	valid(): boolean;
	/** Associates a command process group so a surviving writer keeps the checkout blocked. */
	trackProcessGroup(processGroupId: number, startTime?: string): void;
	/** Leaves a fail-closed hold which is reaped only after the writer process group exits. */
	keepForSurvivingWriter(): void;
	/** Releases every ordinary lease in this Risk-lane loop after its durable finalization. */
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
		(record.pid === undefined || (typeof record.pid === "number" && Number.isInteger(record.pid))) &&
		(record.start_time === undefined || typeof record.start_time === "string") &&
		(record.process_group_id === undefined || (typeof record.process_group_id === "number" && Number.isInteger(record.process_group_id))) &&
		(record.process_group_start_time === undefined || typeof record.process_group_start_time === "string") &&
		(record.writer_may_survive === undefined || typeof record.writer_may_survive === "boolean");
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
	const raw = readJson<unknown>(path);
	if (!Array.isArray(raw) || !raw.every(validRecord)) throw new Error(`Unusable checkout observation record: ${path}`);
	return raw;
}

function writerMayBeActive(record: CheckoutLeaseRecord): boolean {
	let ownerAlive = false;
	if (record.pid !== undefined) {
		try { ownerAlive = processAlive({ pid: record.pid, ...(record.start_time ? { start_time: record.start_time } : {}) }); }
		catch { ownerAlive = true; }
	}
	let groupAlive = false;
	if (record.process_group_id !== undefined) {
		try { groupAlive = processGroupAlive(record.process_group_id, record.process_group_start_time); }
		catch { groupAlive = true; }
	}
	if (ownerAlive || groupAlive) return true;
	// An uncertain writer without process evidence must be released by existing recovery, never guessed dead.
	return record.writer_may_survive === true && record.process_group_id === undefined;
}

function compact(path: string): CheckoutLeaseRecord[] {
	const now = readLeases(path).filter(writerMayBeActive);
	if (now.length === 0) {
		try { requireRemove(path); } catch { /* another transaction may already have removed it */ }
	}
	return now;
}

function requireRemove(path: string): void {
	rmSync(path, { force: true });
}

function removeFile(path: string): void {
	rmSync(path, { force: true });
}

function persist(path: string, records: CheckoutLeaseRecord[]): void {
	if (records.length === 0) {
		try { removeFile(path); } catch { /* best effort */ }
	} else {
		atomicJson(path, records);
	}
}

function conflicts(candidate: CheckoutLeaseRecord, existing: CheckoutLeaseRecord): boolean {
	if (candidate.cooperation_group && candidate.cooperation_group === existing.cooperation_group) return false;
	return candidate.mode === "exclusive" || existing.mode === "exclusive";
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
		pid: process.pid,
		...(processStartTime(process.pid) ? { start_time: processStartTime(process.pid) } : {}),
	};
	const deadline = Date.now() + (request.waitMs ?? 15 * 60_000);
	for (;;) {
		const admitted = withSyncRunLock(key, () => {
			const leases = compact(path);
			if (leases.some(lease => conflicts(candidate, lease))) {
				persist(path, leases);
				return false;
			}
			persist(path, [...leases, candidate]);
			return true;
		});
		if (admitted) break;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for checkout observation window in ${request.projectCwd}`);
		await delay(50);
	}

	let retainedForWriter = false;
	const update = (change: (record: CheckoutLeaseRecord) => CheckoutLeaseRecord) => withSyncRunLock(key, () => {
		const leases = compact(path);
		const index = leases.findIndex(lease => lease.id === candidate.id);
		if (index < 0) throw new Error("Checkout observation lease was lost");
		leases[index] = change(leases[index]);
		persist(path, leases);
	});
	return {
		id: candidate.id,
		valid: () => withSyncRunLock(key, () => readLeases(path).some(lease => lease.id === candidate.id)),
		trackProcessGroup: (processGroupId, startTime) => update(record => ({
			...record,
			process_group_id: processGroupId,
			...(startTime ? { process_group_start_time: startTime } : {}),
		})),
		keepForSurvivingWriter: () => {
			update(record => {
				retainedForWriter = true;
				return { ...record, pid: undefined, start_time: undefined, writer_may_survive: true };
			});
		},
		releaseGroup: () => {
			if (!request.cooperationGroup) return;
			withSyncRunLock(key, () => {
				const leases = compact(path);
				persist(path, leases.filter(lease => lease.cooperation_group !== request.cooperationGroup || (lease.writer_may_survive === true && writerMayBeActive(lease))));
			});
		},
		release: () => {
			if (retainedForWriter) return;
			withSyncRunLock(key, () => persist(path, readLeases(path).filter(lease => lease.id !== candidate.id)));
		},
	};
}

export function riskLaneCooperationGroup(config: { task_id: string; instance_id: string; review_plan?: { loops: Array<{ target: string; reviewer: string; members: string[]; fallback?: { instance_id?: string } }> } }): string | undefined {
	const loop = config.review_plan?.loops.find(candidate => candidate.members.includes(config.instance_id) || candidate.fallback?.instance_id === config.instance_id);
	return loop ? `risk-lane:${config.task_id}:${loop.target}:${loop.reviewer}` : undefined;
}
