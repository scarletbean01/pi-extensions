/**
 * What `pi-factory run` reads from the stored records while it waits: whether to keep waiting, which
 * **Direction request** to ask about, or why to stop. It reuses what `status` derives and changes nothing.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { isInputFinal } from "../bootstrap/factory-records.ts";
import type { DaemonAdvanceError } from "./daemon.ts";
import { readLaunchFailureCause } from "./inspection.ts";
import type { Inspection } from "./operations.ts";
import { deriveRunOutcome } from "./queue.ts";
import type { WatcherState } from "./scheduler.ts";
import { readFactoryRunStatus, type StatusDetailResult, type ViewerReader } from "./status.ts";
import { sanitizeOperatorText } from "./viewer/sanitize.ts";

const WAIT_POLL_MS = 500;
const MAX_CONSECUTIVE_READ_FAILURES = 40;
/*
 * `run` gives up only on what the records show cannot move without help. A run that is merely quiet may be waiting its
 * turn for the checkout, for a model to start or for another node, so it waits for it; `--timeout` bounds that.
 *
 * How long such a condition must last, besides the watcher passes it must outlast (`PASSES_TO_ACT`), so that what the
 * watcher is about to change does not end the wait.
 */
const LAUNCH_BLOCKED_MS = 7_000;
const NEEDS_YOU_MS = 10_000;
const STILL_HELD_MS = 15_000;
const NON_RELEASE_PROOF_MS = 20_000;
/** With no node able to move for this long, no rule with a cause of its own is going to apply. */
const STUCK_MS = 60_000;
/** For the ended run of another process's watcher, whose closing of terminals `run` cannot see. */
const FOREIGN_SETTLE_MS = 60_000;
/** Watcher passes that must complete while a condition lasts: one may already be under way when it appears. */
const PASSES_TO_ACT = 2;
/** Head blockers that do not clear by waiting. A held factory or checkout is judged by what its holder does. */
const LASTING_HEAD_BLOCKERS: ReadonlySet<string> = new Set(["preflight", "compatibility", "ceiling", "uncertain", "stopped", "unmanaged"]);

export type RunState = "finished" | "needs_you" | "launch_failed" | "not_started" | "held" | "uncertain" | "timed_out" | "interrupted";

export interface RunStop {
	state: RunState;
	reason?: string;
	requestIds?: string[];
	nextSteps?: string[];
}

/** What the private manager reports about its watcher of the factory. */
export interface ManagerState {
	watcher: WatcherState;
	errors: DaemonAdvanceError[];
}

export interface WaitContext {
	reader: ViewerReader;
	factoryId: string;
	inputId: string;
	viaDaemon?: boolean;
	onReleased?: (taskId: string, attemptId: string) => void;
	/** `Date.now()` value at which to give up, and the `--timeout` that set it. */
	deadline?: { at: number; seconds: number };
	manager: () => Promise<ManagerState>;
	assertAlive: () => void;
	/** What the operator's signals ask for: cancel the run and keep waiting, or leave at once. */
	signals: { readonly cancel: boolean; readonly leave: boolean };
	requestCancel: (restartPending: boolean, attemptId?: string) => void;
	/** Ask the person at the terminal and send the answer; false leaves the request unanswered. Absent without a terminal. */
	answer?: (request: DirectionRequestView) => Promise<boolean>;
}

type Attempt = Inspection["attempts"][number];
type QueueEntry = Inspection["queue"][number];
type Hold = NonNullable<Inspection["capacity"]["blocking_hold"]>;

interface Observation {
	view: Inspection;
	detail: StatusDetailResult;
	/** Entries of `detail.uncertainty` that only say a node failed; the rest is damaged or contradictory evidence. */
	nodeFailures: ReadonlySet<string>;
	input: QueueEntry;
	/** The input's latest launch, if any. */
	attempt: Attempt | undefined;
	/** Requests of this input that a person can answer and that the run waits for. */
	requests: DirectionRequestView[];
}

