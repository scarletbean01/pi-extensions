/**
 * What the private manager of `pi-factory run` decides and records: whether a factory may be claimed for one
 * **Factory input**, and the marker that tells `status` a run, not the daemon, manages it.
 */
import { readFileSync, rmSync } from "node:fs";
import { isInputFinal } from "../bootstrap/factory-records.ts";
import { atomicJson } from "../bootstrap/session-store.ts";
import { processIncarnation } from "./authority.ts";
import { canonicalStatePath } from "./daemon.ts";
import type { AddManagerConflict, Inspection } from "./operations.ts";

/** Set on the wrapped Pi that `run` starts: it manages one factory and takes over no daemon member. */
export const RUN_MANAGER_ENV = "PI_FACTORY_RUN_MANAGER";

/**
 * Throw why `run` must leave this factory alone. `reference` names the run's own input, which an earlier `run` may
 * have left queued or running. `takeover` allows replacing a manager that is proven gone, never another one.
 */
export function assertRunnable(view: Inspection, reference: string, conflict: AddManagerConflict | undefined, takeover: boolean): void {
	const { name, factory_id: factoryId } = view.factory;
	const refuse = (reason: string): never => {
		throw new Error(`Cannot run factory "${name}" (${factoryId}): ${reason}`);
	};
	if (view.deleted) refuse("it is deleted");
	if (conflict?.kind === "live") {
		refuse(`a live process manages it (PID ${conflict.pid}), a Pi session or another run. A live manager is never replaced.`);
	}
	if (conflict?.kind === "dead" && !takeover) {
		refuse(`it is still recorded as managed by a process that is gone (PID ${conflict.pid}). Run again with --takeover to take it over.`);
	}
	if (conflict && conflict.kind !== "dead") refuse(conflict.message);
	if (view.stopped) refuse("it is stopped, and run does not clear the stop fence. Resume it first.");
	const hold = view.capacity.blocking_hold;
	const own = view.queue.find(entry => entry.reference === reference);
	if (hold && !(hold.factory_id === factoryId && hold.input_id === own?.input_id)) {
		const owner = hold.factory_id === factoryId ? "" : ` of factory ${hold.factory_id}, which works on the same checkout`;
		refuse(`capacity is held by run ${hold.task_id} (input ${hold.input_id})${owner}`);
	}
	const others = view.queue.filter(entry => !isInputFinal(entry) && entry.reference !== reference);
	if (others.length) refuse(`other inputs are queued: ${others.map(entry => entry.reference).join(", ")}`);
}

interface RunMarker {
	pid: number;
	boot: string;
	start: string;
}

function markerPath(statePath: string, factoryId: string): string {
	return `${canonicalStatePath(statePath)}.run-${factoryId}.json`;
}

export function writeRunMarker(statePath: string, factoryId: string): void {
	const { boot, start } = processIncarnation(process.pid);
	const marker: RunMarker = { pid: process.pid, boot, start };
	atomicJson(markerPath(statePath, factoryId), marker, true);
}

export function removeRunMarker(statePath: string, factoryId: string): void {
	rmSync(markerPath(statePath, factoryId), { force: true });
}

/** Whether the factory's recorded manager is a `run` that is still alive. A marker left by a killed run is ignored. */
export function isManagedByRun(statePath: string, factoryId: string, managerPid: number | null | undefined): boolean {
	if (!managerPid) return false;
	try {
		const marker = JSON.parse(readFileSync(markerPath(statePath, factoryId), "utf8")) as Partial<RunMarker>;
		if (marker.pid !== managerPid) return false;
		const live = processIncarnation(managerPid);
		return live.boot === marker.boot && live.start === marker.start && !["Z", "X", "x"].includes(live.state);
	} catch {
		return false;
	}
}