export function inputOutcome(view: Inspection, input: QueueEntry): string {
	const released = view.attempts.filter(attempt => attempt.input_id === input.input_id && attempt.release_authorized);
	return input.disposition === "settled" ? deriveRunOutcome(released.at(-1)) ?? "uncertain" : input.disposition;
}

/** Whether the factory or its checkout is still held for this input. */
export function holdsCapacity(view: Inspection, inputId: string): boolean {
	return view.capacity.blocking_hold?.input_id === inputId;
}

function observe(context: WaitContext): Observation | undefined {
	const { reader, factoryId, inputId } = context;
	const view = reader.op({ action: "inspect", factory_id: factoryId });
	const input = view.queue.find(entry => entry.input_id === inputId);
	if (!input) return undefined;
	const { detail, nodeFailures } = readFactoryRunStatus(reader, factoryId);
	const attempt = view.attempts.filter(attempt => attempt.input_id === inputId && !attempt.historical).at(-1);
	const live = detail.live?.run;
	const ownLive = Boolean(attempt && live && "attempt_id" in live && live.attempt_id === attempt.attempt_id);
	return {
		view,
		detail: !context.viaDaemon || ownLive ? detail : {
			...detail, live: null, state: "unobserved", needs_you_items: [], uncertain: false, uncertainty: [],
		},
		nodeFailures,
		input,
		attempt,
		// A loop that fails its run when used up ends by itself, so its request does not hold the run.
		requests: reader.op({ action: "requests", factory_id: factoryId }).filter(request =>
			request.input_id === inputId && request.state === "pending" && request.can_respond && request.exhaustion?.on_exhausted !== "failed"),
	};
}

function nodeStates(detail: StatusDetailResult): ReadonlyArray<{ id: string; status: string }> {
	const graph = detail.live?.graph;
	return graph?.evidence === "available" ? graph.nodes : [];
}

interface Outlook {
	/** Some node is working, or nothing shows that it cannot. */
	canMove: boolean;
	/** No node can, and at least one has failed or needs a person: finished nodes alone do not show it. */
	stuck: boolean;
}

/** Whether the nodes of a run can still move without anybody's help. */
function outlook(detail: StatusDetailResult): Outlook {
	const graph = detail.live?.graph;
	if (graph?.evidence !== "available") return { canMove: false, stuck: false };
	const nodes = new Map(graph.nodes.map(node => [node.id, node]));
	const asking = new Set(detail.needs_you_items.map(item => item.node_id));
	/** It has failed, or waits for a person. */
	const failed = (id: string) => nodes.get(id)?.status === "needs_attention" || (nodes.get(id)?.status !== "running" && asking.has(id));
	/** Every node it depends on has failed or is itself waiting only on failed ones. */
	const starved = (id: string): boolean => {
		const sources = graph.edges.filter(edge => edge.kind === "dependency" && edge.to === id).map(edge => edge.from);
		return sources.length > 0 && sources.every(source => failed(source) || starved(source));
	};
	/** A parked node moves again only on its review loop's verdict, which a failed member of the loop holds up. */
	const loopFailed = (id: string) => graph.feedback_edges.some(edge => {
		const members = [edge.from, edge.to, ...edge.loop_body];
		return members.includes(id) && members.some(failed);
	});
	const movable = graph.nodes.some(node => {
		if (node.status === "running") return true;
		if (failed(node.id) || (node.status !== "waiting" && node.status !== "pending")) return false;
		return node.parked ? !loopFailed(node.id) : !starved(node.id);
	});
	return { canMove: movable, stuck: !movable && graph.nodes.some(node => failed(node.id)) };
}

/** Whether an automatic **Restart** may still follow this launch once its non-release is proven. */
function mayRestart(reader: ViewerReader, factoryId: string, attempt: Attempt): boolean {
	try {
		const { definition } = reader.op({ action: "inspect", factory_id: factoryId, version: attempt.bound_version });
		return !definition || (definition.restart?.max_restarts ?? 0) > 0;
	} catch {
		return true;
	}
}

/** The run that holds the factory or checkout for another input than ours. */
interface Holder {
	/** Why the records show that it will not free them by itself; absent while it may. */
	stall?: string;
	/** How long `stall` must last; `STILL_HELD_MS` unless given. */
	patience?: number;
	/** What `stall` was concluded from, so that a change starts the wait again. */
	signature: string;
}

/**
 * Judge a holder by its records alone: another process's watcher may manage it, whose passes `run` cannot see, so that
 * a failed node it has yet to move, or a settlement it has yet to make, shows nothing.
 */
function observeHolder(context: WaitContext, hold: Hold): Holder {
	const { reader } = context;
	const signature = [hold.task_id];
	const judge = (stall?: string, patience?: number): Holder => ({
		...(stall ? { stall } : {}), ...(patience ? { patience } : {}), signature: signature.join(),
	});
	try {
		const view = reader.op({ action: "inspect", factory_id: hold.factory_id });
		const { detail, nodeFailures } = readFactoryRunStatus(reader, hold.factory_id);
		const attempt = view.attempts.find(item => item.attempt_id === hold.attempt_id);
		const managed = view.factory.management === "managed";
		// The selected manager watches this factory, so its passes and its being the only launcher count.
		const ours = hold.factory_id === context.factoryId;
		signature.push(String(attempt?.state), JSON.stringify(nodeStates(detail).map(node => [node.id, node.status])));
		if (attempt && !attempt.release_authorized) {
			if (view.queue.some(entry => entry.input_id === hold.input_id && entry.has_pending_restart) && managed) return judge();
			if (attempt.state === "reserved") return judge(ours ? "its launch was left unfinished" : managed ? undefined : "no process manages it");
			const unproven = attempt.state === "failed_before_release";
			return judge(unproven && managed && mayRestart(reader, hold.factory_id, attempt) ? undefined : "its launch failed");
		}
		const live = detail.live?.run;
		if (context.viaDaemon && (!live || !("attempt_id" in live) || live.attempt_id !== hold.attempt_id)) {
			return judge(managed ? undefined : "no process manages it");
		}
		const { canMove, stuck } = outlook(detail);
		if (canMove) return judge();
		const asks = detail.needs_you_items.length > 0;
		if (asks) return judge("it needs a person");
		// Every node is final. Its settlement is not observable here: only the manager's passes can tell.
		if (detail.state === "ended") {
			if (!managed) return judge("no process manages it");
			return judge("its run has ended and the capacity was not released", ours ? undefined : FOREIGN_SETTLE_MS);
		}
		if (detail.uncertainty.some(item => !nodeFailures.has(item))) return judge("its evidence is uncertain");
		if (!managed) return judge("no process manages it");
		return judge(ours && stuck ? "none of its nodes can move" : undefined);
	} catch {
		// A store that cannot be read just now shows nothing about the holder.
		return judge();
	}
}

function handOver(context: WaitContext): string[] {
	return context.viaDaemon ? [] : [`With a Factory daemon running (\`pi-factory serve\`), hand it the factory: pi-factory add ${context.factoryId}`];
}

function inspectStep(factoryId: string): string {
	return `Look: pi-factory status ${factoryId}`;
}

function rerun(factoryId: string, input: QueueEntry): string {
	return `run again with the same brief: pi-factory run ${factoryId} --reference ${input.reference}`;
}

function requestsStop(context: WaitContext, requests: readonly DirectionRequestView[]): RunStop {
	const { factoryId } = context;
	const commands = requests.map(request => {
		const choices = request.choices.map(choice => choice.choice_id).join("|");
		const brief = request.exhaustion && request.choices.some(choice => choice.choice_id === "retry") ? " (retry also needs --file <new brief>)" : "";
		return `Then answer: pi-factory respond ${factoryId} ${request.request_id} <${choices}>${brief}`;
	});
	return {
		state: "needs_you",
		reason: requests.map(request => `${request.node_id} asks: ${request.question}`).join("; "),
		requestIds: requests.map(request => request.request_id),
		nextSteps: [
			...handOver(context),
			...commands,
			...(!context.viaDaemon ? [`Or in Pi: /factory resume ${factoryId}, then /factory respond ${factoryId} <request-id>`] : []),
		],
	};
}

/** The run needs a person and has no request to answer. */
function needsYouStop(context: WaitContext, detail: StatusDetailResult): RunStop {
	const items = detail.needs_you_items.filter(item => !item.request_id);
	const where = items.map(item => item.where_to_look).find(Boolean);
	return {
		state: "needs_you",
		reason: items.map(item => item.node_id ? `${item.node_id}: ${item.reason}` : item.reason).join("; ")
			|| "The run ended with outcome needs_attention.",
		nextSteps: [
			inspectStep(context.factoryId),
			...(where && !context.viaDaemon ? [`In Pi (after /factory resume ${context.factoryId}): ${where}`] : []),
		],
	};
}

function operatorText(context: WaitContext, text: string): string {
	return sanitizeOperatorText(text, 512, context.reader.blockedPaths);
}

/** `unfinished` carries the watcher's error, if any, for a launch that was neither released nor recorded as failed. */
function launchFailedStop(context: WaitContext, attempt: Attempt, unfinished?: { error?: string }): RunStop {
	const { factoryId, inputId } = context;
	const cause = unfinished
		? `the launch was left unfinished${unfinished.error ? `: ${operatorText(context, unfinished.error)}` : ""}`
		: operatorText(context, readLaunchFailureCause(attempt) ?? "") || "launch failed before release";
	const replaces = attempt.retry_eligibility?.replaces_pending_restart;
	const proven = attempt.state === "proven_not_released";
	return {
		state: "launch_failed",
		reason: `Launch failed: ${cause}${replaces ? " (the pending Restart cannot launch: the previous run report is unavailable)" : ""}`,
		nextSteps: [
			...handOver(context),
			...(proven
				? [
					`Then retry: pi-factory retry ${factoryId} ${inputId} ${attempt.attempt_id}`,
					`Or drop the input: pi-factory discard ${factoryId} ${inputId}`,
				]
				: [`Then see whether it can be retried: pi-factory status ${factoryId}`]),
		],
	};
}

function notStartedStop(context: WaitContext, { view, input }: Observation, cause: string): RunStop {
	const { factoryId, inputId } = context;
	const reason = `Launch could not start: ${operatorText(context, cause) || "the launch is blocked"}`;
	const hold = holdsCapacity(view, inputId) ? view.capacity.blocking_hold : undefined;
	if (!hold) return { state: "not_started", reason, nextSteps: [`Fix the cause, then ${rerun(factoryId, input)}`] };
	return {
		state: "not_started",
		reason: `${reason}. The input still holds capacity (run ${hold.task_id}).`,
		nextSteps: [
			`Fix the cause, then ${rerun(factoryId, input)}`,
			...handOver(context),
			`Or drop the input: pi-factory discard ${factoryId} ${inputId}`,
		],
	};
}

function holderStop(context: WaitContext, { input }: Observation, hold: Hold, why: string): RunStop {
	const what = hold.scope === "factory" ? "the factory" : "the checkout";
	return {
		state: "not_started",
		reason: `Launch could not start: ${what} is held by run ${hold.task_id} (input ${hold.input_id}) of factory "${operatorText(context, hold.factory_name ?? "unnamed")}" (${hold.factory_id}), which is not progressing: ${why}.`,
		nextSteps: [
			`Look at the holder: pi-factory status ${hold.factory_id}`,
			`When it has let go, ${rerun(context.factoryId, input)}`,
		],
	};
}

/** Nothing can move it and no rule with a cause of its own applies. */
function stuckStop(context: WaitContext, observation: Observation, watching: boolean): RunStop {
	const { factoryId, inputId } = context;
	const { view, detail } = observation;
	const why = watching ? "none of its nodes can move" : `the ${context.viaDaemon ? "daemon" : "private manager"} stopped watching the factory`;
	const head = view.head_status.input_id === inputId && !view.head_status.eligible ? view.head_status.reason : undefined;
	if (!holdsCapacity(view, inputId)) return notStartedStop(context, observation, head ?? why);
	const states = nodeStates(detail).filter(node => node.status !== "succeeded").map(node => `${node.id} ${node.status}`);
	return {
		state: detail.uncertain ? "uncertain" : "held",
		reason: [
			`Run ${view.capacity.blocking_hold!.task_id} cannot be seen to progress: ${why}.`,
			...(states.length ? [`Nodes: ${states.join(", ")}.`] : []),
			...detail.uncertainty,
		].join(" "),
		nextSteps: [inspectStep(factoryId), ...handOver(context)],
	};
}

/**
 * The report of a timeout from the state as it is now. Releasing the factory lets a launch that was under way finish,
 * so what the wait saw last may no longer hold. Without a newer observation `stop` stands.
 */
export function refreshTimedOutStop(context: WaitContext, stop: RunStop): RunStop {
	let observation: Observation | undefined;
	try {
		observation = observe(context);
	} catch {
		return stop;
	}
	if (!observation) return stop;
	const { seconds } = context.deadline!;
	// An input that became final and holds nothing has nothing left to say it is "still" doing.
	const over = isInputFinal(observation.input) && !holdsCapacity(observation.view, context.inputId);
	return timedOutStop(context, over ? undefined : observation, seconds);
}

function timedOutStop(context: WaitContext, observation: Observation | undefined, seconds: number): RunStop {
	const { factoryId, inputId } = context;
	const after = `Timed out after ${seconds} s.`;
	if (!observation) return { state: "timed_out", reason: after, nextSteps: [inspectStep(factoryId)] };
	const { view, detail, input, attempt } = observation;
	const hold = holdsCapacity(view, inputId) ? view.capacity.blocking_hold : undefined;
	if (!hold) {
		const blocker = view.head_status.input_id === inputId && !view.head_status.eligible ? ` (${view.head_status.reason})` : "";
		return {
			state: "timed_out",
			reason: `${after} Input ${inputId} is still ${input.has_pending_restart ? "waiting for its Restart" : input.disposition}${blocker}.`,
			nextSteps: [`To wait for it again, ${rerun(factoryId, input)}`, inspectStep(factoryId)],
		};
	}
	const active = attempt?.release_authorized
		? nodeStates(detail).filter(node => ["running", "waiting", "needs_attention"].includes(node.status)).map(node => `${node.id} ${node.status}`)
		: [];
	return {
		state: "timed_out",
		reason: `${after} Run ${hold.task_id} (input ${inputId}) still holds capacity${active.length ? `; still running or waiting: ${active.join(", ")}` : ""}.`,
		nextSteps: [inspectStep(factoryId), ...handOver(context)],
	};
}

/**
 * Poll the stored records until the input is final, which waits through every pending **Restart**, or `run` has to
 * stop. Returns nothing when the operator asked to leave first.
 */
export async function waitForStop(context: WaitContext): Promise<RunStop | undefined> {
	const { factoryId, inputId, deadline, signals } = context;
	const since = new Map<string, { at: number; passes: number; signature: string }>();
	let watcher: WatcherState = { watching: true, busy: false, passes: 0 };
	/**
	 * True once `holds` has stayed true, about the same `signature`, for `ms` and through whole watcher passes, with
	 * none under way now.
	 */
	const lasted = (key: string, holds: boolean, ms: number, signature = ""): boolean => {
		if (!holds) {
			since.delete(key);
			return false;
		}
		let first = since.get(key);
		if (first?.signature !== signature) since.set(key, first = { at: Date.now(), passes: watcher.passes, signature });
		if (Date.now() - first.at < ms) return false;
		return !watcher.watching || (!watcher.busy && watcher.passes >= first.passes + PASSES_TO_ACT);
	};
	const seenReleased = new Set<string>();
	let failures = 0;
	let observation: Observation | undefined;
	for (;;) {
		let errors: DaemonAdvanceError[] = [];
		if (!signals.leave) ({ watcher, errors } = await context.manager());
		try {
			observation = observe(context);
			failures = 0;
		} catch (error) {
			if (++failures >= MAX_CONSECUTIVE_READ_FAILURES) throw error;
		}
		if (observation && context.onReleased) for (const attempt of observation.view.attempts) {
			if (attempt.input_id !== inputId || !attempt.release_authorized || seenReleased.has(attempt.attempt_id)) continue;
			seenReleased.add(attempt.attempt_id);
			context.onReleased(attempt.task_id, attempt.attempt_id);
		}
		if (observation && isInputFinal(observation.input)) {
			const { view, detail, input, requests } = observation;
			const outcome = inputOutcome(view, input);
			// A used-up loop that has ended the run may still have its request to ask about.
			if (outcome !== "needs_attention" || !requests.length || signals.cancel || signals.leave) {
				if (outcome === "needs_attention") return needsYouStop(context, detail);
				if (outcome === "uncertain") return { state: "uncertain", reason: detail.uncertainty.join("; ") || "The run outcome is uncertain.", nextSteps: [inspectStep(factoryId)] };
				return { state: "finished" };
			}
		}
		if (signals.leave) return undefined;
		context.assertAlive();
		if (observation) {
			const { view, detail, nodeFailures, input, attempt, requests } = observation;
			// After Ctrl-C the run is being cancelled: nothing is asked, and only a run that is stuck ends the wait.
			const cancelling = signals.cancel;
			if (requests.length && !cancelling) {
				if (!context.answer) return requestsStop(context, requests);
				const timeLeft = () => !deadline || Date.now() < deadline.at;
				for (const request of requests) {
					if (await context.answer(request)) continue;
					if (signals.cancel || signals.leave) break;
					return timeLeft() ? requestsStop(context, requests) : timedOutStop(context, observation, deadline!.seconds);
				}
				since.clear();
				observation = undefined;
				continue;
			}
			const restartPending = Boolean(input.has_pending_restart);
			if (cancelling) context.requestCancel(restartPending, attempt?.attempt_id);

			const { canMove, stuck } = outlook(detail);
			const unreleased = attempt && !attempt.release_authorized && (attempt.state === "failed_before_release" || attempt.state === "proven_not_released")
				? attempt : undefined;
			const released = Boolean(attempt?.release_authorized) && !restartPending;
			// A Restart is decided with the proof of non-release; until then one may still be queued.
			const proven = unreleased?.state === "proven_not_released";
			const willRestart = proven && restartPending && !unreleased?.retry_eligibility?.replaces_pending_restart;
			const unprovenTooLong = lasted("unproven", Boolean(unreleased) && !proven, NON_RELEASE_PROOF_MS, unreleased?.attempt_id);
			// While the proof is outstanding a Restart may still follow, unless the factory never makes one.
			if (unreleased && !cancelling && (proven ? !willRestart : unprovenTooLong && !mayRestart(context.reader, factoryId, unreleased))) {
				return launchFailedStop(context, unreleased);
			}
			// Our watcher is the only launcher and launches within a pass, so a reservation that outlasts passes is orphaned.
			const reserved = attempt && !attempt.release_authorized && attempt.state === "reserved" ? attempt : undefined;
			if (lasted("reserved", Boolean(reserved), NON_RELEASE_PROOF_MS, reserved?.attempt_id)) {
				return launchFailedStop(context, reserved!, { error: context.viaDaemon ? undefined : errors.find(entry => entry.factory_id === factoryId)?.reason });
			}
			if (!cancelling) {
				const head = view.head_status;
				const ahead = context.viaDaemon === true && input.disposition === "queued" && head.input_id !== inputId
					&& view.queue.some(entry => entry.input_id === head.input_id && entry.queue_position < input.queue_position);
				const relevantHead = head.input_id === inputId || ahead;
				const cause = (reason: string) => ahead ? `Queue head input ${head.input_id} is blocking this input: ${reason}` : reason;
				const headHeld = head.blocking_kind === "factory_held" || head.blocking_kind === "checkout_held";
				const launchError = released || (context.viaDaemon && (!relevantHead || (ahead && headHeld)))
					? undefined : errors.find(entry => entry.factory_id === factoryId && entry.phase === "launch");
				if (lasted("launch-error", Boolean(launchError), LAUNCH_BLOCKED_MS, JSON.stringify([head.input_id, launchError?.reason]))) {
					return notStartedStop(context, observation, cause(launchError!.reason));
				}
				const blocked = !released && (!unreleased || Boolean(willRestart)) && relevantHead && !head.eligible
					&& LASTING_HEAD_BLOCKERS.has(head.blocking_kind ?? "");
				if (lasted("blocked", blocked, LAUNCH_BLOCKED_MS, JSON.stringify([head.input_id, head.blocking_kind]))) {
					return notStartedStop(context, observation, cause(head.reason ?? "the launch is blocked"));
				}
				const needsYou = released && !canMove && (stuck || detail.state === "ended") && detail.needs_you_items.some(item => !item.request_id);
				if (lasted("needs-you", needsYou, NEEDS_YOU_MS)) return needsYouStop(context, detail);
			}
			// A failed node waits for the watcher and for the nodes that can move; damaged evidence does not get better.
			const damaged = detail.uncertainty.some(item => !nodeFailures.has(item));
			if (lasted("uncertain", detail.uncertain && (damaged || stuck), STILL_HELD_MS, detail.uncertainty.join("\n"))) {
				return { state: "uncertain", reason: detail.uncertainty.join("; ") || "The run's evidence is uncertain.", nextSteps: [inspectStep(factoryId), ...handOver(context)] };
			}
			// With a Restart pending too: settling its predecessor frees the capacity, so a lasting hold is stuck.
			// Every node is final, so no work is left to abandon: what our watcher's passes have not settled stays held.
			const endedButHeld = Boolean(attempt?.release_authorized) && holdsCapacity(view, inputId) && detail.state === "ended";
			if (lasted("ended-held", endedButHeld, STILL_HELD_MS)) {
				return { state: "held", reason: "The run ended but its capacity is still held.", nextSteps: [inspectStep(factoryId), ...handOver(context)] };
			}
			const hold = view.capacity.blocking_hold;
			const foreign = hold && hold.input_id !== inputId ? hold : undefined;
			const holder = foreign && observeHolder(context, foreign);
			if (lasted("holder", Boolean(holder?.stall) && !cancelling, holder?.patience ?? STILL_HELD_MS, holder?.signature)) {
				return holderStop(context, observation, foreign!, holder!.stall!);
			}
			// With nobody watching, nothing is launched or settled; otherwise the run itself has to be stuck.
			const idle = watcher.watching ? released && holdsCapacity(view, inputId) && stuck : !canMove;
			const signature = JSON.stringify(nodeStates(detail).map(node => [node.id, node.status]));
			if (lasted("stuck", idle, watcher.watching ? STUCK_MS : LAUNCH_BLOCKED_MS, signature)) {
				return stuckStop(context, observation, watcher.watching);
			}
		}
		if (deadline && Date.now() >= deadline.at) return timedOutStop(context, observation, deadline.seconds);
		await delay(WAIT_POLL_MS);
	}
}
